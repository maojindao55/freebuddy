import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  MAX_FRAME_BYTES,
  REMOTE_ID_RE as ID_RE,
  type ConversationSummary,
  type RemoteButlerDispatchStatusFilter,
  type RemoteButlerDispatchedTask,
  type RemoteButlerInboxItem,
  type RemoteButlerInboxProposedAction,
  type RemoteButlerInboxStatusFilter,
  type RemoteButlerInboxSummary,
  type RemoteButlerMemoryCategory,
  type RemoteButlerMemoryItem,
  type RemoteButlerOverview,
  type RemoteButlerProactiveSettings,
  type RemoteButlerUpdateScope,
  type RemoteButlerUpdatedEvent,
  type RemoteButlerWorktreeChangedFile,
  type RemoteButlerWorktreeInspectResult,
  type RemoteErrorCode,
  type RemoteMethodParamsMap,
  type RemoteMethodResultMap
} from "@freebuddy/protocol/remote";
import { getAdapterDefinition } from "../cli/adapters.js";
import { BUTLERBUDDY_AGENT_ID } from "../cli/agentProfiles.js";
import {
  getButlerInboxItem,
  getButlerInboxSummary,
  getButlerProactiveSettings,
  listButlerInboxItems,
  listButlerMemories,
  markButlerInboxRead,
  notifyButlerInboxRefresh,
  resolveButlerInboxItem,
  setButlerProactiveSettings,
  upsertButlerMemory,
  deleteButlerMemory
} from "../cli/butlerStore.js";
import {
  applyDispatchedTaskWorktree,
  approveAndRunButlerInboxItem,
  cancelDispatchedButlerTask,
  cleanupDispatchedTaskWorktree,
  inspectDispatchedTaskWorktree,
  listDispatchedButlerTasks
} from "../cli/butlerTaskDispatcher.js";
import {
  createConversation,
  listConversations,
  requireOwnedConversation,
  type Conversation
} from "../cli/conversations.js";
import { getDb } from "../cli/db.js";
import { butlerRuntimeOptions, listCliMembers, setButlerRuntimeOverride } from "../cli/members.js";
import { getSetting, setSetting } from "../cli/settings.js";
import type {
  ButlerDispatchedTask,
  ButlerInboxItem,
  ButlerInboxProposedAction,
  ButlerInboxSummary,
  ButlerMemoryItem
} from "../shared/butlerDotTypes.js";
import { projectRemoteConversation, sanitizeRemoteText } from "./snapshotService.js";
import { truncateUtf8Bytes } from "./streamProjection.js";

const CONTROL_CHARS_ALL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const CONTROL_CHARS_INLINE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const PET_CONVERSATION_SETTING = "butlerbuddy.petConversationId";
const MAX_BUTLER_BYTES = MAX_FRAME_BYTES - 8_192;
const MAX_OVERVIEW_INBOX = 20;
const MAX_OVERVIEW_DISPATCHES = 20;
const MAX_OVERVIEW_MEMORIES = 100;
const MAX_WORKTREE_FILES = 100;
const MAX_WORKTREE_DIFF_STAT_BYTES = 4_096;
const MAX_WORKTREE_DIFF_PREVIEW_BYTES = 24_576;

export class ButlerRemoteNotFoundError extends Error {}
export class ButlerRemoteConflictError extends Error {}

export type ButlerRemoteActionError = {
  code: RemoteErrorCode;
  message: string;
  retryable: false;
};

export type ButlerRemoteActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ButlerRemoteActionError };

function clampChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return chars.slice(0, maxChars).join("");
}

function redactButlerText(raw: string): string {
  return sanitizeRemoteText(raw)
    .replace(
      /("|')(token|secret|password|api[_-]?key)\1\s*:\s*("|')[^"']*\3/gi,
      (_match, q1: string, key: string, q2: string) => `${q1}${key}${q1}:${q2}[redacted]${q2}`
    )
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, "$1 [redacted]");
}

function sanitizeSingleLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const stripped = raw.replace(CONTROL_CHARS_ALL_RE, " ");
  const sanitized = redactButlerText(stripped).replace(/\s+/g, " ").trim();
  return clampChars(sanitized, maxChars).trim();
}

