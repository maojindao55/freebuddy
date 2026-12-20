import {
  type MessageAttachment,
  type RemoteErrorCode,
  type RemoteMethodParamsMap,
  type RemoteMethodResultMap,
  type RemoteScheduledSendItem,
  type RemoteScheduledSendStatus,
  type RemoteScheduledSendTriggerKind,
  type RemoteScheduledSendUpdatedEvent
} from "@freebuddy/protocol/remote";
import { getOwnerUser } from "../cli/users.js";
import { runAsCaller } from "../cli/callerContext.js";
import {
  getConversation,
  requireOwnedConversation,
  type ChatAttachment,
  type Conversation
} from "../cli/conversations.js";
import { getMessageQueue } from "../cli/messageQueue.js";
import {
  claimScheduledTaskDispatch,
  completeScheduledTaskDispatch,
  createScheduledTask,
  deleteScheduledTask,
  listScheduledTasks,
  markScheduledTaskWaiting,
  runScheduledTask,
  type ScheduledTask
} from "../cli/scheduledTasks.js";
import { broadcastEvent } from "../eventBus.js";
import { localDateAndTimeFromMs, systemTimeZone } from "../cli/scheduledTaskUtils.js";
import { remoteAttachmentService, type RemoteAttachmentService } from "./attachmentService.js";
import { projectRemoteStreamItems, truncateUtf8Bytes } from "./streamProjection.js";
import type { RemoteTurnCoordinator, RemoteTurnEventMeta } from "./turnCoordinator.js";
import type { CliEvent } from "../cli/runtimeShared.js";

const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL_CHARS_ALL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const MAX_SCHEDULE_HORIZON_MS = 365 * 24 * 60 * 60 * 1000;
const MIN_DELAY_MS = 60_000;
const MAX_DELAY_MS = 2_592_000_000;
const MAX_LIST_ITEMS = 100;
const REPLY_CHECKPOINT_INTERVAL_MS = 1_000;

export class ScheduledSendRemoteNotFoundError extends Error {}
export class ScheduledSendRemoteConflictError extends Error {}
export class ScheduledSendRemoteInvalidError extends Error {}

export type ScheduledSendRemoteActionError = {
  code: RemoteErrorCode;
  message: string;
  retryable: false;
};

export type ScheduledSendRemoteActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ScheduledSendRemoteActionError };

export interface ScheduledSendServiceOptions {
  now?: () => number;
  attachmentService?: RemoteAttachmentService;
  resolveWorkspaceRoots?: (conversation: Conversation) => string[];
}

function normalizeIso(value: string | number | undefined, fallbackMs: number): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(fallbackMs).toISOString();
}

function mapStatus(task: ScheduledTask): RemoteScheduledSendStatus {
  switch (task.lastStatus) {
    case "running":
      return "sending";
    case "waiting":
      return "waiting";
    case "failed":
      return "failed";
    case "missed":
      return "missed";
    default:
      return task.enabled ? "pending" : "missed";
  }
}

function mapTriggerKind(value: ScheduledTask["triggerKind"]): RemoteScheduledSendTriggerKind {
  return value === "delay" || value === "quota_reset" ? value : "schedule";
}

function deriveTaskTitle(prompt: string, attachments: readonly ChatAttachment[] | undefined): string {
  const source = prompt.replace(CONTROL_CHARS_ALL_RE, " ").replace(/\s+/g, " ").trim() || attachments?.[0]?.name || "Scheduled message";
  const chars = Array.from(source);
  return chars.length <= 80 ? source : `${chars.slice(0, 79).join("")}\u2026`;
}

function activeConversationMessageTasks(conversationId?: string): ScheduledTask[] {
  return listScheduledTasks().filter((task) => {
    if (task.targetKind !== "conversation_message" || !task.targetConversationId) return false;
    if (conversationId !== undefined && task.targetConversationId !== conversationId) return false;
    if (task.lastStatus === "completed" && !task.enabled) return false;
    return REMOTE_ID_RE.test(task.id) && REMOTE_ID_RE.test(task.targetConversationId);
  });
}

function latestTaskForConversation(conversationId: string): ScheduledTask | undefined {
  return activeConversationMessageTasks(conversationId)[0];
}

