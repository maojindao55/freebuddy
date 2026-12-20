import { nanoid } from "nanoid";
import {
  appendItems,
  getParser,
  parseStoredStreamItems,
  plainAssistantText,
  serializeStreamItemsForPersist,
  type CliStreamItem,
  type ParseContext
} from "@freebuddy/cli-stream";
import type { RemoteUser } from "../cli/users.js";
import { getOwnerUser } from "../cli/users.js";
import { runAsCaller } from "../cli/callerContext.js";
import { pickAutoApprovedOption } from "../cli/acp.js";
import {
  appendMessage,
  clearConversationButlerSilentUnread,
  listMessages,
  notifyConversationsChanged,
  renameConversation,
  requireOwnedConversation,
  updateMessage,
  type ChatAttachment,
  type Conversation,
  type ConversationMessage
} from "../cli/conversations.js";
import { getDb } from "../cli/db.js";
import { listCliMembers, type CLIMember } from "../cli/members.js";
import { BUTLERBUDDY_AGENT_ID } from "../cli/agentProfiles.js";
import { formatButlerMemoryPromptPrefix } from "../cli/butlerStore.js";
import { getProject, resolveWorkspaceRootsForConversation } from "../cli/projects.js";
import { getToolSession } from "../cli/store.js";
import { getActiveAccountContext } from "../cli/accounts/accountContext.js";
import { getAdapterDefinition, type CLIAdapterId } from "../cli/adapters.js";
import { MAX_MESSAGE_ATTACHMENTS, type DecisionSummary, type RunSummary } from "@freebuddy/protocol/remote";
import { composeRemotePromptWithAttachments, remoteAttachmentService } from "./attachmentService.js";
import { sanitizeRemoteSummaryText } from "./streamProjection.js";
import { getMemberDefaultModel } from "./conversationModels.js";
import { invalidateUsageSummaryCache } from "./usageSummary.js";
import type { CliEventSink } from "../cli/runtime.js";
import type { CliEvent, CliRunArgs } from "../cli/runtimeShared.js";
import {
  takeAuthenticationResolver,
  takePermissionResolver
} from "../cli/runtimeShared.js";
import { clearSessionOwner, recordSessionOwner } from "../cli/sessionOwners.js";
import {
  acceptHeadlessConversationSend,
  acknowledgeConversationSend,
  cancelConversationSend,
  claimHeadlessConversationSend,
  conversationSendEvent,
  releaseHeadlessConversationSend,
  retainHeadlessConversationSendRecovery
} from "../cli/messageQueue.js";
import {
  conversationContextPromptPrefix,
  listResolvedConversationContextPayloads
} from "../cli/conversationContext.js";
import {
  buildConversationTitle,
  inferConversationTitleSource,
  isInternalSkillAnnouncementTitle,
  sessionTitleFromItems,
  shouldApplyAgentSessionTitle
} from "../shared/conversationTitle.js";
import {
  getDesktopRunConversationId,
  listActiveDesktopRuns,
  stopDesktopRun,
  wasDesktopRunStopped
} from "./desktopRuns.js";

type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
type AuthenticationOutcome = { outcome: "selected"; methodId: string } | { outcome: "cancelled" };

export interface RemoteTurnResult {
  conversationId: string;
  messageId: string;
  runId: string;
}

export interface RemoteTurnEventMeta {
  runId: string;
  conversationId: string;
  agentId?: string;
  cwd?: string;
  workspaceRoots: readonly string[];
  parsedItems?: readonly CliStreamItem[];
  decision?: DecisionSummary;
}

export type RemoteTurnEventSink = (event: CliEvent, meta?: RemoteTurnEventMeta) => void;

export interface TurnCoordinatorDependencies {
  getOwner(): RemoteUser | null;
  runAsOwner<T>(ownerId: string, callback: () => T): T;
  requireOwnedConversation(id: string): Conversation | undefined;
  getProject(id: string): unknown;
  getMembers(): CLIMember[];
  listMessages(conversationId: string): ConversationMessage[];
  appendTurnMessages(
    userInput: Parameters<typeof appendMessage>[0],
    assistantInput: Parameters<typeof appendMessage>[0]
  ): [ConversationMessage, ConversationMessage];
  updateMessage(input: Parameters<typeof updateMessage>[0]): void;
  renameConversation?: typeof renameConversation;
  claimConversationSend(input: { conversationId: string; sessionId: string }): boolean;
  acceptConversationSend(input: { conversationId: string; sessionId: string }): void;
  releaseConversationSend(input: { conversationId: string; sessionId: string }): void;
  conversationSendEvent(conversationId: string, runId: string, event: CliEvent): void;
  acknowledgeConversationSend(messageId: string): void;
  retainConversationSendRecovery?(input: { conversationId: string; sessionId: string }, recover: () => boolean): void;
  cancelConversationSend?(sessionId: string): void;
  getToolSession(agentId: string, workspacePath: string): { adapter: string; sessionId: string; accountId?: string } | undefined;
  getActiveAccountId(adapter: string): string | undefined;
  getMemberDefaultModel(member: CLIMember): string | undefined;
  run(args: CliRunArgs, sink: CliEventSink): Promise<void>;
  loadStop(): ((sessionId: string) => boolean) | Promise<(sessionId: string) => boolean>;
  resolvePermission(sessionId: string, requestId: string, decision: PermissionOutcome): boolean;
  resolveAuthentication(sessionId: string, requestId: string, decision: AuthenticationOutcome): boolean;
  resolveWorkspaceRoots(conversation: Conversation): string[];
  getContextReferences(conversationId: string): ReturnType<typeof listResolvedConversationContextPayloads>;
  getContextPrompt(references: ReturnType<typeof listResolvedConversationContextPayloads>): string;
  getButlerMemoryPromptPrefix?(): string;
  getAdapterDefinition(adapter: string): ReturnType<typeof getAdapterDefinition>;
  consumeAttachments?(attachmentIds: readonly string[]): ChatAttachment[];
  /** Persist inline base64 images to generated media files (defaults to the shared attachment service). */
  materializeStreamItems?(items: CliStreamItem[]): CliStreamItem[];
  listDesktopRuns?(ownerId: string): RunSummary[];
  getDesktopRunConversationId?(runId: string): string | undefined;
  wasDesktopRunStopped?(runId: string): boolean;
  stopDesktopRun?(runId: string, ownerId: string, killSession: (sessionId: string) => boolean): boolean;
}

