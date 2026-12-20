import { randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import { resolveAgentRunError } from "@freebuddy/agent-runtime";
import {
  plainAssistantText,
  serializeStreamItemsForPersist
} from "@freebuddy/cli-stream";

import { logMain } from "../debugLog.js";
import { onDesktopRunEvent, startDesktopRun } from "../remote/desktopRuns.js";
import type {
  ButlerInboxItem,
  ButlerInboxProposedAction
} from "../shared/butlerDotTypes.js";
import { getActiveAccountContext } from "./accounts/accountContext.js";
import type { CLIAdapterId } from "./adapters.js";
import { applyAgentLanguagePreference } from "./agentLanguage.js";
import { BUTLERBUDDY_AGENT_ID } from "./agentProfiles.js";
import {
  buildPriorConversationPrefix,
  collectReplayData,
  executeCliRunWithLivePersistence,
  latestSessionId,
  settleStreamItems,
  type CliAgentRunner
} from "./butlerRunHelpers.js";
import {
  attachButlerInboxReplyMessage,
  formatButlerMemoryPromptPrefix,
  getButlerProactiveSettings,
  shouldTriggerProactiveReply
} from "./butlerStore.js";
import { runAsCaller } from "./callerContext.js";
import {
  appendMessage,
  clearConversationButlerSilentUnread,
  createConversation,
  listConversations,
  listMessages,
  notifyConversationsChanged,
  notifyMessagesChanged,
  requireOwnedConversation,
  updateMessage,
  type Conversation,
  type ConversationMessage
} from "./conversations.js";
import { getDb } from "./db.js";
import { listCliMembers, type CLIMember } from "./members.js";
import {
  acceptHeadlessConversationSend,
  acknowledgeConversationSend,
  claimHeadlessConversationSend,
  conversationSendEvent,
  releaseHeadlessConversationSend
} from "./messageQueue.js";
import { resolveWorkspaceRootsForConversation } from "./projects.js";
import { type CliEvent, type CliRunArgs } from "./runtimeShared.js";
import { getLanguage, getSetting, setSetting } from "./settings.js";
import { getToolSession } from "./store.js";

const PET_CONVERSATION_SETTING = "butlerbuddy.petConversationId";
const DEFAULT_RETRY_DELAY_MS = 1_500;
const DEFAULT_MAX_BUSY_RETRIES = 200;
const MAX_HANDLED_INBOX_IDS = 500;
const MAX_INBOX_DETAIL_PROMPT_CHARS = 3_000;

export interface ButlerInboxResponderOptions {
  webContents?: WebContents;
  runAgent?: CliAgentRunner;
  retryDelayMs?: number;
  maxBusyRetries?: number;
  now?: () => Date;
}

interface QueuedInboxReply {
  item: ButlerInboxItem;
  options?: ButlerInboxResponderOptions;
  member: CLIMember;
}

const handledInboxIds = new Set<string>();
const queuesByConversation = new Map<string, QueuedInboxReply[]>();
const activeDrains = new Map<string, Promise<void>>();
const pendingSleepCancels = new Set<() => void>();
let stopped = false;

function runWithItemOwner<T>(
  ownerId: string | null | undefined,
  fn: () => T
): T {
  return ownerId ? runAsCaller(ownerId, fn) : fn();
}

function fallbackNotifySilentWorkerConversation(item: ButlerInboxItem): void {
  const workerId = item.conversationId?.trim();
  if (!workerId) return;
  if (clearConversationButlerSilentUnread(workerId)) {
    notifyMessagesChanged(workerId, { silent: false });
  }
}

function markInboxIdHandled(inboxId: string): void {
  handledInboxIds.delete(inboxId);
  handledInboxIds.add(inboxId);
  while (handledInboxIds.size > MAX_HANDLED_INBOX_IDS) {
    const oldest = handledInboxIds.values().next().value;
    if (oldest === undefined) break;
    handledInboxIds.delete(oldest);
  }
}

function createDefaultRunner(
  webContents: WebContents | undefined
): CliAgentRunner {
  return async (args, onEvent) => {
    // Dynamic import avoids circular initialization between runtime and butler modules.
    const { cliRun } = await import("./runtime.js");
    await cliRun(webContents, args, onEvent);
  };
}

function isUsableButlerConversation(
  conv: Conversation | undefined
): conv is Conversation {
  return Boolean(
    conv &&
      !conv.archived &&
      conv.agentId === BUTLERBUDDY_AGENT_ID &&
      conv.kind !== "workflow" &&
      conv.kind !== "delegation"
  );
}

function matchesOwner(
  conv: Conversation,
  ownerId: string | null | undefined
): boolean {
  if (!ownerId) return true;
  return conv.ownerId === ownerId || conv.ownerId === null;
}

function resolveReplyConversation(
  item: ButlerInboxItem,
  member: CLIMember
): Conversation | null {
  const preferredId = item.replyConversationId?.trim();
  if (preferredId) {
    const preferred = requireOwnedConversation(preferredId);
    if (isUsableButlerConversation(preferred)) {
      return preferred;
    }
  }

  const petId = getSetting(PET_CONVERSATION_SETTING)?.trim();
  if (petId) {
    const petConv = requireOwnedConversation(petId);
    if (
      isUsableButlerConversation(petConv) &&
      matchesOwner(petConv, item.ownerId) &&
      petConv.id !== item.conversationId
    ) {
      return petConv;
    }
  }

  const existing = listConversations({ archived: false }).find(
    (conv) =>
      isUsableButlerConversation(conv) &&
      conv.kind !== "scheduled" &&
      matchesOwner(conv, item.ownerId) &&
      conv.id !== item.conversationId
  );
  if (existing) {
    return existing;
  }

  const created = createConversation({
    id: randomUUID(),
    title: "ButlerBuddy",
    titleSource: "default",
    agentId: member.id,
    agentName: member.name,
    adapter: member.cli.adapter,
    approvalMode: "auto",
    ...(item.ownerId ? { ownerId: item.ownerId } : {})
  });
  notifyConversationsChanged(created.id);
  if (!getSetting(PET_CONVERSATION_SETTING)) {
    setSetting(PET_CONVERSATION_SETTING, created.id);
  }
  return created;
}

function formatProposedActionSummary(
  action: ButlerInboxProposedAction | undefined
): string | undefined {
  if (!action) return undefined;
  if (action.type === "run_prompt") {
    return `run_prompt (conversation=${action.conversationId ?? "current"})`;
  }
  if (action.type === "run_scheduled_task") {
    return `run_scheduled_task (taskId=${action.taskId})`;
  }
  return `open_conversation (conversation=${action.conversationId})`;
}

function buildProactiveInboxPrompt(input: {
  item: ButlerInboxItem;
  resumedSessionId?: string;
  previousMessages: ConversationMessage[];
}): string {
  const { item } = input;
  const sections: string[] = [];

  const memoryPrefix = formatButlerMemoryPromptPrefix();
  if (memoryPrefix) {
    sections.push(memoryPrefix.trimEnd());
  }

  if (!input.resumedSessionId && input.previousMessages.length > 0) {
    const historyPrefix = buildPriorConversationPrefix(input.previousMessages, {
      heading: "Prior ButlerBuddy conversation history:"
    });
    if (historyPrefix) sections.push(historyPrefix);
  }

  const eventLines: string[] = [
    "[Proactive Butler Inbox Update — Reply Directly to the User]",
    `Inbox ID: ${item.id}`,
    `Kind: ${item.kind}`,
    `Source: ${item.sourceKind}`,
    `Title: ${item.title}`
  ];
  if (item.dispatchId) {
    eventLines.push(`Dispatch ID: ${item.dispatchId}`);
  }
  if (item.conversationId) {
    eventLines.push(`Worker Conversation ID: ${item.conversationId}`);
  }
  eventLines.push(`Summary: ${item.summary}`);
  if (item.detail?.trim()) {
    const clippedDetail = item.detail
      .trim()
      .slice(0, MAX_INBOX_DETAIL_PROMPT_CHARS);
    eventLines.push(`Detail:\n${clippedDetail}`);
  }
  const actionSummary = formatProposedActionSummary(item.proposedAction);
  if (actionSummary) {
    eventLines.push(`Proposed Action: ${actionSummary}`);
  }

  eventLines.push(
    "",
    "Instructions:",
    "1. Reply directly to the user in a natural, concise, helpful tone in the user's language, continuing this conversation seamlessly.",
    "2. Summarize what completed, failed, or needs approval cleanly without dumping ugly internal paths when concise file names suffice.",
    "3. Suggest 1-2 concrete next steps (for example: open the worker conversation, review the diff/files, run tests, or confirm approval if Kind is approval).",
    "4. CRITICAL: Do NOT call freebuddy_inbox_create (this item is already in Butler Inbox), do NOT auto-approve destructive actions, and do NOT dispatch new background tasks unless the user asks in a follow-up.",
    "5. Avoid unnecessary tool calls; you typically already have all the context needed to reply immediately.",
    "6. If the user replies to approve, dismiss, inspect diff, apply worktree changes, or clean up the worktree for this item, call freebuddy_inbox_resolve (with executeProposedAction=true when the user approves a pending approval action) and/or the matching freebuddy_task_worktree_* tool so both the task and Butler Inbox stay synchronized."
  );

  sections.push(eventLines.join("\n"));
  return applyAgentLanguagePreference(sections.join("\n\n"), getLanguage());
}

function buildFallbackReplyText(item: ButlerInboxItem): string {
  const isZh = getLanguage() === "zh-CN";
  if (isZh) {
    const kindLabel =
      item.kind === "approval"
        ? "需要确认"
        : item.kind === "alert"
          ? "异常提醒"
          : "任务汇报";
    const lines = [`[${kindLabel}] **${item.title}**`, "", item.summary];
    if (item.kind === "approval") {
      lines.push(
        "",
        "你可以在下方直接批准执行，或在管家收件箱中确认并告诉我如何处理。"
      );
    } else if (item.conversationId) {
      lines.push(
        "",
        "详细过程与产出已记录到管家收件箱，可点开对应后台会话查看详情或继续追问。"
      );
    } else {
      lines.push("", "详情已同步到管家收件箱，如需继续处理请直接告诉我。");
    }
    return lines.join("\n");
  }

  const kindLabel =
    item.kind === "approval"
      ? "Approval needed"
      : item.kind === "alert"
        ? "Alert"
        : "Update";
  const lines = [`[${kindLabel}] **${item.title}**`, "", item.summary];
  if (item.kind === "approval") {
    lines.push(
      "",
      "You can approve this action below, in Butler Inbox, or reply here to let me know how you'd like to proceed."
    );
  } else if (item.conversationId) {
    lines.push(
      "",
      "Full details are recorded in Butler Inbox; open the worker conversation to inspect output or let me know your next step."
    );
  } else {
    lines.push("", "Saved in Butler Inbox—reply here if you want me to follow up.");
  }
  return lines.join("\n");
}

function waitCancellable(ms: number): Promise<void> {
  if (ms <= 0 || stopped) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pendingSleepCancels.delete(cancel);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    const cancel = () => {
      clearTimeout(timer);
      finish();
    };
    pendingSleepCancels.add(cancel);
  });
}

