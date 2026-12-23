/**
 * Entity field whitelists.
 *
 * Every entity that reaches a store passes through here first. Two reasons, both deliberate:
 *
 * 1. **No invented fields.** `parseRemoteFrame` validates the envelope, not deep business
 *    payloads, so an entity can legally arrive with keys this client never asked for. Copying a
 *    whitelist means a future or hostile field is dropped instead of being cached and later
 *    rendered.
 * 2. **No secrets.** A cache entry is only ever what `protocol/remote/v1` declares. Tokens,
 *    `session_key`, `Authorization`, terminal secrets or anything else smuggled into an entity
 *    simply has no slot to land in — there is no "copy the rest" path anywhere in this file.
 *
 * An entity whose *required* fields are missing or of the wrong type is dropped (returns `null`)
 * rather than repaired: a half-invented conversation in the list is worse than a missing one.
 */

import {
  exceedsChunkLimit,
  isRemoteId,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type AgentPresentation,
  type AgentSummary,
  type ConversationDigestSource,
  type ConversationDigestStatus,
  type ConversationDigestSummary,
  type ConversationDigestTopic,
  type ConversationModel,
  type ConversationSummary,
  type ConversationTopicStatus,
  type ConversationUnreadInfo,
  type DailyBriefAgentStat,
  type DailyBriefDetail,
  type DailyBriefItem,
  type DailyBriefItemKind,
  type DailyBriefListItem,
  type DailyBriefSource,
  type DailyBriefStatus,
  type DailyBriefWarning,
  type DecisionSummary,
  type HostStatus,
  type MessageAttachment,
  type MessageSummary,
  type ProjectSummary,
  type RemoteButlerDispatchMode,
  type RemoteButlerDispatchStatus,
  type RemoteButlerDispatchWorkspaceMode,
  type RemoteButlerDispatchedTask,
  type RemoteButlerInboxItem,
  type RemoteButlerInboxKind,
  type RemoteButlerInboxPolicy,
  type RemoteButlerInboxProposedAction,
  type RemoteButlerInboxStatus,
  type RemoteButlerInboxSummary,
  type RemoteButlerMemoryCategory,
  type RemoteButlerMemoryItem,
  type RemoteButlerMemorySource,
  type RemoteButlerOverview,
  type RemoteButlerProactiveReplyMode,
  type RemoteButlerProactiveSettings,
  type RemoteButlerRuntime,
  type RemoteButlerUpdateScope,
  type RemoteButlerUpdatedEvent,
  type RemoteButlerWorktreeChangedFile,
  type RemoteButlerWorktreeInspectResult,
  type RemoteButlerWorktreeStatus,
  type RemoteId,
  type RemoteScheduledSendItem,
  type RemoteScheduledSendStatus,
  type RemoteScheduledSendTriggerKind,
  type RemoteScheduledSendUpdatedEvent,
  type RemoteStreamItem,
  type RemoteTimestamp,
  type RunSummary,
  type SnapshotPayload,
  type TaskSummary,
  type UsageProvider,
  type UsageSummary,
  type UsageWindow
} from "../protocol/remote.generated";
import { isAgentIconKey } from "../utils/agentAvatar";

/** Bounded cache arrays: a snapshot is authoritative, not a licence to grow without limit. */
export const MAX_SNAPSHOT_ITEMS = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function id(value: unknown): RemoteId | null {
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}