export function projectRemoteScheduledSendItem(
  task: ScheduledTask,
  options: ScheduledSendServiceOptions = {}
): RemoteScheduledSendItem | null {
  if (task.targetKind !== "conversation_message" || !task.targetConversationId) return null;
  if (task.lastStatus === "completed" && !task.enabled) return null;
  if (!REMOTE_ID_RE.test(task.id) || !REMOTE_ID_RE.test(task.targetConversationId)) return null;

  const nowMs = (options.now ?? Date.now)();
  const fireAtMs =
    task.fireAtMs ??
    (task.nextRunAt ? Date.parse(task.nextRunAt) : Date.parse(task.updatedAt));
  const attachmentsService = options.attachmentService ?? remoteAttachmentService;
  const conversation = getConversation(task.targetConversationId);
  const workspaceRoots = conversation && options.resolveWorkspaceRoots
    ? options.resolveWorkspaceRoots(conversation)
    : undefined;
  const projectedAttachments: MessageAttachment[] = task.attachments?.length
    ? attachmentsService.projectChatAttachments(task.attachments, {
        cwd: conversation?.cwd,
        workspaceRoots
      })
    : [];
  const rawError = typeof task.lastError === "string"
    ? task.lastError.replace(CONTROL_CHARS_ALL_RE, " ").replace(/\s+/g, " ").trim()
    : "";
  const error = rawError ? Array.from(rawError).slice(0, 512).join("") : undefined;
  const content = truncateUtf8Bytes(task.prompt ?? "", 32_768);

  return {
    taskId: task.id,
    conversationId: task.targetConversationId,
    content,
    ...(projectedAttachments.length > 0 ? { attachments: projectedAttachments } : {}),
    triggerKind: mapTriggerKind(task.triggerKind),
    fireAt: normalizeIso(fireAtMs, nowMs),
    status: mapStatus(task),
    ...(error ? { error } : {}),
    createdAt: normalizeIso(task.createdAt, nowMs),
    updatedAt: normalizeIso(task.updatedAt, nowMs)
  };
}

export function projectRemoteScheduledSendUpdatedEvent(
  conversationId: string,
  options: ScheduledSendServiceOptions = {}
): RemoteScheduledSendUpdatedEvent {
  const nowMs = (options.now ?? Date.now)();
  const task = latestTaskForConversation(conversationId);
  const item = task ? projectRemoteScheduledSendItem(task, options) : null;
  return {
    conversationId,
    ...(item ? { item } : {}),
    updatedAt: new Date(nowMs).toISOString()
  };
}

export function readRemoteScheduledSendList(
  conversationId?: string,
  options: ScheduledSendServiceOptions = {}
): RemoteMethodResultMap["scheduledSend.list"] {
  const nowMs = (options.now ?? Date.now)();
  if (conversationId !== undefined) {
    const conversation = requireOwnedConversation(conversationId);
    if (!conversation) {
      throw new ScheduledSendRemoteNotFoundError("Conversation was not found");
    }
  }
  const tasks = activeConversationMessageTasks(conversationId);
  const items: RemoteScheduledSendItem[] = [];
  const seen = new Set<string>();
  // Tasks come ordered created_at DESC; keep the newest per conversation.
  for (const task of tasks) {
    const convId = task.targetConversationId!;
    if (seen.has(convId)) continue;
    const projected = projectRemoteScheduledSendItem(task, options);
    if (!projected) continue;
    seen.add(convId);
    items.push(projected);
    if (items.length >= MAX_LIST_ITEMS) break;
  }
  return {
    items,
    serverTime: new Date(nowMs).toISOString()
  };
}