function deletePlaceholderMessage(messageId: string): void {
  try {
    getDb()
      .prepare("DELETE FROM conversation_messages WHERE id = ?")
      .run(messageId);
  } catch {
    try {
      updateMessage({ id: messageId, status: "failed" });
    } catch {
      // Best-effort cleanup.
    }
  }
}

async function processQueuedInboxItem(
  targetConversationId: string,
  entry: QueuedInboxReply
): Promise<void> {
  const { item, options, member } = entry;
  const retryDelayMs = Math.max(
    10,
    options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  );
  const maxBusyRetries = Math.max(
    0,
    options?.maxBusyRetries ?? DEFAULT_MAX_BUSY_RETRIES
  );

  await runWithItemOwner(item.ownerId, async () => {
    if (stopped) return;

    const targetConversation = requireOwnedConversation(targetConversationId);
    if (!isUsableButlerConversation(targetConversation)) {
      fallbackNotifySilentWorkerConversation(item);
      return;
    }

    const runId = randomUUID();
    let claimed = false;
    for (let attempt = 0; attempt <= maxBusyRetries && !stopped; attempt += 1) {
      try {
        claimed = claimHeadlessConversationSend({
          conversationId: targetConversationId,
          sessionId: runId
        });
      } catch {
        fallbackNotifySilentWorkerConversation(item);
        return;
      }
      if (claimed) break;
      if (attempt === maxBusyRetries) break;
      await waitCancellable(retryDelayMs);
    }

    if (!claimed || stopped) {
      if (claimed) {
        try {
          releaseHeadlessConversationSend({
            conversationId: targetConversationId,
            sessionId: runId
          });
        } catch {
          // Best-effort lease release.
        }
      }
      if (!stopped) {
        fallbackNotifySilentWorkerConversation(item);
      }
      return;
    }

    const assistantMessageId = randomUUID();
    let accepted = false;
    let desktopRunStarted = false;
    let desktopRunDonePublished = false;

    const safeDesktopEvent = (event: CliEvent) => {
      if (!desktopRunStarted) return;
      try {
        onDesktopRunEvent(runId, event);
      } catch {
        // Best-effort remote event projection.
      }
    };

    const publishDesktopDoneOnce = () => {
      if (!desktopRunStarted || desktopRunDonePublished) return;
      desktopRunDonePublished = true;
      safeDesktopEvent({ type: "done", exitCode: 0 });
    };

    try {
      const previousMessages = listMessages(targetConversationId);
      const workspaceRoots = resolveWorkspaceRootsForConversation(
        targetConversation
      );

      appendMessage({
        id: assistantMessageId,
        conversationId: targetConversationId,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: runId,
        agentId: member.id,
        agentName: member.name,
        adapter: member.cli.adapter
      });

      try {
        attachButlerInboxReplyMessage(item.id, assistantMessageId);
      } catch {
        // Best-effort linkage between Inbox card and reply message bubble.
      }

      try {
        acceptHeadlessConversationSend({
          conversationId: targetConversationId,
          sessionId: runId
        });
        accepted = true;
      } catch (error) {
        deletePlaceholderMessage(assistantMessageId);
        throw error;
      }

      try {
        startDesktopRun({
          runId,
          conversationId: targetConversationId,
          ownerId: targetConversation.ownerId ?? item.ownerId ?? undefined,
          agentId: member.id,
          cwd: targetConversation.cwd,
          workspaceRoots
        });
        desktopRunStarted = true;
      } catch {
        // Best-effort remote tracking.
      }

      const toolSessionScope = `conversation:${targetConversationId}`;
      const priorToolSession = getToolSession(member.id, toolSessionScope);
      const activeAccountId = getActiveAccountContext(
        member.cli.adapter as CLIAdapterId
      ).accountId;
      const accountMismatch = Boolean(
        activeAccountId &&
          priorToolSession?.accountId &&
          activeAccountId !== priorToolSession.accountId
      );
      const storedSessionId =
        priorToolSession?.adapter === member.cli.adapter && !accountMismatch
          ? priorToolSession.sessionId
          : undefined;
      const resumedSessionId = accountMismatch
        ? undefined
        : storedSessionId ?? latestSessionId(previousMessages, member.cli.adapter);

      const replay = collectReplayData(previousMessages);
      const prompt = buildProactiveInboxPrompt({
        item,
        resumedSessionId,
        previousMessages
      });

      const runArgs: CliRunArgs = {
        sessionId: runId,
        conversationId: targetConversationId,
        agentId: member.id,
        agentName: member.name,
        adapter: member.cli.adapter as CLIAdapterId,
        binary: member.cli.binary,
        extraArgs: member.cli.extraArgs,
        env: member.cli.env,
        ...(targetConversation.configOptionOverrides &&
        Object.keys(targetConversation.configOptionOverrides).length > 0
          ? { configOptionOverrides: targetConversation.configOptionOverrides }
          : {}),
        prompt,
        cwd: targetConversation.cwd,
        workspaceRoots,
        approvalMode: "auto",
        toolSessionScope,
        ...(resumedSessionId ? { toolSessionId: resumedSessionId } : {}),
        resumeToolSession: true,
        ...replay,
        skills: targetConversation.skillSnapshot,
        announceSkills: !resumedSessionId,
        butlerProactiveReply: true
      };

      const runner =
        options?.runAgent ?? createDefaultRunner(options?.webContents);
      const { items, errored, exitCode, thrownError } =
        await executeCliRunWithLivePersistence({
          assistantMessageId,
          runArgs,
          runner,
          onRawEvent: (event) => {
            if (event.type === "items") {
              const nonErrorItems = event.items.filter(
                (entry) => !(entry.kind === "error" && entry.terminal)
              );
              if (nonErrorItems.length > 0) {
                safeDesktopEvent({ type: "items", items: nonErrorItems });
              }
            } else if (
              event.type !== "error" &&
              event.type !== "done" &&
              event.type !== "stdout" &&
              event.type !== "stderr" &&
              event.type !== "terminal-update"
            ) {
              safeDesktopEvent(event);
            }
          }
        });

      let finalContent: string;
      if (thrownError === null) {
        const terminalError = resolveAgentRunError(items, errored, exitCode);
        const settled = settleStreamItems(items, terminalError !== null);
        const prose = plainAssistantText(settled).trim();
        if (terminalError === null && prose.length > 0) {
          finalContent = serializeStreamItemsForPersist(settled);
        } else {
          logMain().warn("butler-inbox-responder", "using fallback summary", {
            inboxItemId: item.id,
            conversationId: targetConversationId,
            reason: terminalError ?? "empty_assistant_output"
          });
          finalContent = serializeStreamItemsForPersist([
            {
              kind: "text",
              role: "assistant",
              content: buildFallbackReplyText(item)
            }
          ]);
        }
      } else {
        logMain().warn(
          "butler-inbox-responder",
          "proactive run threw, using fallback summary",
          {
            inboxItemId: item.id,
            conversationId: targetConversationId,
            error:
              thrownError instanceof Error
                ? thrownError.message
                : String(thrownError)
          }
        );
        finalContent = serializeStreamItemsForPersist([
          {
            kind: "text",
            role: "assistant",
            content: buildFallbackReplyText(item)
          }
        ]);
      }

      updateMessage({
        id: assistantMessageId,
        status: "done",
        content: finalContent
      });
    } catch (error) {
      if (!accepted) {
        try {
          releaseHeadlessConversationSend({
            conversationId: targetConversationId,
            sessionId: runId
          });
        } catch {
          // Best-effort lease release.
        }
        logMain().warn(
          "butler-inbox-responder",
          "failed before turn acceptance",
          {
            inboxItemId: item.id,
            conversationId: targetConversationId,
            error: error instanceof Error ? error.message : String(error)
          }
        );
        fallbackNotifySilentWorkerConversation(item);
        return;
      }
      try {
        updateMessage({
          id: assistantMessageId,
          status: "done",
          content: serializeStreamItemsForPersist([
            {
              kind: "text",
              role: "assistant",
              content: buildFallbackReplyText(item)
            }
          ])
        });
      } catch {
        // Best-effort fallback persistence.
      }
    } finally {
      if (accepted) {
        publishDesktopDoneOnce();
        try {
          conversationSendEvent(targetConversationId, runId, {
            type: "done",
            exitCode: 0
          });
        } catch {
          // Best-effort lease event.
        }
        try {
          acknowledgeConversationSend(assistantMessageId);
        } catch {
          // Best-effort lease release.
        }
        try {
          notifyConversationsChanged(targetConversationId);
        } catch {
          // Best-effort conversation list refresh.
        }
      }
    }
  });
}