function sanitizeMultiline(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const normalized = raw.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_INLINE_RE, "");
  const sanitized = redactButlerText(normalized).trim();
  return clampChars(sanitized, maxChars).trim();
}

function projectRemoteId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed && ID_RE.test(trimmed) ? trimmed : undefined;
}

function normalizeIsoTimestamp(value: unknown, fallbackMs = Date.now()): string {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(fallbackMs).toISOString();
}

function projectRelativePath(raw: unknown, maxChars = 260): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_ALL_RE, "").trim();
  if (!cleaned) return undefined;
  if (
    path.isAbsolute(cleaned) ||
    /^[A-Za-z]:[\\/]/.test(cleaned) ||
    cleaned.startsWith("\\\\")
  ) {
    return undefined;
  }
  const normalized = cleaned.split("\\").join("/").replace(/^\.\//, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return undefined;
  }
  const redacted = clampChars(redactButlerText(normalized), maxChars).trim();
  return redacted || undefined;
}

export function projectRemoteButlerInboxSummary(
  summary: ButlerInboxSummary
): RemoteButlerInboxSummary {
  const pendingCount = Math.max(0, Math.floor(Number(summary.pendingCount) || 0));
  const unreadCount = Math.max(0, Math.floor(Number(summary.unreadCount) || 0));
  const latestPendingTitle = sanitizeSingleLine(summary.latestPendingTitle, 200);
  return {
    pendingCount,
    unreadCount,
    ...(latestPendingTitle ? { latestPendingTitle } : {})
  };
}

function projectRemoteProposedAction(
  action: ButlerInboxProposedAction | undefined
): RemoteButlerInboxProposedAction | undefined {
  if (!action) return undefined;
  const label = sanitizeSingleLine(action.label, 80);
  if (action.type === "run_prompt") {
    const conversationId = projectRemoteId(action.conversationId);
    return {
      type: "run_prompt",
      ...(label ? { label } : {}),
      ...(conversationId ? { conversationId } : {})
    };
  }
  if (action.type === "run_scheduled_task") {
    const taskId = projectRemoteId(action.taskId);
    return {
      type: "run_scheduled_task",
      ...(label ? { label } : {}),
      ...(taskId ? { taskId } : {})
    };
  }
  if (action.type === "open_conversation") {
    const conversationId = projectRemoteId(action.conversationId);
    return {
      type: "open_conversation",
      ...(label ? { label } : {}),
      ...(conversationId ? { conversationId } : {})
    };
  }
  return undefined;
}