export function setRemoteScheduledSend(
  params: RemoteMethodParamsMap["scheduledSend.set"],
  options: ScheduledSendServiceOptions = {}
): ScheduledSendRemoteActionResult<RemoteMethodResultMap["scheduledSend.set"]> {
  const nowMs = (options.now ?? Date.now)();
  const conversation = requireOwnedConversation(params.conversationId);
  if (!conversation || conversation.archived) {
    return { ok: false, error: { code: "not_found", message: "Conversation was not found", retryable: false } };
  }
  if (conversation.kind === "workflow" || conversation.kind === "delegation") {
    return {
      ok: false,
      error: { code: "conflict", message: "Conversation type does not support scheduled sends", retryable: false }
    };
  }

  const hasDelay = typeof params.delayMs === "number";
  const hasFireAt = typeof params.fireAt === "string";
  if (hasDelay === hasFireAt) {
    return {
      ok: false,
      error: { code: "invalid_request", message: "Provide exactly one of delayMs or fireAt", retryable: false }
    };
  }

  let fireAtMs: number;
  if (hasDelay) {
    if (!Number.isInteger(params.delayMs) || params.delayMs! < MIN_DELAY_MS || params.delayMs! > MAX_DELAY_MS) {
      return { ok: false, error: { code: "invalid_request", message: "delayMs is out of range", retryable: false } };
    }
    fireAtMs = nowMs + params.delayMs!;
  } else {
    fireAtMs = Date.parse(params.fireAt!);
    if (!Number.isFinite(fireAtMs) || fireAtMs <= nowMs) {
      return { ok: false, error: { code: "invalid_request", message: "Scheduled time must be in the future", retryable: false } };
    }
    if (fireAtMs > nowMs + MAX_SCHEDULE_HORIZON_MS) {
      return { ok: false, error: { code: "invalid_request", message: "Scheduled time is too far in the future", retryable: false } };
    }
  }

  const attachmentIds = params.attachmentIds;
  const content = typeof params.content === "string" ? params.content : "";
  if (!content.trim() && (!attachmentIds || attachmentIds.length === 0)) {
    return { ok: false, error: { code: "invalid_request", message: "Message content or attachments required", retryable: false } };
  }

  let attachments: ChatAttachment[] = [];
  if (attachmentIds && attachmentIds.length > 0) {
    try {
      // Consume staged uploads immediately so they persist beyond the 30-min staging TTL.
      attachments = (options.attachmentService ?? remoteAttachmentService).consumeForSend(attachmentIds);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      return {
        ok: false,
        error: {
          code: code === "invalid_request" ? "invalid_request" : "not_found",
          message: code === "invalid_request" ? "Invalid attachment list" : "Attachment was not found",
          retryable: false
        }
      };
    }
  }

  const derived = localDateAndTimeFromMs(fireAtMs, systemTimeZone());
  if (!derived) {
    return { ok: false, error: { code: "invalid_request", message: "Scheduled time is invalid", retryable: false } };
  }

  const created = createScheduledTask({
    title: deriveTaskTitle(content, attachments),
    prompt: content,
    agentId: conversation.agentId,
    scheduleType: "once",
    scheduleDate: derived.scheduleDate,
    timeLocal: derived.timeLocal,
    executionMode: "continuous",
    targetKind: "conversation_message",
    targetConversationId: conversation.id,
    triggerKind: params.triggerKind,
    fireAtMs,
    cleanupAfterRun: true,
    ...(attachments.length > 0 ? { attachments } : {}),
    enabled: true
  });
  if (!created.ok) {
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: created.errors[0] || "Failed to schedule message",
        retryable: false
      }
    };
  }

  const item = projectRemoteScheduledSendItem(created.task, options);
  if (!item) {
    return { ok: false, error: { code: "internal_error", message: "Failed to project scheduled send", retryable: false } };
  }
  return {
    ok: true,
    value: {
      item,
      serverTime: new Date(nowMs).toISOString()
    }
  };
}

export function cancelRemoteScheduledSend(
  params: RemoteMethodParamsMap["scheduledSend.cancel"]
): ScheduledSendRemoteActionResult<RemoteMethodResultMap["scheduledSend.cancel"]> {
  const conversation = requireOwnedConversation(params.conversationId);
  if (!conversation) {
    return { ok: false, error: { code: "not_found", message: "Conversation was not found", retryable: false } };
  }
  const existing = latestTaskForConversation(params.conversationId);
  if (!existing || (params.taskId && existing.id !== params.taskId)) {
    return {
      ok: true,
      value: {
        conversationId: params.conversationId,
        cancelled: false
      }
    };
  }
  const deleted = deleteScheduledTask(existing.id);
  if (!deleted) {
    return {
      ok: false,
      error: { code: "conflict", message: "Scheduled message is currently sending", retryable: false }
    };
  }
  return {
    ok: true,
    value: {
      conversationId: params.conversationId,
      cancelled: true,
      taskId: existing.id
    }
  };
}

export async function sendNowRemoteScheduledSend(
  params: RemoteMethodParamsMap["scheduledSend.sendNow"],
  options: ScheduledSendServiceOptions = {}
): Promise<ScheduledSendRemoteActionResult<RemoteMethodResultMap["scheduledSend.sendNow"]>> {
  const conversation = requireOwnedConversation(params.conversationId);
  if (!conversation || conversation.archived) {
    return { ok: false, error: { code: "not_found", message: "Conversation was not found", retryable: false } };
  }
  const existing = latestTaskForConversation(params.conversationId);
  if (!existing || (params.taskId && existing.id !== params.taskId)) {
    return { ok: false, error: { code: "not_found", message: "Scheduled message was not found", retryable: false } };
  }
  if (existing.lastStatus === "running") {
    return { ok: false, error: { code: "conflict", message: "Scheduled message is already sending", retryable: false } };
  }
  const triggered = await runScheduledTask(existing.id, undefined);
  const current = latestTaskForConversation(params.conversationId);
  const item = current ? projectRemoteScheduledSendItem(current, options) : null;
  return {
    ok: true,
    value: {
      item,
      triggered
    }
  };
}

/**
 * Main-process fallback dispatcher for `conversation_message` scheduled tasks.
 * Ensures scheduled sends execute promptly when the desktop window is hidden,
 * closed to tray, or throttled, while sharing `claimScheduledTaskDispatch` with
 * the renderer runner so a message is never sent twice.
 */