interface PendingDecisionRecord {
  decisionId: string;
  requestId: string;
  kind: "permission" | "authentication";
  runId: string;
  conversationId: string;
  summary: string;
  tool?: string;
  allowChoiceId?: string;
}

interface ActiveTurn {
  conversationId: string;
  ownerId: string;
  agentId: string;
  messageId: string;
  runId: string;
  startedAt: string;
  cwd?: string;
  workspaceRoots: string[];
  parser: ReturnType<typeof getParser>;
  parseContext: ParseContext;
  items: CliStreamItem[];
  lastEmittedItems: CliStreamItem[];
  stopped: boolean;
  terminal: boolean;
  closing: boolean;
  terminalPublished?: boolean;
  terminalRecovery?: () => boolean;
  hasTerminalError: boolean;
  acceptsAgentTitle: boolean;
  permissionOptions: Map<string, Set<string>>;
  authenticationMethods: Map<string, Set<string>>;
  pendingDecisions: Map<string, PendingDecisionRecord>;
  onEvent?: RemoteTurnEventSink;
}

const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_RECENT_RUN_METADATA = 64;

type TerminalStatus = "done" | "failed" | "killed";
interface TerminalDescription {
  status: TerminalStatus;
  items: unknown[];
  done: Extract<CliEvent, { type: "done" }>;
  error?: string;
}

const MAX_CONTENT_LENGTH = 32_768;

/** Prefix random identifiers so every newly created D5 ID satisfies v1 RemoteId. */
export function createRemoteTurnId(randomId: () => string = nanoid): string {
  return `r_${randomId()}`;
}

function collectReplayData(messages: ConversationMessage[]) {
  const messageIds = new Set<string>();
  const agentMessageIds = new Set<string>();
  const contentSignatures = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const items = parseStoredStreamItems(message.content, message.id) ?? [];
    for (const item of items) {
      if ((item.kind === "text" || item.kind === "thinking") && typeof item.messageId === "string") {
        messageIds.add(item.messageId);
        agentMessageIds.add(item.messageId);
      } else if (item.kind === "tool-call" && typeof item.id === "string") {
        messageIds.add(item.id);
      }
      if ((item.kind === "text" || item.kind === "thinking") && item.content.trim()) {
        contentSignatures.add(item.content.trim());
      }
    }
  }
  return {
    knownStreamMessageIds: [...messageIds],
    knownAgentStreamMessageIds: [...agentMessageIds],
    knownStreamContentSignatures: [...contentSignatures]
  };
}

function followupPrompt(messages: ConversationMessage[], prompt: string): string {
  const previous = messages.filter((message) =>
    (message.role === "user" || message.role === "assistant") &&
    !(message.role === "assistant" && ["running", "starting"].includes(message.status))
  ).slice(-12);
  if (previous.length === 0) return prompt;
  const blocks = previous.flatMap((message) => {
    if (message.role === "user") {
      const attNote = message.attachments?.length
        ? `\n[Attachments: ${message.attachments.map((att) => att.name).join(", ")}]`
        : "";
      return [`User:\n${message.content.slice(-1500)}${attNote}`];
    }
    const items = parseStoredStreamItems(message.content, message.id) ?? [];
    const text = plainAssistantText(items).trim();
    return text ? [`Assistant:\n${text.slice(-2000)}`] : [];
  });
  if (blocks.length === 0) return prompt;
  return [
    "Continue the existing FreeBuddy conversation using this recent history.",
    "Prior conversation:",
    blocks.join("\n"),
    "Current user message:",
    prompt
  ].join("\n\n");
}

function latestSessionId(messages: ConversationMessage[], adapter: string): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    if (message.adapter && message.adapter !== adapter) continue;
    const items = parseStoredStreamItems(message.content, message.id) ?? [];
    const session = [...items].reverse().find((item) => item.kind === "session");
    if (session?.kind === "session" && session.sessionId) return session.sessionId;
  }
  return undefined;
}

function storedAgentTitle(messages: ConversationMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const title = sessionTitleFromItems(parseStoredStreamItems(message.content, message.id) ?? []);
    if (title && !isInternalSkillAnnouncementTitle(title)) return title;
  }
  return undefined;
}

/** Main-process only turn owner. It accepts conversation IDs and text; runtime configuration is loaded locally. */
export class RemoteTurnCoordinator {
  private readonly activeByConversation = new Map<string, ActiveTurn>();
  private readonly activeByRunId = new Map<string, ActiveTurn>();
  private readonly recentStoppedRunIds = new Set<string>();
  private readonly recentRunConversations = new Map<string, string>();

  constructor(private readonly dependencies: TurnCoordinatorDependencies) {}

  start(
    conversationId: string,
    content: string,
    onEvent?: RemoteTurnEventSink,
    attachmentIds?: readonly string[]
  ): RemoteTurnResult {
    if (
      typeof conversationId !== "string" || !conversationId ||
      typeof content !== "string" || content.length > MAX_CONTENT_LENGTH ||
      !validAttachmentIds(attachmentIds) ||
      (!content.trim() && (!attachmentIds || attachmentIds.length === 0))
    ) {
      throw new Error("invalid_request");
    }
    const owner = this.getEnabledOwner();
    if (!owner) throw new Error("owner_unavailable");
    return this.dependencies.runAsOwner(owner.id, () =>
      this.startAsOwner(owner, conversationId, content, onEvent, attachmentIds));
  }