async function drainConversationQueue(conversationId: string): Promise<void> {
  const queue = queuesByConversation.get(conversationId);
  if (!queue) return;
  while (!stopped) {
    const next = queue.shift();
    if (!next) break;
    try {
      await processQueuedInboxItem(conversationId, next);
    } catch (error) {
      logMain().warn(
        "butler-inbox-responder",
        "queue item failed unexpectedly",
        {
          inboxItemId: next.item.id,
          conversationId,
          error: error instanceof Error ? error.message : String(error)
        }
      );
    }
  }
}

export function enqueueButlerInboxProactiveReply(
  item: ButlerInboxItem,
  options?: ButlerInboxResponderOptions
): boolean {
  if (stopped) return false;
  if (item.status !== "pending") return false;
  if (handledInboxIds.has(item.id)) return false;

  const settings = getButlerProactiveSettings();
  const now = options?.now ? options.now() : new Date();
  if (!shouldTriggerProactiveReply(item, settings, now)) {
    return false;
  }

  const member = listCliMembers().find(
    (candidate) =>
      candidate.id === BUTLERBUDDY_AGENT_ID && candidate.enabled !== false
  );
  if (!member) {
    fallbackNotifySilentWorkerConversation(item);
    return false;
  }

  const targetConversation = runWithItemOwner(item.ownerId, () =>
    resolveReplyConversation(item, member)
  );
  if (!targetConversation) {
    fallbackNotifySilentWorkerConversation(item);
    return false;
  }

  markInboxIdHandled(item.id);

  let queue = queuesByConversation.get(targetConversation.id);
  if (!queue) {
    queue = [];
    queuesByConversation.set(targetConversation.id, queue);
  }
  queue.push({ item, options, member });

  if (!activeDrains.has(targetConversation.id)) {
    const drainPromise = drainConversationQueue(targetConversation.id).finally(
      () => {
        if (activeDrains.get(targetConversation.id) === drainPromise) {
          activeDrains.delete(targetConversation.id);
        }
        const currentQueue = queuesByConversation.get(targetConversation.id);
        if (currentQueue && currentQueue.length === 0) {
          queuesByConversation.delete(targetConversation.id);
        }
      }
    );
    activeDrains.set(targetConversation.id, drainPromise);
  }

  return true;
}

export async function waitForButlerInboxReplies(
  conversationId?: string
): Promise<void> {
  if (conversationId) {
    while (true) {
      const active = activeDrains.get(conversationId);
      if (!active) return;
      await active;
    }
  }
  while (activeDrains.size > 0) {
    await Promise.all(Array.from(activeDrains.values()));
  }
}

export function stopButlerInboxResponder(): void {
  stopped = true;
  queuesByConversation.clear();
  for (const cancel of Array.from(pendingSleepCancels)) {
    cancel();
  }
  pendingSleepCancels.clear();
}

export function resetButlerInboxResponderForTest(): void {
  stopButlerInboxResponder();
  stopped = false;
  handledInboxIds.clear();
  activeDrains.clear();
  queuesByConversation.clear();
  pendingSleepCancels.clear();
}