function optionalId(value: unknown): RemoteId | undefined {
  return id(value) ?? undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function pickConversationModel(value: unknown): ConversationModel | null {
  if (!isRecord(value) || typeof value.modelId !== "string" || !/^[a-f0-9]{64}$/.test(value.modelId)) return null;
  const name = text(value.name)?.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return name ? { modelId: value.modelId, name: Array.from(name).slice(0, 120).join("") } : null;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function timestamp(value: unknown): RemoteTimestamp | null {
  return typeof value === "string" && value.length > 0 && value.length <= 40 ? value : null;
}

function optionalTimestamp(value: unknown): RemoteTimestamp | undefined {
  return timestamp(value) ?? undefined;
}

function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

function list(value: unknown): readonly unknown[] | null {
  return Array.isArray(value) ? (value as readonly unknown[]) : null;
}

function pickUsageWindow(value: unknown): UsageWindow | null {
  if (!isRecord(value)) return null;
  const windowSeconds = count(value.windowSeconds);
  const leftPercent = typeof value.leftPercent === "number" && Number.isFinite(value.leftPercent)
    ? Math.max(0, Math.min(100, value.leftPercent))
    : null;
  if (windowSeconds === null || leftPercent === null) return null;
  const group = text(value.group)?.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  const resetAt = optionalTimestamp(value.resetAt);
  return {
    ...(group ? { group: Array.from(group).slice(0, 120).join("") } : {}),
    windowSeconds,
    leftPercent,
    ...(resetAt ? { resetAt } : {})
  };
}

function pickUsageProvider(value: unknown): UsageProvider | null {
  if (!isRecord(value)) return null;
  const provider = oneOf(value.provider, ["codex", "antigravity"] as const);
  const status = oneOf(value.status, ["ok", "not_signed_in", "expired", "unavailable"] as const);
  if (provider === null || status === null) return null;
  const planType = text(value.planType)?.trim();
  const credits = isRecord(value.resetCredits) ? value.resetCredits : null;
  const available = credits ? count(credits.available) : null;
  const total = credits ? count(credits.total) : null;
  const nextExpiresAt = credits ? optionalTimestamp(credits.nextExpiresAt) : undefined;
  return {
    provider,
    status,
    ...(planType && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/.test(planType) ? { planType } : {}),
    agentIds: pickArray(value.agentIds, id).slice(0, 100) as RemoteId[],
    windows: pickArray(value.windows, pickUsageWindow).slice(0, 32) as UsageWindow[],
    ...(available !== null && total !== null
      ? { resetCredits: { available, total, ...(nextExpiresAt ? { nextExpiresAt } : {}) } }
      : {})
  };
}

/** Drops unknown providers and fields; a summary without a timestamp is not usable. */
export function pickUsageSummary(value: unknown): UsageSummary | null {
  if (!isRecord(value)) return null;
  const fetchedAt = timestamp(value.fetchedAt);
  if (fetchedAt === null) return null;
  return { fetchedAt, providers: pickArray(value.providers, pickUsageProvider).slice(0, 8) as UsageProvider[] };
}

function cleanSingleLine(value: unknown, maxChars: number): string {
  const raw = text(value)?.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  return Array.from(raw).slice(0, maxChars).join("");
}

function cleanMultiLine(value: unknown, maxChars: number): string {
  const raw = text(value)?.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
  if (!raw) return "";
  return Array.from(raw).slice(0, maxChars).join("");
}

function hhmmValue(value: unknown): string | null {
  return typeof value === "string" && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value) ? value : null;
}

function pickConversationDigestTopic(value: unknown): ConversationDigestTopic | null {
  if (!isRecord(value)) return null;
  const topicId = id(value.topicId);
  const startMessageId = id(value.startMessageId);
  const endMessageId = id(value.endMessageId);
  const status = oneOf(value.status, ["open", "done", "blocked", "abandoned"] as readonly ConversationTopicStatus[]);
  const source = oneOf(value.source, ["rule", "llm"] as readonly ConversationDigestSource[]);
  const updatedAt = timestamp(value.updatedAt);
  const title = cleanSingleLine(value.title, 160);
  if (
    topicId === null ||
    startMessageId === null ||
    endMessageId === null ||
    status === null ||
    source === null ||
    updatedAt === null ||
    !title
  ) {
    return null;
  }
  const summary = cleanSingleLine(value.summary, 480);
  const rawTurn = count(value.turnCount);
  if (rawTurn === null || rawTurn < 1 || rawTurn > 999) return null;
  const rawFiles = list(value.files);
  const files: string[] = [];
  if (rawFiles) {
    for (const entry of rawFiles.slice(0, 15)) {
      const cleaned = cleanSingleLine(entry, 160);
      if (cleaned) files.push(cleaned);
    }
  }
  return {
    topicId,
    title,
    summary,
    status,
    source,
    startMessageId,
    endMessageId,
    turnCount: rawTurn,
    files,
    updatedAt
  };
}

/** Whitelists and bounds `conversation.digest` fields; rejects missing required metadata. */
export function pickConversationDigest(value: unknown): ConversationDigestSummary | null {
  if (!isRecord(value)) return null;
  const conversationId = id(value.conversationId);
  const source = oneOf(value.source, ["rule", "llm"] as readonly ConversationDigestSource[]);
  const status = oneOf(value.status, ["idle", "queued", "running", "ready", "error"] as readonly ConversationDigestStatus[]);
  const topicCount = count(value.topicCount);
  const updatedAt = timestamp(value.updatedAt);
  if (
    conversationId === null ||
    source === null ||
    status === null ||
    topicCount === null ||
    topicCount > 500 ||
    updatedAt === null ||
    list(value.topics) === null
  ) {
    return null;
  }
  const overallSummary = cleanSingleLine(value.overallSummary, 320);
  const error = cleanSingleLine(value.error, 120);
  const topics = pickArray(value.topics, pickConversationDigestTopic).slice(0, 50) as ConversationDigestTopic[];
  return {
    conversationId,
    ...(overallSummary ? { overallSummary } : {}),
    source,
    status,
    topicCount,
    topics,
    ...(error ? { error } : {}),
    updatedAt
  };
}

const LOCAL_DATE_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

function localDateValue(value: unknown): string | null {
  return typeof value === "string" && LOCAL_DATE_RE.test(value) ? value : null;
}

/** Whitelists and bounds a `brief.list` entry. */
export function pickDailyBriefListItem(value: unknown): DailyBriefListItem | null {
  if (!isRecord(value)) return null;
  const localDate = localDateValue(value.localDate);
  const status = oneOf(value.status, ["idle", "running", "ready", "empty", "error"] as readonly DailyBriefStatus[]);
  const source = oneOf(value.source, ["rule", "llm"] as readonly DailyBriefSource[]);
  const followUpCount = count(value.followUpCount);
  const blockedCount = count(value.blockedCount);
  const conversationCount = count(value.conversationCount);
  const updatedAt = timestamp(value.updatedAt);
  if (
    localDate === null ||
    status === null ||
    source === null ||
    followUpCount === null ||
    followUpCount > 50 ||
    blockedCount === null ||
    blockedCount > 50 ||
    conversationCount === null ||
    conversationCount > 500 ||
    updatedAt === null
  ) {
    return null;
  }
  return {
    localDate,
    status,
    source,
    headline: cleanSingleLine(value.headline, 160),
    followUpCount,
    blockedCount,
    conversationCount,
    updatedAt
  };
}

function pickDailyBriefItem(value: unknown): DailyBriefItem | null {
  if (!isRecord(value)) return null;
  const itemId = id(value.itemId);
  const kind = oneOf(value.kind, ["done", "progress", "blocked"] as readonly DailyBriefItemKind[]);
  const title = cleanSingleLine(value.title, 120);
  if (itemId === null || kind === null || !title) {
    return null;
  }
  const detail = cleanSingleLine(value.detail, 320);
  const next = cleanSingleLine(value.next, 180);
  const conversationId = optionalId(value.conversationId);
  const conversationTitle = cleanSingleLine(value.conversationTitle, 120);
  const agentName = cleanSingleLine(value.agentName, 60);
  const topicId = optionalId(value.topicId);
  const startMessageId = optionalId(value.startMessageId);
  const rawFiles = list(value.files);
  const files: string[] = [];
  if (rawFiles) {
    for (const entry of rawFiles.slice(0, 4)) {
      const cleaned = cleanSingleLine(entry, 120);
      if (cleaned) files.push(cleaned);
    }
  }
  return {
    itemId,
    kind,
    title,
    detail,
    ...(next ? { next } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(conversationTitle ? { conversationTitle } : {}),
    ...(agentName ? { agentName } : {}),
    ...(topicId ? { topicId } : {}),
    ...(startMessageId ? { startMessageId } : {}),
    files
  };
}

/** Whitelists and bounds a `brief.get` detail record. */
export function pickDailyBriefDetail(value: unknown): DailyBriefDetail | null {
  if (!isRecord(value)) return null;
  const localDate = localDateValue(value.localDate);
  const status = oneOf(value.status, ["idle", "running", "ready", "empty", "error"] as readonly DailyBriefStatus[]);
  const source = oneOf(value.source, ["rule", "llm"] as readonly DailyBriefSource[]);
  const updatedAt = timestamp(value.updatedAt);
  const metricsRaw = isRecord(value.metrics) ? value.metrics : null;
  if (
    localDate === null ||
    status === null ||
    source === null ||
    updatedAt === null ||
    metricsRaw === null ||
    list(value.items) === null
  ) {
    return null;
  }
  const requestCount = count(metricsRaw.requestCount);
  const conversationCount = count(metricsRaw.conversationCount);
  const fileCount = count(metricsRaw.fileCount);
  const inputTokens = count(metricsRaw.inputTokens);
  const outputTokens = count(metricsRaw.outputTokens);
  if (
    requestCount === null ||
    conversationCount === null ||
    fileCount === null ||
    inputTokens === null ||
    outputTokens === null ||
    list(metricsRaw.agents) === null
  ) {
    return null;
  }
  const agents: DailyBriefAgentStat[] = [];
  for (const rawAgent of (metricsRaw.agents as readonly unknown[]).slice(0, 6)) {
    if (!isRecord(rawAgent)) continue;
    const name = cleanSingleLine(rawAgent.name, 60);
    const req = count(rawAgent.requestCount);
    if (name && req !== null && req <= 100_000) {
      agents.push({ name, requestCount: req });
    }
  }
  const warning = oneOf(value.warning, ["no_provider", "llm_failed"] as readonly DailyBriefWarning[]);
  return {
    localDate,
    status,
    source,
    headline: cleanSingleLine(value.headline, 160),
    summary: cleanSingleLine(value.summary, 320),
    items: pickArray(value.items, pickDailyBriefItem).slice(0, 12) as DailyBriefItem[],
    metrics: {
      requestCount,
      conversationCount,
      fileCount,
      inputTokens,
      outputTokens,
      agents
    },
    ...(warning ? { warning } : {}),
    updatedAt
  };
}

function pickArray<T>(value: unknown, pick: (item: unknown) => T | null): readonly T[] {
  const items = list(value);
  if (items === null) {
    return [];
  }
  const result: T[] = [];
  for (const item of items.slice(0, MAX_SNAPSHOT_ITEMS)) {
    const picked = pick(item);
    if (picked !== null) {
      result.push(picked);
    }
  }
  return result;
}

export function pickProject(value: unknown): ProjectSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const projectId = id(value.projectId);
  const name = text(value.name);
  const updatedAt = timestamp(value.updatedAt);
  if (projectId === null || name === null || updatedAt === null) {
    return null;
  }
  return { projectId, name, updatedAt };
}

export function pickAgent(value: unknown): AgentSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const agentId = id(value.agentId);
  const name = text(value.name);
  if (agentId === null || name === null || flag(value.available) === null) {
    return null;
  }
  return {
    agentId,
    name,
    available: value.available === true,
    ...(optionalText(value.kind) === undefined ? {} : { kind: value.kind as string })
  };
}