export function projectRemoteButlerInboxItem(
  item: ButlerInboxItem
): RemoteButlerInboxItem {
  const detail = sanitizeMultiline(item.detail, 4_000);
  const proposedAction = projectRemoteProposedAction(item.proposedAction);
  const sourceTaskId = projectRemoteId(item.sourceTaskId);
  const conversationId = projectRemoteId(item.conversationId);
  const replyConversationId = projectRemoteId(item.replyConversationId);
  const replyMessageId = projectRemoteId(item.replyMessageId);
  const dispatchId = projectRemoteId(item.dispatchId);
  const resolutionNote = sanitizeMultiline(item.resolutionNote, 500);
  return {
    id: item.id,
    kind: item.kind,
    status: item.status,
    title: sanitizeSingleLine(item.title, 200) || "管家消息",
    summary: sanitizeMultiline(item.summary, 800),
    ...(detail ? { detail } : {}),
    ...(proposedAction ? { proposedAction } : {}),
    sourceKind: item.sourceKind,
    ...(sourceTaskId ? { sourceTaskId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(replyConversationId ? { replyConversationId } : {}),
    ...(replyMessageId ? { replyMessageId } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    ...(item.readAt ? { readAt: normalizeIsoTimestamp(item.readAt) } : {}),
    ...(item.resolvedAt ? { resolvedAt: normalizeIsoTimestamp(item.resolvedAt) } : {}),
    ...(resolutionNote ? { resolutionNote } : {}),
    createdAt: normalizeIsoTimestamp(item.createdAt),
    updatedAt: normalizeIsoTimestamp(item.updatedAt)
  };
}

export function projectRemoteButlerDispatchedTask(
  task: ButlerDispatchedTask
): RemoteButlerDispatchedTask {
  const projectId = projectRemoteId(task.projectId);
  const projectName = sanitizeSingleLine(task.projectName, 120);
  const branch = sanitizeSingleLine(task.branch, 160);
  const replyConversationId = projectRemoteId(task.replyConversationId);
  const error = sanitizeSingleLine(task.error, 500);
  const inboxItemId = projectRemoteId(task.inboxItemId);
  return {
    dispatchId: task.dispatchId,
    conversationId: task.conversationId,
    assistantMessageId: task.assistantMessageId,
    title: sanitizeSingleLine(task.title, 200) || "后台任务",
    agentId: task.agentId,
    agentName: sanitizeSingleLine(task.agentName, 120) || "Agent",
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    mode: task.mode,
    workspaceMode: task.workspaceMode,
    ...(branch ? { branch } : {}),
    ...(task.worktreeStatus ? { worktreeStatus: task.worktreeStatus } : {}),
    reportToInbox: task.reportToInbox,
    ...(replyConversationId ? { replyConversationId } : {}),
    status: task.status,
    startedAt: normalizeIsoTimestamp(task.startedAt),
    ...(task.endedAt ? { endedAt: normalizeIsoTimestamp(task.endedAt) } : {}),
    ...(error ? { error } : {}),
    ...(inboxItemId ? { inboxItemId } : {})
  };
}

export function projectRemoteButlerMemoryItem(
  memory: ButlerMemoryItem
): RemoteButlerMemoryItem {
  const sourceConversationId = projectRemoteId(memory.sourceConversationId);
  return {
    id: memory.id,
    category: memory.category,
    title: sanitizeSingleLine(memory.title, 160) || "记忆",
    content: sanitizeMultiline(memory.content, 2_000) || "-",
    source: memory.source,
    ...(sourceConversationId ? { sourceConversationId } : {}),
    pinned: Boolean(memory.pinned),
    enabled: Boolean(memory.enabled),
    createdAt: normalizeIsoTimestamp(memory.createdAt),
    updatedAt: normalizeIsoTimestamp(memory.updatedAt)
  };
}

export function projectRemoteButlerUpdatedEvent(
  scope: RemoteButlerUpdateScope = "inbox",
  nowMs = Date.now()
): RemoteButlerUpdatedEvent & Record<string, unknown> {
  let summary: ButlerInboxSummary = { pendingCount: 0, unreadCount: 0 };
  try {
    summary = getButlerInboxSummary();
  } catch {
    // Missing table or unavailable owner during minimal harnesses falls back to zero counts.
  }
  return {
    scope,
    inboxSummary: projectRemoteButlerInboxSummary(summary),
    updatedAt: new Date(nowMs).toISOString()
  };
}

function isUsableButlerConversation(
  conv: Conversation | undefined
): conv is Conversation {
  return Boolean(
    conv &&
      !conv.archived &&
      conv.agentId === BUTLERBUDDY_AGENT_ID &&
      conv.kind !== "scheduled" &&
      conv.kind !== "workflow" &&
      conv.kind !== "delegation"
  );
}

function findReusableButlerConversation(): Conversation | undefined {
  const recent = listConversations({ archived: false, agentId: BUTLERBUDDY_AGENT_ID }).find((conv) =>
    isUsableButlerConversation(conv)
  );
  if (recent) {
    return recent;
  }
  const petId = getSetting(PET_CONVERSATION_SETTING)?.trim();
  if (petId) {
    const petConv = requireOwnedConversation(petId);
    if (isUsableButlerConversation(petConv)) {
      return petConv;
    }
  }
  return undefined;
}

function ensurePetConversationBindingIfMissing(conversationId: string): void {
  const petId = getSetting(PET_CONVERSATION_SETTING)?.trim();
  const petConv = petId ? requireOwnedConversation(petId) : undefined;
  if (!isUsableButlerConversation(petConv)) {
    setSetting(PET_CONVERSATION_SETTING, conversationId);
  }
}

export function readRemoteButlerOverview(
  nowMs = Date.now()
): RemoteMethodResultMap["butler.overview"] {
  const member = listCliMembers().find((item) => item.id === BUTLERBUDDY_AGENT_ID);
  const available = Boolean(
    member && member.enabled !== false && getAdapterDefinition(member.cli.adapter)
  );
  const agentName = sanitizeSingleLine(member?.name, 120) || "ButlerBuddy";
  const defaultConv = findReusableButlerConversation();
  const defaultConversationId = projectRemoteId(defaultConv?.id);
  const inboxSummary = projectRemoteButlerInboxSummary(getButlerInboxSummary());
  const inboxItems = listButlerInboxItems({ status: "all", limit: MAX_OVERVIEW_INBOX })
    .filter((item) => ID_RE.test(item.id))
    .map(projectRemoteButlerInboxItem);
  const dispatches = listDispatchedButlerTasks({ limit: MAX_OVERVIEW_DISPATCHES })
    .filter((task) => ID_RE.test(task.dispatchId) && ID_RE.test(task.conversationId) && ID_RE.test(task.assistantMessageId))
    .map(projectRemoteButlerDispatchedTask);
  const memories = listButlerMemories({ includeDisabled: true })
    .slice(0, MAX_OVERVIEW_MEMORIES)
    .filter((item) => ID_RE.test(item.id))
    .map(projectRemoteButlerMemoryItem);
  const proactiveSettings: RemoteButlerProactiveSettings = getButlerProactiveSettings();

  const overview: RemoteButlerOverview = {
    available,
    ...(defaultConversationId ? { defaultConversationId } : {}),
    agentId: BUTLERBUDDY_AGENT_ID,
    agentName,
    ...(member && butlerRuntimeOptions.some(({ key }) => key === member.cli.adapter)
      ? { runtime: { key: member.cli.adapter, options: butlerRuntimeOptions } }
      : {}),
    inboxSummary,
    inboxItems,
    dispatches,
    memories,
    proactiveSettings,
    updatedAt: new Date(nowMs).toISOString()
  };

  if (Buffer.byteLength(JSON.stringify(overview), "utf8") > MAX_BUTLER_BYTES) {
    for (const item of overview.inboxItems) {
      if (item.detail) delete item.detail;
      if (Buffer.byteLength(JSON.stringify(overview), "utf8") <= MAX_BUTLER_BYTES) break;
    }
  }
  while (
    overview.memories.length > 0 &&
    Buffer.byteLength(JSON.stringify(overview), "utf8") > MAX_BUTLER_BYTES
  ) {
    overview.memories.pop();
  }
  while (
    overview.dispatches.length > 0 &&
    Buffer.byteLength(JSON.stringify(overview), "utf8") > MAX_BUTLER_BYTES
  ) {
    overview.dispatches.pop();
  }
  while (
    overview.inboxItems.length > 0 &&
    Buffer.byteLength(JSON.stringify(overview), "utf8") > MAX_BUTLER_BYTES
  ) {
    overview.inboxItems.pop();
  }

  return overview;
}

export function readRemoteButlerInboxList(params: {
  status?: RemoteButlerInboxStatusFilter;
  limit?: number;
} = {}): RemoteMethodResultMap["butler.inbox.list"] {
  const limit = Math.min(50, Math.max(1, Math.floor(Number(params.limit) || 50)));
  const items = listButlerInboxItems({ status: params.status ?? "all", limit })
    .filter((item) => ID_RE.test(item.id))
    .map(projectRemoteButlerInboxItem);
  const summary = projectRemoteButlerInboxSummary(getButlerInboxSummary());
  const result = { items, summary };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_BUTLER_BYTES) {
    for (const item of result.items) {
      if (item.detail) delete item.detail;
      if (Buffer.byteLength(JSON.stringify(result), "utf8") <= MAX_BUTLER_BYTES) break;
    }
  }
  while (
    result.items.length > 0 &&
    Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_BUTLER_BYTES
  ) {
    result.items.pop();
  }
  return result;
}

export function readRemoteButlerDispatchList(params: {
  status?: RemoteButlerDispatchStatusFilter;
  limit?: number;
} = {}): RemoteMethodResultMap["butler.dispatch.list"] {
  const limit = Math.min(50, Math.max(1, Math.floor(Number(params.limit) || 50)));
  const status = params.status && params.status !== "all" ? params.status : undefined;
  const items = listDispatchedButlerTasks({ status, limit })
    .filter((task) => ID_RE.test(task.dispatchId) && ID_RE.test(task.conversationId) && ID_RE.test(task.assistantMessageId))
    .map(projectRemoteButlerDispatchedTask);
  while (
    items.length > 0 &&
    Buffer.byteLength(JSON.stringify({ items }), "utf8") > MAX_BUTLER_BYTES
  ) {
    items.pop();
  }
  return { items };
}

export async function inspectRemoteButlerWorktree(
  dispatchId: string
): Promise<RemoteButlerWorktreeInspectResult> {
  let raw;
  try {
    raw = await inspectDispatchedTaskWorktree(dispatchId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not found")) {
      throw new ButlerRemoteNotFoundError("Dispatched task was not found");
    }
    throw new ButlerRemoteConflictError(
      sanitizeSingleLine(message, 250) || "Dispatched task does not use an isolated Git worktree"
    );
  }

  const changedFiles: RemoteButlerWorktreeChangedFile[] = [];
  for (const entry of raw.changedFiles.slice(0, MAX_WORKTREE_FILES)) {
    const safePath = projectRelativePath(entry.path, 260);
    if (!safePath) continue;
    const status = clampChars(entry.status.replace(CONTROL_CHARS_ALL_RE, "").trim() || "M", 8);
    changedFiles.push({ status, path: safePath });
  }

  const sanitizedDiffStat = redactButlerText(
    raw.diffStat.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_INLINE_RE, "")
  ).trim();
  const diffStat = truncateUtf8Bytes(sanitizedDiffStat, MAX_WORKTREE_DIFF_STAT_BYTES);

  const sanitizedPreview = redactButlerText(
    raw.diffPreview.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_INLINE_RE, "")
  ).trimEnd();
  const diffPreview = truncateUtf8Bytes(sanitizedPreview, MAX_WORKTREE_DIFF_PREVIEW_BYTES);
  const clippedByRemote = Buffer.byteLength(sanitizedPreview, "utf8") > Buffer.byteLength(diffPreview, "utf8");

  return {
    dispatchId: raw.dispatchId,
    exists: Boolean(raw.exists),
    worktreeStatus: raw.worktreeStatus,
    committedCount: Math.max(0, Math.floor(Number(raw.committedCount) || 0)),
    changedFiles,
    diffStat,
    diffPreview,
    truncated: Boolean(raw.truncated || clippedByRemote),
    mainRepoClean: Boolean(raw.mainRepoClean)
  };
}