  /**
   * Starts a headless turn using already-persisted ChatAttachment entries (for
   * example scheduled sends consumed when the task was created).
   */
  startWithAttachments(
    conversationId: string,
    content: string,
    attachments: readonly ChatAttachment[],
    onEvent?: RemoteTurnEventSink
  ): RemoteTurnResult {
    if (
      typeof conversationId !== "string" || !conversationId ||
      typeof content !== "string" || content.length > MAX_CONTENT_LENGTH ||
      !Array.isArray(attachments) || attachments.length > MAX_MESSAGE_ATTACHMENTS ||
      (!content.trim() && attachments.length === 0)
    ) {
      throw new Error("invalid_request");
    }
    const owner = this.getEnabledOwner();
    if (!owner) throw new Error("owner_unavailable");
    return this.dependencies.runAsOwner(owner.id, () =>
      this.startAsOwner(owner, conversationId, content, onEvent, undefined, attachments));
  }

  async stop(runId: string): Promise<boolean> {
    const turn = this.activeByRunId.get(runId);
    if (!turn) {
      const desktopConversationId = this.dependencies.getDesktopRunConversationId?.(runId);
      if (!desktopConversationId) return false;
      const stop = await this.dependencies.loadStop();
      const owner = this.getEnabledOwner();
      if (!owner) return false;
      return this.dependencies.runAsOwner(owner.id, () => {
        const conv = this.dependencies.requireOwnedConversation(desktopConversationId);
        if (!conv || (conv.ownerId !== null && conv.ownerId !== undefined && conv.ownerId !== owner.id)) return false;
        return this.dependencies.stopDesktopRun?.(runId, owner.id, stop) ?? false;
      });
    }
    if (turn.closing || turn.terminal) return false;
    // Resolve the runtime before checking current access so authorization and stop are synchronous.
    const stop = await this.dependencies.loadStop();
    if (turn.closing || turn.terminal) return false;
    const owner = this.getEnabledOwner();
    if (!owner || owner.id !== turn.ownerId) return false;
    const stopped = this.dependencies.runAsOwner(owner.id, () => {
      if (!this.getOwnedConversation(owner.id, turn.conversationId)) return false;
      return stop(turn.runId);
    });
    if (stopped) {
      turn.stopped = true;
      this.recordStoppedRun(turn.runId);
      try { this.dependencies.cancelConversationSend?.(turn.runId); }
      catch { /* stop remains accepted; terminal persistence will reconcile the queue */ }
    }
    return stopped;
  }

  respondPermission(runId: string, requestId: string, optionId?: string): boolean {
    const turn = this.activeByRunId.get(runId);
    const options = turn?.permissionOptions.get(requestId);
    if (!turn || turn.closing || turn.terminal || !options || (optionId !== undefined && !options.has(optionId))) return false;
    const decision: PermissionOutcome = optionId !== undefined ? { outcome: "selected", optionId } : { outcome: "cancelled" };
    const resolved = this.dependencies.runAsOwner(turn.ownerId, () =>
      this.dependencies.resolvePermission(turn.runId, requestId, decision));
    if (resolved) {
      turn.permissionOptions.delete(requestId);
      this.deletePendingDecisionByRequest(turn, "permission", requestId);
    }
    return resolved;
  }

  respondAuthentication(runId: string, requestId: string, methodId?: string): boolean {
    const turn = this.activeByRunId.get(runId);
    const methods = turn?.authenticationMethods.get(requestId);
    if (!turn || turn.closing || turn.terminal || !methods || (methodId !== undefined && !methods.has(methodId))) return false;
    const decision: AuthenticationOutcome = methodId !== undefined ? { outcome: "selected", methodId } : { outcome: "cancelled" };
    const resolved = this.dependencies.runAsOwner(turn.ownerId, () =>
      this.dependencies.resolveAuthentication(turn.runId, requestId, decision));
    if (resolved) {
      turn.authenticationMethods.delete(requestId);
      this.deletePendingDecisionByRequest(turn, "authentication", requestId);
    }
    return resolved;
  }

  activeRuns(): RunSummary[] {
    const owner = this.getEnabledOwner();
    if (!owner) return [];
    const runs: RunSummary[] = [];
    const seen = new Set<string>();
    for (const turn of this.activeByRunId.values()) {
      if (turn.ownerId !== owner.id || turn.closing || turn.terminal || turn.stopped) continue;
      if (!REMOTE_ID_RE.test(turn.runId) || !REMOTE_ID_RE.test(turn.conversationId)) continue;
      seen.add(turn.runId);
      runs.push({
        runId: turn.runId,
        conversationId: turn.conversationId,
        ...(REMOTE_ID_RE.test(turn.agentId) ? { agentId: turn.agentId } : {}),
        status: "running",
        startedAt: turn.startedAt
      });
    }
    for (const run of this.dependencies.listDesktopRuns?.(owner.id) ?? []) {
      if (seen.has(run.runId)) continue;
      if (!REMOTE_ID_RE.test(run.runId) || !REMOTE_ID_RE.test(run.conversationId)) continue;
      seen.add(run.runId);
      runs.push(run);
    }
    return runs;
  }

  pendingDecisions(): DecisionSummary[] {
    const owner = this.getEnabledOwner();
    if (!owner) return [];
    const decisions: DecisionSummary[] = [];
    for (const turn of this.activeByRunId.values()) {
      if (turn.ownerId !== owner.id || turn.closing || turn.terminal || turn.stopped) continue;
      for (const record of turn.pendingDecisions.values()) {
        decisions.push(toDecisionSummary(record));
      }
    }
    return decisions;
  }