export function pickAgentPresentation(value: unknown): AgentPresentation | undefined {
  if (!isRecord(value) || typeof value.name !== "string") return undefined;
  const name = value.name.trim();
  if (!name || Array.from(name).length > 120) return undefined;
  const agentId = optionalId(value.agentId);
  return {
    name,
    ...(agentId === undefined ? {} : { agentId }),
    ...(isAgentIconKey(value.iconKey) ? { iconKey: value.iconKey } : {})
  };
}

export function pickConversationUnreadInfo(value: unknown): ConversationUnreadInfo | undefined {
  if (!isRecord(value)) return undefined;
  const kind = oneOf(value.kind, ["message", "success", "failure"] as const);
  const at = timestamp(value.at);
  if (kind === null || at === null) return undefined;
  return { kind, at };
}

export function pickHostStatus(value: unknown): HostStatus | null {
  if (!isRecord(value)) {
    return null;
  }
  const hostId = id(value.hostId);
  const appVersion = text(value.appVersion);
  const serverTime = timestamp(value.serverTime);
  if (
    hostId === null ||
    appVersion === null ||
    serverTime === null ||
    flag(value.online) === null ||
    flag(value.remoteEnabled) === null ||
    count(value.activeRunCount) === null ||
    count(value.pendingDecisionCount) === null ||
    count(value.activeTerminalCount) === null ||
    value.protocolVersion !== 1
  ) {
    return null;
  }
  return {
    hostId,
    online: value.online === true,
    appVersion,
    protocolVersion: 1,
    remoteEnabled: value.remoteEnabled === true,
    activeRunCount: value.activeRunCount as number,
    pendingDecisionCount: value.pendingDecisionCount as number,
    activeTerminalCount: value.activeTerminalCount as number,
    serverTime,
    ...(optionalText(value.displayName) === undefined ? {} : { displayName: value.displayName as string })
  };
}