export function readRemoteButlerMemoryList(params: {
  category?: RemoteButlerMemoryCategory;
  limit?: number;
} = {}): RemoteMethodResultMap["butler.memory.list"] {
  const limit = Math.min(100, Math.max(1, Math.floor(Number(params.limit) || 100)));
  const items = listButlerMemories({ includeDisabled: true })
    .filter((item) => ID_RE.test(item.id) && (!params.category || item.category === params.category))
    .slice(0, limit)
    .map(projectRemoteButlerMemoryItem);
  while (
    items.length > 0 &&
    Buffer.byteLength(JSON.stringify({ items }), "utf8") > MAX_BUTLER_BYTES
  ) {
    items.pop();
  }
  return { items };
}

export function ensureRemoteButlerSession(
  params: RemoteMethodParamsMap["butler.session.ensure"]
): ButlerRemoteActionResult<{
  response: RemoteMethodResultMap["butler.session.ensure"];
  projectedConversation?: ConversationSummary;
}> {
  const targetBotId = params.botId?.trim() || BUTLERBUDDY_AGENT_ID;
  if (targetBotId !== BUTLERBUDDY_AGENT_ID) {
    return {
      ok: false,
      error: { code: "not_found", message: "Bot was not found", retryable: false }
    };
  }
  const member = listCliMembers().find(
    (candidate) =>
      candidate.id === BUTLERBUDDY_AGENT_ID &&
      candidate.enabled !== false &&
      getAdapterDefinition(candidate.cli.adapter)
  );
  if (!member) {
    return {
      ok: false,
      error: { code: "conflict", message: "ButlerBuddy agent is unavailable", retryable: false }
    };
  }

  if (!params.createNew) {
    const existing = findReusableButlerConversation();
    if (existing) {
      ensurePetConversationBindingIfMissing(existing.id);
      return {
        ok: true,
        value: {
          response: {
            conversationId: existing.id,
            title: sanitizeSingleLine(existing.title, 200) || "ButlerBuddy",
            created: false,
            agentId: member.id
          }
        }
      };
    }
  }

  const created = createConversation({
    id: randomUUID(),
    title: "ButlerBuddy",
    titleSource: "default",
    agentId: member.id,
    agentName: member.name,
    adapter: member.cli.adapter,
    approvalMode: member.cli.approvalMode,
    skillIds: member.cli.skillIds
  });
  ensurePetConversationBindingIfMissing(created.id);
  return {
    ok: true,
    value: {
      response: {
        conversationId: created.id,
        title: sanitizeSingleLine(created.title, 200) || "ButlerBuddy",
        created: true,
        agentId: member.id
      },
      projectedConversation: projectRemoteConversation(created)
    }
  };
}