  getDecisionSummary(runId: string, requestId: string): DecisionSummary | undefined {
    const turn = this.activeByRunId.get(runId);
    if (!turn) return undefined;
    for (const record of turn.pendingDecisions.values()) {
      if (record.requestId === requestId) return toDecisionSummary(record);
    }
    return undefined;
  }

  wasStopped(runId: string): boolean {
    return Boolean(
      this.activeByRunId.get(runId)?.stopped ||
      this.recentStoppedRunIds.has(runId) ||
      this.dependencies.wasDesktopRunStopped?.(runId)
    );
  }

  getRunConversationId(runId: string): string | undefined {
    return (
      this.activeByRunId.get(runId)?.conversationId ??
      this.recentRunConversations.get(runId) ??
      this.dependencies.getDesktopRunConversationId?.(runId)
    );
  }

  getRunContext(runId: string): {
    conversationId: string;
    agentId?: string;
    cwd?: string;
    workspaceRoots: readonly string[];
    lastEmittedItems: readonly CliStreamItem[];
  } | undefined {
    const turn = this.activeByRunId.get(runId);
    if (!turn) return undefined;
    return {
      conversationId: turn.conversationId,
      ...(REMOTE_ID_RE.test(turn.agentId) ? { agentId: turn.agentId } : {}),
      ...(turn.cwd ? { cwd: turn.cwd } : {}),
      workspaceRoots: turn.workspaceRoots,
      lastEmittedItems: turn.lastEmittedItems
    };
  }

  resolveRemoteDecision(
    kind: "permission" | "authentication",
    decisionId: string,
    allow: boolean
  ):
    | { ok: true; decisionId: string; runId: string; conversationId: string }
    | { ok: false; code: "not_found" | "conflict" | "forbidden"; message: string } {
    const owner = this.getEnabledOwner();
    if (!owner) {
      return { ok: false, code: "forbidden", message: "Local owner administrator is unavailable" };
    }
    for (const turn of this.activeByRunId.values()) {
      const record = turn.pendingDecisions.get(decisionId);
      if (!record) continue;
      if (turn.ownerId !== owner.id || turn.closing || turn.terminal || turn.stopped) {
        return { ok: false, code: "conflict", message: "Decision is no longer active" };
      }
      if (record.kind !== kind) {
        return { ok: false, code: "conflict", message: "Decision kind does not match" };
      }
      if (allow && !record.allowChoiceId) {
        return { ok: false, code: "conflict", message: "No safe approval option is available" };
      }
      const resolved = kind === "permission"
        ? this.respondPermission(turn.runId, record.requestId, allow ? record.allowChoiceId : undefined)
        : this.respondAuthentication(turn.runId, record.requestId, allow ? record.allowChoiceId : undefined);
      if (!resolved) {
        return { ok: false, code: "conflict", message: "Decision could not be resolved" };
      }
      turn.pendingDecisions.delete(decisionId);
      return { ok: true, decisionId, runId: turn.runId, conversationId: turn.conversationId };
    }
    return { ok: false, code: "not_found", message: "Decision is no longer pending" };
  }

  private recordStoppedRun(runId: string): void {
    this.recentStoppedRunIds.add(runId);
    while (this.recentStoppedRunIds.size > MAX_RECENT_RUN_METADATA) {
      const oldest = this.recentStoppedRunIds.values().next().value;
      if (oldest === undefined) break;
      this.recentStoppedRunIds.delete(oldest);
    }
  }

  private recordRunConversation(runId: string, conversationId: string): void {
    this.recentRunConversations.delete(runId);
    this.recentRunConversations.set(runId, conversationId);
    while (this.recentRunConversations.size > MAX_RECENT_RUN_METADATA) {
      const oldest = this.recentRunConversations.keys().next().value;
      if (oldest === undefined) break;
      this.recentRunConversations.delete(oldest);
    }
  }

  private deletePendingDecisionByRequest(
    turn: ActiveTurn,
    kind: "permission" | "authentication",
    requestId: string
  ): void {
    for (const [decisionId, record] of turn.pendingDecisions.entries()) {
      if (record.kind === kind && record.requestId === requestId) {
        turn.pendingDecisions.delete(decisionId);
      }
    }
  }

  private getEnabledOwner(): RemoteUser | undefined {
    const owner = this.dependencies.getOwner();
    return owner?.isOwner && !owner.disabled ? owner : undefined;
  }

  private getOwnedConversation(ownerId: string, id: string): Conversation | undefined {
    const conversation = this.dependencies.requireOwnedConversation(id);
    // The local admin role can read other users' conversations. A headless turn needs exact ownership.
    return conversation?.ownerId === ownerId ? conversation : undefined;
  }

  private startAsOwner(
    owner: RemoteUser,
    conversationId: string,
    content: string,
    onEvent?: RemoteTurnEventSink,
    attachmentIds?: readonly string[],
    preloadedAttachments?: readonly ChatAttachment[]
  ): RemoteTurnResult {
    const conversation = this.getOwnedConversation(owner.id, conversationId);
    if (!conversation || conversation.archived) throw new Error("conversation_not_found");
    if (this.activeByConversation.has(conversationId)) throw new Error("conversation_busy");
    if (conversation.kind === "workflow" || conversation.kind === "delegation") throw new Error("conversation_type_unsupported");
    if (conversation.projectId && !this.dependencies.getProject(conversation.projectId)) throw new Error("project_not_found");
    const member = this.dependencies.getMembers().find((candidate) => candidate.id === conversation.agentId && candidate.enabled !== false);
    if (!member) throw new Error("agent_unavailable");
    const definition = this.dependencies.getAdapterDefinition(member.cli.adapter);
    if (!definition) throw new Error("agent_unavailable");

    const runId = createRemoteTurnId();
    const claim = { conversationId, sessionId: runId };
    if (!this.dependencies.claimConversationSend(claim)) throw new Error("conversation_busy");
    try {
      return this.startClaimedTurn(
        owner,
        conversation,
        member,
        definition,
        runId,
        content,
        onEvent,
        attachmentIds,
        preloadedAttachments
      );
    } catch (error) {
      this.dependencies.releaseConversationSend(claim);
      throw error;
    }
  }