export function pickConversation(value: unknown): ConversationSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const conversationId = id(value.conversationId);
  const title = text(value.title);
  const updatedAt = timestamp(value.updatedAt);
  if (conversationId === null || title === null || updatedAt === null || flag(value.archived) === null) {
    return null;
  }
  return {
    conversationId,
    title,
    archived: value.archived === true,
    updatedAt,
    ...(optionalId(value.projectId) === undefined ? {} : { projectId: value.projectId as RemoteId }),
    ...(optionalTimestamp(value.lastMessageAt) === undefined
      ? {}
      : { lastMessageAt: value.lastMessageAt as RemoteTimestamp })
  };
}

export function pickMessageAttachment(value: unknown): MessageAttachment | null {
  if (!isRecord(value)) {
    return null;
  }
  const attachmentId = id(value.attachmentId);
  const kind = oneOf(value.kind, ["image", "document", "code"] as const);
  const rawName = text(value.name)?.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim() ?? "";
  const mimeType =
    typeof value.mimeType === "string" &&
    value.mimeType.length >= 3 &&
    value.mimeType.length <= 128 &&
    /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/.test(value.mimeType)
      ? value.mimeType
      : null;
  const size = count(value.size);
  if (
    attachmentId === null ||
    kind === null ||
    rawName.length === 0 ||
    Array.from(rawName).length > 120 ||
    mimeType === null ||
    size === null ||
    size > MAX_ATTACHMENT_BYTES
  ) {
    return null;
  }
  return {
    attachmentId,
    kind,
    name: rawName,
    mimeType,
    size
  };
}

export function pickMessage(value: unknown): MessageSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const messageId = id(value.messageId);
  const conversationId = id(value.conversationId);
  const content = text(value.content);
  const createdAt = timestamp(value.createdAt);
  const role = oneOf(value.role, ["user", "assistant", "system"] as const);
  if (messageId === null || conversationId === null || content === null || createdAt === null || role === null) {
    return null;
  }
  const attachments =
    list(value.attachments) !== null
      ? pickArray(value.attachments, pickMessageAttachment).slice(0, MAX_MESSAGE_ATTACHMENTS)
      : [];
  return {
    messageId,
    conversationId,
    role,
    content,
    createdAt,
    ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
    ...(flag(value.truncated) === null ? {} : { truncated: value.truncated === true }),
    ...(optionalId(value.runId) === undefined ? {} : { runId: value.runId as RemoteId })
  };
}

export function pickRun(value: unknown): RunSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const runId = id(value.runId);
  const conversationId = id(value.conversationId);
  const status = oneOf(value.status, ["running", "finished", "failed", "stopped"] as const);
  if (runId === null || conversationId === null || status === null) {
    return null;
  }
  return {
    runId,
    conversationId,
    status,
    ...(optionalId(value.agentId) === undefined ? {} : { agentId: value.agentId as RemoteId }),
    ...(optionalTimestamp(value.startedAt) === undefined
      ? {}
      : { startedAt: value.startedAt as RemoteTimestamp })
  };
}

export function pickDecision(value: unknown): DecisionSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const decisionId = id(value.decisionId);
  const runId = id(value.runId);
  const conversationId = id(value.conversationId);
  const summary = text(value.summary);
  const kind = oneOf(value.kind, ["permission", "authentication"] as const);
  if (decisionId === null || runId === null || conversationId === null || summary === null || kind === null) {
    return null;
  }
  return {
    decisionId,
    kind,
    runId,
    conversationId,
    summary,
    ...(optionalText(value.tool) === undefined ? {} : { tool: value.tool as string })
  };
}

export function pickTask(value: unknown): TaskSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const taskId = id(value.taskId);
  const title = text(value.title);
  const updatedAt = timestamp(value.updatedAt);
  const status = oneOf(value.status, [
    "pending",
    "running",
    "blocked",
    "completed",
    "failed",
    "cancelled"
  ] as const);
  if (taskId === null || title === null || updatedAt === null || status === null) {
    return null;
  }
  return {
    taskId,
    title,
    status,
    updatedAt,
    ...(optionalId(value.projectId) === undefined ? {} : { projectId: value.projectId as RemoteId }),
    ...(optionalId(value.conversationId) === undefined
      ? {}
      : { conversationId: value.conversationId as RemoteId })
  };
}

/**
 * Whitelisted snapshot. `baseSeq` and `host` are required by `protocol/remote/v1`; a payload
 * without them is not a snapshot this client may apply, so it is rejected as a whole.
 */