export async function resolveRemoteButlerInbox(
  params: RemoteMethodParamsMap["butler.inbox.resolve"]
): Promise<ButlerRemoteActionResult<RemoteMethodResultMap["butler.inbox.resolve"]>> {
  if (params.action === "mark_all_read") {
    const markedCount = markButlerInboxRead();
    return {
      ok: true,
      value: {
        item: null,
        markedCount
      }
    };
  }

  const id = params.id?.trim();
  if (!id) {
    return {
      ok: false,
      error: { code: "invalid_request", message: "Inbox item id is required", retryable: false }
    };
  }

  const existing = getButlerInboxItem(id);
  if (!existing) {
    return {
      ok: false,
      error: { code: "not_found", message: "Inbox item was not found", retryable: false }
    };
  }

  if (params.action === "mark_read") {
    const markedCount = markButlerInboxRead(id);
    const updated = getButlerInboxItem(id) ?? existing;
    return {
      ok: true,
      value: {
        item: projectRemoteButlerInboxItem(updated),
        markedCount
      }
    };
  }

  if (params.action === "dismiss") {
    const updated = resolveButlerInboxItem({
      id,
      status: "dismissed",
      ...(params.note !== undefined ? { resolutionNote: params.note } : {})
    });
    if (!updated) {
      return {
        ok: false,
        error: { code: "not_found", message: "Inbox item was not found", retryable: false }
      };
    }
    return {
      ok: true,
      value: {
        item: projectRemoteButlerInboxItem(updated)
      }
    };
  }

  if (params.executeAction === false) {
    const updated = resolveButlerInboxItem({
      id,
      status: "approved",
      ...(params.note !== undefined ? { resolutionNote: params.note } : {})
    });
    if (!updated) {
      return {
        ok: false,
        error: { code: "not_found", message: "Inbox item was not found", retryable: false }
      };
    }
    return {
      ok: true,
      value: {
        item: projectRemoteButlerInboxItem(updated),
        executed: false
      }
    };
  }

  try {
    const outcome = await approveAndRunButlerInboxItem({
      id,
      ...(params.note !== undefined ? { resolutionNote: params.note } : {})
    });
    const targetConversationId = projectRemoteId(outcome.conversationId);
    const executionMessage = outcome.backgroundRunStarted
      ? "已在后台开始执行"
      : outcome.executed
        ? "已批准并触发执行"
        : "已批准";
    return {
      ok: true,
      value: {
        item: projectRemoteButlerInboxItem(outcome.item),
        executed: outcome.executed,
        executionMessage: sanitizeSingleLine(executionMessage, 300),
        ...(targetConversationId ? { targetConversationId } : {})
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not found")) {
      return {
        ok: false,
        error: { code: "not_found", message: "Inbox item was not found", retryable: false }
      };
    }
    return {
      ok: false,
      error: {
        code: "conflict",
        message: sanitizeSingleLine(message, 250) || "Inbox action could not be approved",
        retryable: false
      }
    };
  }
}

export async function cancelRemoteButlerDispatch(
  dispatchId: string
): Promise<ButlerRemoteActionResult<RemoteMethodResultMap["butler.dispatch.cancel"]>> {
  try {
    const dispatch = await cancelDispatchedButlerTask(dispatchId);
    const projected = projectRemoteButlerDispatchedTask(dispatch);
    return {
      ok: true,
      value: {
        ok: true,
        dispatch: projected,
        message: dispatch.status === "cancelled" ? "已中止后台任务。" : "任务已结束。"
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not found")) {
      return {
        ok: false,
        error: { code: "not_found", message: "Dispatched task was not found", retryable: false }
      };
    }
    return {
      ok: false,
      error: {
        code: "conflict",
        message: sanitizeSingleLine(message, 250) || "Dispatched task could not be cancelled",
        retryable: false
      }
    };
  }
}

export async function applyRemoteButlerWorktree(
  dispatchId: string,
  cleanup?: boolean
): Promise<ButlerRemoteActionResult<RemoteMethodResultMap["butler.worktree.apply"]>> {
  try {
    const res = await applyDispatchedTaskWorktree(dispatchId, {
      cleanupAfterApply: cleanup === true
    });
    const appliedFiles = res.appliedFiles
      .slice(0, MAX_WORKTREE_FILES)
      .flatMap((file) => projectRelativePath(file, 260) ?? []);
    return {
      ok: true,
      value: {
        ok: Boolean(res.ok),
        dispatchId: res.dispatchId,
        appliedFiles,
        cleanedUp: Boolean(res.cleanedUp),
        worktreeStatus: res.worktreeStatus,
        message: sanitizeSingleLine(res.message, 500)
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not found")) {
      return {
        ok: false,
        error: { code: "not_found", message: "Dispatched task was not found", retryable: false }
      };
    }
    return {
      ok: false,
      error: {
        code: "conflict",
        message: sanitizeSingleLine(message, 250) || "Worktree changes could not be applied",
        retryable: false
      }
    };
  }
}

export async function cleanupRemoteButlerWorktree(
  dispatchId: string
): Promise<ButlerRemoteActionResult<RemoteMethodResultMap["butler.worktree.cleanup"]>> {
  try {
    const res = await cleanupDispatchedTaskWorktree(dispatchId);
    return {
      ok: true,
      value: {
        ok: Boolean(res.ok),
        dispatchId: res.dispatchId,
        removed: Boolean(res.removed),
        worktreeStatus: res.worktreeStatus
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not found")) {
      return {
        ok: false,
        error: { code: "not_found", message: "Dispatched task was not found", retryable: false }
      };
    }
    return {
      ok: false,
      error: {
        code: "conflict",
        message: sanitizeSingleLine(message, 250) || "Worktree could not be cleaned up",
        retryable: false
      }
    };
  }
}

export function upsertRemoteButlerMemory(
  params: RemoteMethodParamsMap["butler.memory.upsert"]
): ButlerRemoteActionResult<RemoteMethodResultMap["butler.memory.upsert"]> {
  const title = params.title.trim();
  const content = params.content.trim();
  if (!title || !content) {
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: "Memory title and content are required",
        retryable: false
      }
    };
  }
  try {
    const item = upsertButlerMemory({
      ...(params.id ? { id: params.id } : {}),
      ...(params.category ? { category: params.category } : {}),
      title,
      content,
      source: "manual",
      ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
      ...(params.enabled !== undefined ? { enabled: params.enabled } : {})
    });
    return {
      ok: true,
      value: { item: projectRemoteButlerMemoryItem(item) }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: {
        code: message.includes("not found") ? "not_found" : "invalid_request",
        message: sanitizeSingleLine(message, 250) || "Memory could not be saved",
        retryable: false
      }
    };
  }
}

export function deleteRemoteButlerMemory(
  id: string
): ButlerRemoteActionResult<RemoteMethodResultMap["butler.memory.delete"]> {
  const deleted = deleteButlerMemory(id);
  return {
    ok: true,
    value: { id, deleted }
  };
}

export function setRemoteButlerSettings(
  params: RemoteMethodParamsMap["butler.settings.set"]
): ButlerRemoteActionResult<RemoteMethodResultMap["butler.settings.set"]> {
  try {
    const { runtimeKey, ...proactive } = params;
    const updatesProactive = Object.keys(proactive).length > 0;
    // The outer guard persists error receipts too. Roll back both settings on a rejected patch.
    const settings = getDb().transaction(() => {
      if (runtimeKey !== undefined) setButlerRuntimeOverride(runtimeKey);
      return updatesProactive ? setButlerProactiveSettings(proactive) : getButlerProactiveSettings();
    })();
    if (runtimeKey !== undefined && !updatesProactive) notifyButlerInboxRefresh("settings");
    return {
      ok: true,
      value: { settings, ...(runtimeKey !== undefined ? { runtimeKey } : {}) }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: sanitizeSingleLine(message, 250) || "Invalid Butler settings",
        retryable: false
      }
    };
  }
}