  private startClaimedTurn(
    owner: RemoteUser,
    conversation: Conversation,
    member: CLIMember,
    definition: NonNullable<ReturnType<typeof getAdapterDefinition>>,
    runId: string,
    content: string,
    onEvent?: RemoteTurnEventSink,
    attachmentIds?: readonly string[],
    preloadedAttachments?: readonly ChatAttachment[]
  ): RemoteTurnResult {
    const conversationId = conversation.id;
    let attachments: ChatAttachment[] = preloadedAttachments ? [...preloadedAttachments] : [];
    if (!preloadedAttachments && attachmentIds && attachmentIds.length > 0) {
      if (!this.dependencies.consumeAttachments) {
        throw new Error("attachment_not_found");
      }
      attachments = this.dependencies.consumeAttachments(attachmentIds);
    }
    const previousMessages = this.dependencies.listMessages(conversationId);
    const messageId = createRemoteTurnId();
    const userMessageId = createRemoteTurnId();
    const toolSessionScope = `conversation:${conversationId}`;
    const priorToolSession = this.dependencies.getToolSession(member.id, toolSessionScope);
    const activeAccountId = this.dependencies.getActiveAccountId(member.cli.adapter);
    const accountMismatch = Boolean(activeAccountId && priorToolSession?.accountId &&
      activeAccountId !== priorToolSession.accountId);
    const storedSessionId = priorToolSession?.adapter === member.cli.adapter && !accountMismatch
      ? priorToolSession.sessionId : undefined;
    const resumedSessionId = accountMismatch
      ? undefined
      : storedSessionId ?? latestSessionId(previousMessages, member.cli.adapter);
    const replay = collectReplayData(previousMessages);
    const references = this.dependencies.getContextReferences(conversationId);
    const effectivePrompt = composeRemotePromptWithAttachments(content, attachments);
    const contextPrompt = resumedSessionId ? effectivePrompt : followupPrompt(previousMessages, effectivePrompt);
    const contextPrefix = this.dependencies.getContextPrompt(references);
    const memoryPrefix =
      member.id === BUTLERBUDDY_AGENT_ID
        ? this.dependencies.getButlerMemoryPromptPrefix?.() ?? ""
        : "";
    const prompt = `${memoryPrefix}${contextPrefix ? `${contextPrefix}${contextPrompt}` : contextPrompt}`;
    const workspaceRoots = this.dependencies.resolveWorkspaceRoots(conversation);
    const memberDefaultModel = this.dependencies.getMemberDefaultModel(member)?.trim();
    const configOptionOverrides = {
      ...(memberDefaultModel ? { model: memberDefaultModel } : {}),
      ...(conversation.configOptionOverrides ?? {})
    };
    const [user, assistant] = this.dependencies.appendTurnMessages(
      {
        id: userMessageId, conversationId, role: "user", status: "sent", content,
        ...(attachments.length > 0 ? { attachments } : {}),
        authorUsername: owner.username
      },
      {
        id: messageId, conversationId, role: "assistant", status: "running", content: "[]",
        taskId: runId, agentId: member.id, agentName: member.name, adapter: member.cli.adapter
      }
    );

    const titleSource = inferConversationTitleSource(conversation);
    const turn: ActiveTurn = {
      conversationId, ownerId: owner.id, agentId: member.id, messageId, runId,
      startedAt: new Date().toISOString(), cwd: conversation.cwd, workspaceRoots,
      parser: getParser(definition.streamMode), parseContext: {}, items: [], lastEmittedItems: [],
      stopped: false, terminal: false, closing: false, hasTerminalError: false,
      acceptsAgentTitle: (titleSource === "default" || titleSource === "prompt") &&
        !previousMessages.some(message => Boolean(message.workflowRunId)),
      permissionOptions: new Map(), authenticationMethods: new Map(), pendingDecisions: new Map(), onEvent
    };
    const runArgs: CliRunArgs = {
      sessionId: runId,
      conversationId,
      agentId: member.id,
      agentName: member.name,
      adapter: member.cli.adapter as CLIAdapterId,
      binary: member.cli.binary,
      extraArgs: member.cli.extraArgs,
      prompt,
      ...(attachments.length > 0 ? {
        promptAttachments: attachments.map((attachment) => ({
          path: attachment.path,
          kind: attachment.kind,
          mimeType: attachment.mimeType,
          name: attachment.name
        }))
      } : {}),
      cwd: conversation.cwd,
      workspaceRoots,
      toolSessionScope,
      ...(resumedSessionId ? { toolSessionId: resumedSessionId } : {}),
      env: member.cli.env,
      approvalMode: conversation.approvalMode ?? member.cli.approvalMode,
      ...(Object.keys(configOptionOverrides).length ? { configOptionOverrides } : {}),
      showStderr: member.cli.showStderr,
      resumeToolSession: true,
      userMessageId: user.id,
      ...replay,
      skills: conversation.skillSnapshot,
      announceSkills: !resumedSessionId,
      ...(references.length ? { contextReferences: references } : {})
    };

    try {
      this.dependencies.acceptConversationSend({ conversationId, sessionId: runId });
    } catch (error) {
      // Both rows were committed together. If the shared lease cannot be
      // accepted, leave a durable failed placeholder rather than a spinner.
      try {
        this.dependencies.updateMessage({ id: assistant.id, status: "failed" });
      } catch {
        const recover = () => {
          try {
            this.dependencies.updateMessage({ id: assistant.id, status: "failed" });
            return true;
          } catch {
            return false;
          }
        };
        try { this.dependencies.retainConversationSendRecovery?.({ conversationId, sessionId: runId }, recover); }
        catch { /* the running assistant row still blocks both send paths */ }
      }
      throw error;
    }
    this.activeByConversation.set(conversationId, turn);
    this.activeByRunId.set(runId, turn);
    this.recordRunConversation(runId, conversationId);
    recordSessionOwner(runId, owner.id);
    if (titleSource === "default" && turn.acceptsAgentTitle && this.dependencies.renameConversation) {
      try {
        const agentTitle = storedAgentTitle(previousMessages);
        if (agentTitle && this.applyAgentTitle(turn, agentTitle)) {
          turn.acceptsAgentTitle = false;
        } else {
          const firstPrompt = previousMessages.find(message => message.role === "user" && message.content.trim())?.content
            || (content.trim() ? content : attachments[0]?.name ?? "");
          const title = buildConversationTitle({ prompt: firstPrompt, fallback: conversation.title });
          if (!isInternalSkillAnnouncementTitle(title)) {
            const current = this.dependencies.requireOwnedConversation(conversationId);
            if (current && inferConversationTitleSource(current) === "default") {
              this.dependencies.renameConversation(conversationId, title, "prompt");
            }
          }
        }
      } catch { /* A title write does not affect the accepted turn. */ }
    }
    void this.execute(turn, runArgs);
    return { conversationId, messageId: user.id, runId };
  }