export function pickSnapshotPayload(value: unknown): SnapshotPayload | null {
  if (!isRecord(value)) {
    return null;
  }
  const host = pickHostStatus(value.host);
  if (
    host === null ||
    typeof value.baseSeq !== "number" ||
    !Number.isSafeInteger(value.baseSeq) ||
    value.baseSeq < 0
  ) {
    return null;
  }
  return {
    baseSeq: value.baseSeq,
    host,
    ...(list(value.projects) === null ? {} : { projects: [...pickArray(value.projects, pickProject)] }),
    ...(list(value.agents) === null ? {} : { agents: [...pickArray(value.agents, pickAgent)] }),
    ...(list(value.conversations) === null
      ? {}
      : { conversations: [...pickArray(value.conversations, pickConversation)] }),
    ...(list(value.activeRuns) === null ? {} : { activeRuns: [...pickArray(value.activeRuns, pickRun)] }),
    ...(list(value.pendingDecisions) === null
      ? {}
      : { pendingDecisions: [...pickArray(value.pendingDecisions, pickDecision)] }),
    ...(list(value.activeTasks) === null ? {} : { activeTasks: [...pickArray(value.activeTasks, pickTask)] })
  };
}

export function pickConversationId(value: unknown): RemoteId | null {
  if (!isRecord(value)) {
    return null;
  }
  return id(value.conversationId);
}

function boundedChunkText(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 32_768 || exceedsChunkLimit(value)) {
    return null;
  }
  return value;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function pickStreamItem(value: unknown): RemoteStreamItem | null {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return null;
  }
  switch (value.kind) {
    case "text": {
      const role = oneOf(value.role, ["user", "assistant", "system"] as const);
      const content = boundedChunkText(value.content);
      if (role === null || content === null) return null;
      return {
        kind: "text",
        role,
        content,
        ...(flag(value.append) === null ? {} : { append: value.append === true }),
        ...(optionalId(value.messageId) === undefined ? {} : { messageId: value.messageId as RemoteId })
      };
    }
    case "thinking": {
      const content = boundedChunkText(value.content);
      if (content === null) return null;
      return {
        kind: "thinking",
        content,
        ...(flag(value.append) === null ? {} : { append: value.append === true }),
        ...(optionalId(value.messageId) === undefined ? {} : { messageId: value.messageId as RemoteId })
      };
    }
    case "tool-call": {
      if (typeof value.tool !== "string" || value.tool.length === 0 || value.tool.length > 128) return null;
      const status = oneOf(value.status, ["pending", "running", "completed", "failed"] as const);
      const toolKind = oneOf(value.toolKind, [
        "read",
        "edit",
        "delete",
        "move",
        "search",
        "execute",
        "think",
        "fetch",
        "mode",
        "other"
      ] as const);
      const inputPreview =
        typeof value.inputPreview === "string" && value.inputPreview.length <= 4096
          ? value.inputPreview
          : undefined;
      return {
        kind: "tool-call",
        tool: value.tool,
        ...(optionalId(value.id) === undefined ? {} : { id: value.id as RemoteId }),
        ...(status === null ? {} : { status }),
        ...(toolKind === null ? {} : { toolKind }),
        ...(inputPreview === undefined ? {} : { inputPreview })
      };
    }
    case "tool-result": {
      if (typeof value.tool !== "string" || value.tool.length === 0 || value.tool.length > 128) return null;
      const content = boundedChunkText(value.content);
      if (content === null) return null;
      return {
        kind: "tool-result",
        tool: value.tool,
        ...(optionalId(value.id) === undefined ? {} : { id: value.id as RemoteId }),
        content,
        ...(flag(value.isError) === null ? {} : { isError: value.isError === true })
      };
    }
    case "command": {
      if (typeof value.command !== "string" || value.command.length === 0 || value.command.length > 4096) {
        return null;
      }
      return { kind: "command", command: value.command };
    }
    case "command-output": {
      const content = boundedChunkText(value.content);
      if (content === null) return null;
      const stream = oneOf(value.stream, ["stdout", "stderr"] as const);
      return {
        kind: "command-output",
        content,
        ...(stream === null ? {} : { stream })
      };
    }
    case "file-edit": {
      if (typeof value.path !== "string" || value.path.length === 0 || value.path.length > 1024) return null;
      const action = oneOf(value.action, ["create", "update", "delete"] as const);
      if (action === null) return null;
      const patch = value.patch === undefined ? undefined : boundedChunkText(value.patch);
      if (value.patch !== undefined && patch === null) return null;
      return {
        kind: "file-edit",
        path: value.path,
        action,
        ...(patch === undefined || patch === null ? {} : { patch })
      };
    }
    case "usage": {
      const inputTokens = nonNegativeInt(value.inputTokens);
      const outputTokens = nonNegativeInt(value.outputTokens);
      const totalTokens = nonNegativeInt(value.totalTokens);
      const totalCost = nonNegativeNumber(value.totalCost);
      return {
        kind: "usage",
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(totalTokens === undefined ? {} : { totalTokens }),
        ...(totalCost === undefined ? {} : { totalCost })
      };
    }
    case "error": {
      if (typeof value.message !== "string" || value.message.length === 0 || value.message.length > 512) {
        return null;
      }
      return {
        kind: "error",
        message: value.message,
        ...(flag(value.terminal) === null ? {} : { terminal: value.terminal === true })
      };
    }
    case "done": {
      const exitCode =
        typeof value.exitCode === "number" && Number.isSafeInteger(value.exitCode)
          ? value.exitCode
          : undefined;
      return {
        kind: "done",
        ...(exitCode === undefined ? {} : { exitCode })
      };
    }
    default:
      return null;
  }
}