export function createMainProcessScheduledSendFallbackDispatcher(
  coordinator: RemoteTurnCoordinator
): (task: ScheduledTask) => Promise<void> {
  return async (task: ScheduledTask): Promise<void> => {
    const owner = getOwnerUser();
    if (!owner?.isOwner || owner.disabled) return;
    if (task.targetKind !== "conversation_message" || !task.targetConversationId) return;
    const conversationId = task.targetConversationId;

    await runAsCaller(owner.id, async () => {
      const conversation = requireOwnedConversation(conversationId);
      if (!conversation || conversation.archived) {
        const claimed = claimScheduledTaskDispatch(task.id, { force: true });
        if (claimed.ok) {
          completeScheduledTaskDispatch({
            id: task.id,
            claimToken: claimed.claimToken,
            outcome: "conversation_missing"
          });
        }
        return;
      }

      const queue = getMessageQueue(conversationId);
      if (queue.busy || queue.editingId || queue.entries.length > 0) {
        markScheduledTaskWaiting(task.id);
        return;
      }

      const claimed = claimScheduledTaskDispatch(task.id);
      if (!claimed.ok) return;

      let sawError = false;
      let streamIndex = 0;
      let replyCheckpointAt: number | undefined;

      const emit = (channel: string, payload: unknown) => {
        try {
          broadcastEvent(channel, payload);
        } catch {
          // Fan-out isolated from execution.
        }
      };

      let startedPublished = false;
      const sink = (event: CliEvent, meta?: RemoteTurnEventMeta) => {
        const runId = meta?.runId;
        const convId = meta?.conversationId ?? conversationId;
        const runCtx = runId ? coordinator.getRunContext(runId) : undefined;
        const agentId = meta?.agentId ?? runCtx?.agentId;
        if (runId && !startedPublished) {
          startedPublished = true;
          emit("remote-run://started", {
            runId,
            conversationId: convId,
            ownerId: owner.id,
            ...(agentId && REMOTE_ID_RE.test(agentId) ? { agentId } : {})
          });
        }

        if (event.type === "error") {
          sawError = true;
        }

        if (event.type === "done") {
          if (!runId) return;
          if (coordinator.wasStopped(runId)) {
            emit("remote-run://stopped", { runId, conversationId: convId, ownerId: owner.id });
          } else if (event.exitCode === 0 && !sawError) {
            emit("remote-run://finished", { runId, conversationId: convId, ownerId: owner.id });
          } else {
            emit("remote-run://failed", {
              runId,
              conversationId: convId,
              ownerId: owner.id,
              error: { code: "internal_error", message: "Agent run failed.", retryable: true }
            });
          }
          emit("messages://changed", { conversationId: convId });
          return;
        }

        const rawItems = meta?.parsedItems ?? [];
        if (rawItems.length > 0 && runId) {
          const projected = projectRemoteStreamItems(rawItems, {
            cwd: meta?.cwd ?? runCtx?.cwd,
            workspaceRoots: meta?.workspaceRoots ?? runCtx?.workspaceRoots
          });
          for (const item of projected) {
            emit("remote-run://stream", {
              runId,
              conversationId: convId,
              ownerId: owner.id,
              item,
              index: streamIndex++
            });
          }
          if (projected.some((item) => item.kind === "text" && item.role === "assistant" && item.content.length > 0)) {
            const now = Date.now();
            if (replyCheckpointAt === undefined) {
              replyCheckpointAt = now;
            } else if (now - replyCheckpointAt >= REPLY_CHECKPOINT_INTERVAL_MS) {
              replyCheckpointAt = now;
              emit("messages://changed", { conversationId: convId });
            }
          }
        }
      };

      try {
        const result = coordinator.startWithAttachments(
          conversationId,
          claimed.task.prompt,
          claimed.task.attachments ?? [],
          sink
        );
        if (!startedPublished) {
          startedPublished = true;
          const ctx = coordinator.getRunContext(result.runId);
          emit("remote-run://started", {
            runId: result.runId,
            conversationId: result.conversationId,
            ownerId: owner.id,
            ...(ctx?.agentId && REMOTE_ID_RE.test(ctx.agentId) ? { agentId: ctx.agentId } : {})
          });
        }
        emit("conversations://changed", { conversationId: result.conversationId });
        emit("messages://changed", { conversationId: result.conversationId });
        completeScheduledTaskDispatch({
          id: task.id,
          claimToken: claimed.claimToken,
          outcome: "sent",
          preserveAttachments: true
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === "conversation_busy") {
          completeScheduledTaskDispatch({
            id: task.id,
            claimToken: claimed.claimToken,
            outcome: "waiting"
          });
        } else if (message === "conversation_not_found") {
          completeScheduledTaskDispatch({
            id: task.id,
            claimToken: claimed.claimToken,
            outcome: "conversation_missing"
          });
        } else {
          completeScheduledTaskDispatch({
            id: task.id,
            claimToken: claimed.claimToken,
            outcome: "failed",
            error: message
          });
        }
      }
    }, true);
  };
}