  private applyAgentTitle(turn: ActiveTurn, title: string): boolean {
    const rename = this.dependencies.renameConversation;
    if (!rename) return false;
    return this.dependencies.runAsOwner(turn.ownerId, () => {
      const current = this.dependencies.requireOwnedConversation(turn.conversationId);
      if (!current || !shouldApplyAgentSessionTitle(current, title)) return false;
      rename(turn.conversationId, title, "agent");
      return true;
    });
  }

  private async execute(turn: ActiveTurn, args: CliRunArgs): Promise<void> {
    try {
      await this.dependencies.run(args, (event) => this.acceptEvent(turn, event));
    } catch {
      // Runtime throws and resolves without done share the same finalizer.
    } finally {
      if (!turn.terminal && !turn.terminalRecovery) this.persistFailure(turn);
      turn.permissionOptions.clear();
      turn.authenticationMethods.clear();
      turn.pendingDecisions.clear();
      if (turn.terminal) clearSessionOwner(turn.runId);
      if (this.activeByConversation.get(turn.conversationId) === turn) this.activeByConversation.delete(turn.conversationId);
      if (this.activeByRunId.get(turn.runId) === turn) this.activeByRunId.delete(turn.runId);
    }
  }

  private materializeItems(items: CliStreamItem[]): CliStreamItem[] {
    if (items.length === 0) return items;
    try {
      return this.dependencies.materializeStreamItems
        ? this.dependencies.materializeStreamItems(items)
        : remoteAttachmentService.materializeStreamItemsInlineImages(items);
    } catch {
      return items;
    }
  }