export function pickRunStarted(
  value: unknown
): { readonly runId: RemoteId; readonly conversationId: RemoteId; readonly agentId?: RemoteId } | null {
  if (!isRecord(value)) return null;
  const runId = id(value.runId);
  const conversationId = id(value.conversationId);
  if (runId === null || conversationId === null) return null;
  const agentId = optionalId(value.agentId);
  return {
    runId,
    conversationId,
    ...(agentId === undefined ? {} : { agentId })
  };
}

export function pickRunStream(value: unknown): {
  readonly runId: RemoteId;
  readonly conversationId?: RemoteId;
  readonly item: RemoteStreamItem;
  readonly index?: number;
} | null {
  if (!isRecord(value)) return null;
  const runId = id(value.runId);
  const item = pickStreamItem(value.item);
  if (runId === null || item === null) return null;
  const conversationId = optionalId(value.conversationId);
  const index = nonNegativeInt(value.index);
  return {
    runId,
    ...(conversationId === undefined ? {} : { conversationId }),
    item,
    ...(index === undefined ? {} : { index })
  };
}

export function pickRunTerminal(
  value: unknown
): { readonly runId: RemoteId; readonly conversationId: RemoteId } | null {
  if (!isRecord(value)) return null;
  const runId = id(value.runId);
  const conversationId = id(value.conversationId);
  if (runId === null || conversationId === null) return null;
  return { runId, conversationId };
}

export function pickRunFailed(
  value: unknown
): { readonly runId: RemoteId; readonly conversationId: RemoteId; readonly message: string } | null {
  if (!isRecord(value)) return null;
  const runId = id(value.runId);
  const conversationId = id(value.conversationId);
  if (runId === null || conversationId === null) return null;
  const error = isRecord(value.error) ? value.error : null;
  const message = error && typeof error.message === "string" && error.message.length > 0
    ? error.message.slice(0, 512)
    : "运行失败";
  return { runId, conversationId, message };
}

export function pickDecisionResolved(
  value: unknown
): { readonly decisionId: RemoteId; readonly allow: boolean } | null {
  if (!isRecord(value)) return null;
  const decisionId = id(value.decisionId);
  const allow = flag(value.allow);
  if (decisionId === null || allow === null) return null;
  return { decisionId, allow };
}

export function pickButlerInboxSummary(value: unknown): RemoteButlerInboxSummary | null {
  if (!isRecord(value)) return null;
  const pendingCount = count(value.pendingCount);
  const unreadCount = count(value.unreadCount);
  if (pendingCount === null || unreadCount === null) return null;
  const latestPendingTitle = cleanSingleLine(value.latestPendingTitle, 160);
  return {
    pendingCount,
    unreadCount,
    ...(latestPendingTitle ? { latestPendingTitle } : {})
  };
}