  private acceptEvent(turn: ActiveTurn, event: CliEvent): void {
    // Runtime callbacks can arrive after a terminal event (for example, a
    // duplicate close notification). Once closing starts, the first terminal
    // event owns finalization even if storage needs a later retry.
    if (turn.terminal || turn.closing) return;
    let emittedItems: CliStreamItem[] = [];
    let emittedDecision: DecisionSummary | undefined;
    if (event.type === "stdout") {
      emittedItems = this.materializeItems(turn.parser.parseStdoutLine(event.content, turn.parseContext));
      turn.items = appendItems(turn.items, emittedItems);
    } else if (event.type === "stderr") {
      emittedItems = turn.parser.parseStderrLine?.(event.content, turn.parseContext) ??
        [{ kind: "command-output", content: event.content, stream: "stderr" }];
      turn.items = appendItems(turn.items, emittedItems);
    } else if (event.type === "items") {
      emittedItems = this.materializeItems(event.items as unknown as CliStreamItem[]);
      turn.items = appendItems(turn.items, emittedItems);
      const session = [...event.items].reverse().find((item) => item.kind === "session");
      if (session?.kind === "session") turn.parseContext.sessionId = session.sessionId;
    } else if (event.type === "terminal-update") {
      emittedItems = [{
        kind: "terminal-embed", terminalId: event.terminalId, output: event.output,
        truncated: event.truncated, exitCode: event.exitCode, exited: event.exited, running: event.running
      }];
      turn.items = appendItems(turn.items, emittedItems);
    } else if (event.type === "error") {
      turn.hasTerminalError = true;
      emittedItems = [{ kind: "error", message: event.message, terminal: true }];
      turn.items = appendItems(turn.items, emittedItems);
    } else if (event.type === "permission") {
      turn.permissionOptions.set(event.request.requestId, new Set(event.request.options.map((option) => option.optionId)));
      const pathOptions = { cwd: turn.cwd, workspaceRoots: turn.workspaceRoots };
      const allowChoiceId =
        event.request.options.find((option) => option.kind === "allow_once")?.optionId ??
        pickAutoApprovedOption(event.request.options)?.optionId ??
        event.request.options.find((option) =>
          !/^(reject|deny|cancel)/i.test(option.kind ?? "") &&
          !/^(reject|deny|cancel)/i.test(option.optionId)
        )?.optionId;
      const toolTitle = event.request.toolCall?.title;
      const toolKind = event.request.toolCall?.kind;
      const rawSummary = toolTitle
        ? `Permission requested: ${toolTitle}`
        : toolKind
          ? `Permission requested for ${toolKind} tool`
          : "Agent requested tool permission";
      const summary = sanitizeRemoteSummaryText(rawSummary, 512, pathOptions) || "Agent requested tool permission";
      const rawTool = toolTitle || toolKind;
      const tool = rawTool ? sanitizeRemoteSummaryText(rawTool, 128, pathOptions) || undefined : undefined;
      const decisionId = REMOTE_ID_RE.test(event.request.requestId) ? event.request.requestId : createRemoteTurnId();
      const record: PendingDecisionRecord = {
        decisionId,
        requestId: event.request.requestId,
        kind: "permission",
        runId: turn.runId,
        conversationId: turn.conversationId,
        summary,
        ...(tool ? { tool } : {}),
        ...(allowChoiceId ? { allowChoiceId } : {})
      };
      turn.pendingDecisions.set(decisionId, record);
      emittedDecision = toDecisionSummary(record);
    } else if (event.type === "permission-resolved") {
      turn.permissionOptions.delete(event.requestId);
      emittedDecision = this.getDecisionSummary(turn.runId, event.requestId);
      this.deletePendingDecisionByRequest(turn, "permission", event.requestId);
    } else if (event.type === "authentication") {
      turn.authenticationMethods.set(event.request.requestId, new Set(event.request.methods.map((method) => method.methodId)));
      const pathOptions = { cwd: turn.cwd, workspaceRoots: turn.workspaceRoots };
      const allowChoiceId = event.request.methods[0]?.methodId;
      const methodLabels = event.request.methods.map((method) => method.name || method.methodId).filter(Boolean).join(", ");
      const rawSummary = methodLabels
        ? `${event.request.agentName} requires authentication (${methodLabels})`
        : `${event.request.agentName} requires authentication`;
      const summary = sanitizeRemoteSummaryText(rawSummary, 512, pathOptions) || "Agent requires authentication";
      const decisionId = REMOTE_ID_RE.test(event.request.requestId) ? event.request.requestId : createRemoteTurnId();
      const record: PendingDecisionRecord = {
        decisionId,
        requestId: event.request.requestId,
        kind: "authentication",
        runId: turn.runId,
        conversationId: turn.conversationId,
        summary,
        ...(allowChoiceId ? { allowChoiceId } : {})
      };
      turn.pendingDecisions.set(decisionId, record);
      emittedDecision = toDecisionSummary(record);
    } else if (event.type === "authentication-resolved") {
      turn.authenticationMethods.delete(event.requestId);
      emittedDecision = this.getDecisionSummary(turn.runId, event.requestId);
      this.deletePendingDecisionByRequest(turn, "authentication", event.requestId);
    } else if (event.type === "done") {
      turn.closing = true;
      const status = turn.stopped ? "killed" : event.exitCode === 0 && !turn.hasTerminalError ? "done" : "failed";
      const error = status === "failed" && !turn.hasTerminalError ? "Agent run failed." : undefined;
      this.commitTerminal(turn, this.describeTerminal(turn, status, event, error));
      return;
    }
    this.dependencies.updateMessage({ id: turn.messageId, content: serializeStreamItemsForPersist(turn.items) });
    if (turn.acceptsAgentTitle) {
      const title = sessionTitleFromItems(emittedItems);
      if (title) {
        try {
          if (this.applyAgentTitle(turn, title)) turn.acceptsAgentTitle = false;
        } catch { /* The session metadata is persisted even if the title write fails. */ }
      }
    }
    this.dependencies.conversationSendEvent(turn.conversationId, turn.runId, event);
    turn.lastEmittedItems = emittedItems;
    try { turn.onEvent?.(event, this.eventMeta(turn, emittedItems, emittedDecision)); } catch { /* consumer disconnects cannot stop a host-owned run */ }
    finally { turn.lastEmittedItems = []; }
  }

  private persistFailure(turn: ActiveTurn): void {
    if (turn.terminal || turn.terminalRecovery) return;
    turn.closing = true;
    const status = turn.stopped ? "killed" : "failed";
    const done = { type: "done", exitCode: -1 } as const;
    const error = status === "failed" && !turn.hasTerminalError ? "Agent run failed." : undefined;
    this.commitTerminal(turn, this.describeTerminal(turn, status, done, error));
  }

  private describeTerminal(
    turn: ActiveTurn,
    status: TerminalStatus,
    done: Extract<CliEvent, { type: "done" }>,
    error?: string
  ): TerminalDescription {
    const danglingStatus: "completed" | "failed" = status === "done" ? "completed" : "failed";
    const streamItems = turn.items.map((item) =>
      item.kind === "tool-call" && (item.status === "pending" || item.status === "running")
        ? { ...item, status: danglingStatus }
        : item
    );
    const items: unknown[] = [...streamItems];
    if (error) items.push({ kind: "error", message: error, terminal: true });
    items.push({ kind: "done", exitCode: done.exitCode });
    return { status, items, done, ...(error ? { error } : {}) };
  }

  private commitTerminal(turn: ActiveTurn, terminal: TerminalDescription): void {
    if (turn.terminal || turn.terminalRecovery) return;
    if (!this.writeTerminal(turn, terminal.status, terminal.items)) {
      this.retainTerminalRecovery(turn, terminal);
      return;
    }
    turn.terminal = true;
    this.finishSharedClaim(turn, terminal.done);
    this.publishTerminal(turn, terminal.error, terminal.done);
  }

  private writeTerminal(turn: ActiveTurn, status: TerminalStatus, items: unknown[]): boolean {
    try {
      this.dependencies.updateMessage({ id: turn.messageId, status, content: serializeStreamItemsForPersist(items) });
      return true;
    } catch {
      // A smaller status-only write can still close the assistant row if the
      // serialized stream itself is rejected by storage.
      try {
        this.dependencies.updateMessage({ id: turn.messageId, status });
        return true;
      } catch {
        return false;
      }
    }
  }

  private retainTerminalRecovery(
    turn: ActiveTurn,
    terminal: TerminalDescription
  ): void {
    const recover = (): boolean => {
      if (turn.terminal) return true;
      if (!this.writeTerminal(turn, terminal.status, terminal.items)) return false;
      turn.terminal = true;
      turn.terminalRecovery = undefined;
      this.finishSharedClaim(turn, terminal.done);
      this.publishTerminal(turn, terminal.error, terminal.done);
      return true;
    };
    turn.terminalRecovery = recover;
    try {
      this.dependencies.retainConversationSendRecovery?.(
        { conversationId: turn.conversationId, sessionId: turn.runId }, recover
      );
    } catch {
      // The shared accepted claim remains the fail-closed lock if registration
      // cannot complete; a later queue read still sees the running assistant.
    }
  }

  private eventMeta(
    turn: ActiveTurn,
    parsedItems?: readonly CliStreamItem[],
    decision?: DecisionSummary
  ): RemoteTurnEventMeta {
    return {
      runId: turn.runId,
      conversationId: turn.conversationId,
      ...(REMOTE_ID_RE.test(turn.agentId) ? { agentId: turn.agentId } : {}),
      ...(turn.cwd ? { cwd: turn.cwd } : {}),
      workspaceRoots: turn.workspaceRoots,
      ...(parsedItems && parsedItems.length > 0 ? { parsedItems } : {}),
      ...(decision ? { decision } : {})
    };
  }

  private publishTerminal(turn: ActiveTurn, error: string | undefined, done: Extract<CliEvent, { type: "done" }>): void {
    if (turn.terminalPublished) return;
    turn.terminalPublished = true;
    invalidateUsageSummaryCache();
    if (error) {
      const errorItem: CliStreamItem = { kind: "error", message: error, terminal: true };
      try { turn.onEvent?.({ type: "error", message: error }, this.eventMeta(turn, [errorItem])); } catch { /* consumer disconnected */ }
    }
    try { turn.onEvent?.(done, this.eventMeta(turn)); } catch { /* consumer disconnected */ }
  }

  private finishSharedClaim(turn: ActiveTurn, event: Extract<CliEvent, { type: "done" }>): void {
    try {
      this.dependencies.conversationSendEvent(turn.conversationId, turn.runId, event);
    } catch { /* the shared claim stays held until a later reconciliation */ }
    try { this.dependencies.acknowledgeConversationSend(turn.messageId); }
    catch { /* the shared claim stays held until a later reconciliation */ }
  }
}

function validAttachmentIds(value: unknown): value is readonly string[] | undefined {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MESSAGE_ATTACHMENTS) return false;
  const seen = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || !REMOTE_ID_RE.test(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function toDecisionSummary(record: PendingDecisionRecord): DecisionSummary {
  return {
    decisionId: record.decisionId,
    kind: record.kind,
    runId: record.runId,
    conversationId: record.conversationId,
    summary: record.summary,
    ...(record.tool ? { tool: record.tool } : {})
  };
}

const productionDependencies: TurnCoordinatorDependencies = {
  getOwner: getOwnerUser,
  runAsOwner: (ownerId, callback) => runAsCaller(ownerId, callback, true),
  requireOwnedConversation,
  getProject,
  getMembers: listCliMembers,
  listMessages,
  appendTurnMessages: (userInput, assistantInput) => getDb().transaction(() => {
    clearConversationButlerSilentUnread(userInput.conversationId);
    return [
      appendMessage(userInput),
      appendMessage(assistantInput)
    ] as [ConversationMessage, ConversationMessage];
  })(),
  updateMessage,
  renameConversation: (id, title, source) => {
    renameConversation(id, title, source);
    notifyConversationsChanged(id);
  },
  claimConversationSend: claimHeadlessConversationSend,
  acceptConversationSend: acceptHeadlessConversationSend,
  releaseConversationSend: releaseHeadlessConversationSend,
  retainConversationSendRecovery: retainHeadlessConversationSendRecovery,
  cancelConversationSend,
  conversationSendEvent,
  acknowledgeConversationSend,
  getToolSession: (agentId, workspacePath) => getToolSession(agentId, workspacePath),
  getActiveAccountId: (adapter) => getActiveAccountContext(adapter)?.accountId,
  getMemberDefaultModel,
  run: async (args, sink) => (await import("../cli/runtime.js")).cliRunHeadless(args, sink),
  loadStop: async () => (await import("../cli/runtime.js")).cliKill,
  resolvePermission: (sessionId, requestId, decision) => {
    const resolver = takePermissionResolver(sessionId, requestId);
    if (!resolver) return false;
    resolver(decision);
    return true;
  },
  resolveAuthentication: (sessionId, requestId, decision) => {
    const resolver = takeAuthenticationResolver(sessionId, requestId);
    if (!resolver) return false;
    resolver(decision);
    return true;
  },
  resolveWorkspaceRoots: resolveWorkspaceRootsForConversation,
  getContextReferences: listResolvedConversationContextPayloads,
  getContextPrompt: conversationContextPromptPrefix,
  getButlerMemoryPromptPrefix: formatButlerMemoryPromptPrefix,
  getAdapterDefinition,
  consumeAttachments: (attachmentIds) => remoteAttachmentService.consumeForSend(attachmentIds),
  listDesktopRuns: listActiveDesktopRuns,
  getDesktopRunConversationId,
  wasDesktopRunStopped,
  stopDesktopRun
};

/** Constructed only inside the Electron main process; intentionally absent from the v1 RPC registry. */
export function createRemoteTurnCoordinator(overrides: Partial<TurnCoordinatorDependencies> = {}): RemoteTurnCoordinator {
  return new RemoteTurnCoordinator({ ...productionDependencies, ...overrides });
}

export const remoteTurnCoordinator = createRemoteTurnCoordinator();