function pickButlerProposedAction(value: unknown): RemoteButlerInboxProposedAction | undefined {
  if (!isRecord(value)) return undefined;
  const type = oneOf(value.type, ["run_prompt", "run_scheduled_task", "open_conversation"] as const);
  if (type === null) return undefined;
  const label = cleanSingleLine(value.label, 80);
  const conversationId = optionalId(value.conversationId);
  const taskId = optionalId(value.taskId);
  return {
    type,
    ...(label ? { label } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(taskId ? { taskId } : {})
  };
}

export function pickButlerInboxItem(value: unknown): RemoteButlerInboxItem | null {
  if (!isRecord(value)) return null;
  const itemId = id(value.id);
  const kind = oneOf(value.kind, ["approval", "report", "alert"] as readonly RemoteButlerInboxKind[]);
  const status = oneOf(value.status, ["pending", "approved", "dismissed", "resolved"] as readonly RemoteButlerInboxStatus[]);
  const title = cleanSingleLine(value.title, 160);
  const sourceKind = oneOf(value.sourceKind, ["butler", "scheduled_task", "system"] as const);
  const createdAt = timestamp(value.createdAt);
  const updatedAt = timestamp(value.updatedAt);
  if (
    itemId === null ||
    kind === null ||
    status === null ||
    !title ||
    text(value.summary) === null ||
    sourceKind === null ||
    createdAt === null ||
    updatedAt === null
  ) {
    return null;
  }
  const summary = cleanSingleLine(value.summary, 400);
  const detailRaw = cleanMultiLine(value.detail, 4000);
  const detail = detailRaw.trim().length > 0 ? detailRaw : undefined;
  const proposedAction = pickButlerProposedAction(value.proposedAction);
  const sourceTaskId = optionalId(value.sourceTaskId);
  const conversationId = optionalId(value.conversationId);
  const replyConversationId = optionalId(value.replyConversationId);
  const replyMessageId = optionalId(value.replyMessageId);
  const dispatchId = optionalId(value.dispatchId);
  const readAt = optionalTimestamp(value.readAt);
  const resolvedAt = optionalTimestamp(value.resolvedAt);
  const resolutionNote = cleanSingleLine(value.resolutionNote, 320);
  return {
    id: itemId,
    kind,
    status,
    title,
    summary,
    ...(detail ? { detail } : {}),
    ...(proposedAction ? { proposedAction } : {}),
    sourceKind,
    ...(sourceTaskId ? { sourceTaskId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(replyConversationId ? { replyConversationId } : {}),
    ...(replyMessageId ? { replyMessageId } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    ...(readAt ? { readAt } : {}),
    ...(resolvedAt ? { resolvedAt } : {}),
    ...(resolutionNote ? { resolutionNote } : {}),
    createdAt,
    updatedAt
  };
}

export function pickButlerDispatchedTask(value: unknown): RemoteButlerDispatchedTask | null {
  if (!isRecord(value)) return null;
  const dispatchId = id(value.dispatchId);
  const conversationId = id(value.conversationId);
  const assistantMessageId = id(value.assistantMessageId);
  const title = cleanSingleLine(value.title, 160);
  const agentId = id(value.agentId);
  const agentName = cleanSingleLine(value.agentName, 60);
  const mode = oneOf(value.mode, ["write", "research"] as readonly RemoteButlerDispatchMode[]);
  const workspaceMode = oneOf(value.workspaceMode, ["local", "worktree"] as readonly RemoteButlerDispatchWorkspaceMode[]);
  const reportToInbox = oneOf(value.reportToInbox, ["always", "on_attention_or_failure", "never"] as readonly RemoteButlerInboxPolicy[]);
  const status = oneOf(value.status, ["running", "completed", "failed", "cancelled"] as readonly RemoteButlerDispatchStatus[]);
  const startedAt = timestamp(value.startedAt);
  if (
    dispatchId === null ||
    conversationId === null ||
    assistantMessageId === null ||
    !title ||
    agentId === null ||
    !agentName ||
    mode === null ||
    workspaceMode === null ||
    reportToInbox === null ||
    status === null ||
    startedAt === null
  ) {
    return null;
  }
  const projectId = optionalId(value.projectId);
  const projectName = cleanSingleLine(value.projectName, 80);
  const branch = cleanSingleLine(value.branch, 120);
  const worktreeStatus = oneOf(value.worktreeStatus, ["active", "applied", "cleaned"] as readonly RemoteButlerWorktreeStatus[]);
  const replyConversationId = optionalId(value.replyConversationId);
  const endedAt = optionalTimestamp(value.endedAt);
  const error = cleanSingleLine(value.error, 400);
  const inboxItemId = optionalId(value.inboxItemId);
  return {
    dispatchId,
    conversationId,
    assistantMessageId,
    title,
    agentId,
    agentName,
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    mode,
    workspaceMode,
    ...(branch ? { branch } : {}),
    ...(worktreeStatus ? { worktreeStatus } : {}),
    reportToInbox,
    ...(replyConversationId ? { replyConversationId } : {}),
    status,
    startedAt,
    ...(endedAt ? { endedAt } : {}),
    ...(error ? { error } : {}),
    ...(inboxItemId ? { inboxItemId } : {})
  };
}

function pickButlerWorktreeChangedFile(value: unknown): RemoteButlerWorktreeChangedFile | null {
  if (!isRecord(value)) return null;
  const status = cleanSingleLine(value.status, 16);
  const path = cleanSingleLine(value.path, 320);
  if (!status || !path) return null;
  return { status, path };
}

export function pickButlerWorktreeInspect(value: unknown): RemoteButlerWorktreeInspectResult | null {
  if (!isRecord(value)) return null;
  const dispatchId = id(value.dispatchId);
  const exists = flag(value.exists);
  const worktreeStatus = oneOf(value.worktreeStatus, ["active", "applied", "cleaned"] as readonly RemoteButlerWorktreeStatus[]);
  const committedCount = count(value.committedCount);
  const rawFiles = list(value.changedFiles);
  const rawDiffStat = text(value.diffStat);
  const rawDiffPreview = text(value.diffPreview);
  const truncated = flag(value.truncated);
  const mainRepoClean = flag(value.mainRepoClean);
  if (
    dispatchId === null ||
    exists === null ||
    worktreeStatus === null ||
    committedCount === null ||
    rawFiles === null ||
    rawDiffStat === null ||
    rawDiffPreview === null ||
    truncated === null ||
    mainRepoClean === null
  ) {
    return null;
  }
  return {
    dispatchId,
    exists,
    worktreeStatus,
    committedCount,
    changedFiles: [...pickArray(rawFiles, pickButlerWorktreeChangedFile)],
    diffStat: cleanMultiLine(rawDiffStat, 4000),
    diffPreview: cleanMultiLine(rawDiffPreview, 24000),
    truncated,
    mainRepoClean
  };
}

export function pickButlerMemoryItem(value: unknown): RemoteButlerMemoryItem | null {
  if (!isRecord(value)) return null;
  const itemId = id(value.id);
  const category = oneOf(value.category, ["preference", "project", "workflow", "fact"] as readonly RemoteButlerMemoryCategory[]);
  const title = cleanSingleLine(value.title, 160);
  const rawContent = text(value.content);
  const source = oneOf(value.source, ["manual", "butler_tool", "auto_digest"] as readonly RemoteButlerMemorySource[]);
  const pinned = flag(value.pinned);
  const enabled = flag(value.enabled);
  const createdAt = timestamp(value.createdAt);
  const updatedAt = timestamp(value.updatedAt);
  if (
    itemId === null ||
    category === null ||
    !title ||
    rawContent === null ||
    source === null ||
    pinned === null ||
    enabled === null ||
    createdAt === null ||
    updatedAt === null
  ) {
    return null;
  }
  const sourceConversationId = optionalId(value.sourceConversationId);
  return {
    id: itemId,
    category,
    title,
    content: cleanMultiLine(rawContent, 4000),
    source,
    ...(sourceConversationId ? { sourceConversationId } : {}),
    pinned,
    enabled,
    createdAt,
    updatedAt
  };
}

export function pickButlerProactiveSettings(value: unknown): RemoteButlerProactiveSettings | null {
  if (!isRecord(value)) return null;
  const replyMode = oneOf(value.replyMode, ["all", "attention_only", "off"] as readonly RemoteButlerProactiveReplyMode[]);
  const quietHoursEnabled = flag(value.quietHoursEnabled);
  const quietHoursStart = hhmmValue(value.quietHoursStart);
  const quietHoursEnd = hhmmValue(value.quietHoursEnd);
  if (
    replyMode === null ||
    quietHoursEnabled === null ||
    quietHoursStart === null ||
    quietHoursEnd === null
  ) {
    return null;
  }
  return {
    replyMode,
    quietHoursEnabled,
    quietHoursStart,
    quietHoursEnd
  };
}

export function pickButlerRuntime(value: unknown): RemoteButlerRuntime | undefined {
  if (!isRecord(value) || !isRemoteId(value.key) || !Array.isArray(value.options) ||
      value.options.length > 100) return undefined;
  const options: RemoteButlerRuntime["options"] = [];
  const seen = new Set<string>();
  for (const entry of value.options) {
    if (!isRecord(entry) || !isRemoteId(entry.key) || seen.has(entry.key)) return undefined;
    const label = cleanSingleLine(entry.label, 120);
    if (!label) return undefined;
    seen.add(entry.key);
    options.push({ key: entry.key, label });
  }
  return seen.has(value.key) ? { key: value.key, options } : undefined;
}

export function pickButlerOverview(value: unknown): RemoteButlerOverview | null {
  if (!isRecord(value)) return null;
  const available = flag(value.available);
  const agentId = id(value.agentId);
  const agentName = cleanSingleLine(value.agentName, 60);
  const inboxSummary = pickButlerInboxSummary(value.inboxSummary);
  const proactiveSettings = pickButlerProactiveSettings(value.proactiveSettings);
  const updatedAt = timestamp(value.updatedAt);
  if (
    available === null ||
    agentId === null ||
    !agentName ||
    inboxSummary === null ||
    list(value.inboxItems) === null ||
    list(value.dispatches) === null ||
    list(value.memories) === null ||
    proactiveSettings === null ||
    updatedAt === null
  ) {
    return null;
  }
  const defaultConversationId = optionalId(value.defaultConversationId);
  const runtime = pickButlerRuntime(value.runtime);
  return {
    available,
    ...(defaultConversationId ? { defaultConversationId } : {}),
    ...(runtime ? { runtime } : {}),
    agentId,
    agentName,
    inboxSummary,
    inboxItems: [...pickArray(value.inboxItems, pickButlerInboxItem)],
    dispatches: [...pickArray(value.dispatches, pickButlerDispatchedTask)],
    memories: [...pickArray(value.memories, pickButlerMemoryItem)],
    proactiveSettings,
    updatedAt
  };
}

export function pickButlerUpdatedEvent(value: unknown): RemoteButlerUpdatedEvent | null {
  if (!isRecord(value)) return null;
  const scope = oneOf(value.scope, ["inbox", "dispatch", "memory", "settings"] as readonly RemoteButlerUpdateScope[]);
  const inboxSummary = pickButlerInboxSummary(value.inboxSummary);
  const updatedAt = timestamp(value.updatedAt);
  if (scope === null || inboxSummary === null || updatedAt === null) {
    return null;
  }
  return { scope, inboxSummary, updatedAt };
}

export function pickScheduledSendItem(value: unknown): RemoteScheduledSendItem | null {
  if (!isRecord(value)) return null;
  const taskId = id(value.taskId);
  const conversationId = id(value.conversationId);
  const content = text(value.content);
  const triggerKind = oneOf(
    value.triggerKind,
    ["schedule", "delay", "quota_reset"] as readonly RemoteScheduledSendTriggerKind[]
  );
  const fireAt = timestamp(value.fireAt);
  const status = oneOf(
    value.status,
    ["pending", "waiting", "sending", "failed", "missed"] as readonly RemoteScheduledSendStatus[]
  );
  const createdAt = timestamp(value.createdAt);
  const updatedAt = timestamp(value.updatedAt);
  if (
    taskId === null ||
    conversationId === null ||
    content === null ||
    content.length > 32_768 ||
    triggerKind === null ||
    fireAt === null ||
    status === null ||
    createdAt === null ||
    updatedAt === null
  ) {
    return null;
  }
  const attachments = value.attachments === undefined
    ? []
    : pickArray(value.attachments, pickMessageAttachment).slice(0, MAX_MESSAGE_ATTACHMENTS);
  const error = cleanSingleLine(value.error, 512);
  return {
    taskId,
    conversationId,
    content,
    ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
    triggerKind,
    fireAt,
    status,
    ...(error ? { error } : {}),
    createdAt,
    updatedAt
  };
}

export function pickScheduledSendUpdatedEvent(value: unknown): RemoteScheduledSendUpdatedEvent | null {
  if (!isRecord(value)) return null;
  const conversationId = id(value.conversationId);
  const updatedAt = timestamp(value.updatedAt);
  if (conversationId === null || updatedAt === null) {
    return null;
  }
  if (value.item !== undefined) {
    const item = pickScheduledSendItem(value.item);
    if (item === null) return null;
    return { conversationId, item, updatedAt };
  }
  return { conversationId, updatedAt };
}
