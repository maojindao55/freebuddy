import { randomUUID } from "node:crypto";

import type {
  ButlerInboxCreateInput,
  ButlerInboxItem,
  ButlerInboxKind,
  ButlerInboxProposedAction,
  ButlerInboxStatus,
  ButlerInboxSummary,
  ButlerMemoryCategory,
  ButlerMemoryItem,
  ButlerMemorySource,
  ButlerMemoryUpsertInput,
  ButlerProactiveReplyMode,
  ButlerProactiveSettings
} from "../shared/butlerDotTypes.js";
import { getCallerUserId, isCallerAdmin } from "./callerContext.js";
import { getDb } from "./db.js";
import { getSetting, setSetting } from "./settings.js";

const LEARNED_SKILLS_SETTING_KEY = "butlerbuddy.learnedSkillIds";
const PROACTIVE_SETTINGS_KEY = "butlerbuddy.proactiveSettings.v1";
const HHMM_24H_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_BUTLER_PROACTIVE_SETTINGS: ButlerProactiveSettings = {
  replyMode: "all",
  quietHoursEnabled: false,
  quietHoursStart: "23:00",
  quietHoursEnd: "08:00"
};
const MAX_MEMORY_TITLE_CHARS = 160;
const MAX_MEMORY_CONTENT_CHARS = 2_000;
const MAX_PROMPT_MEMORIES = 30;
const MAX_PROMPT_MEMORY_CHARS = 6_000;
const MAX_INBOX_TITLE_CHARS = 200;
const MAX_INBOX_SUMMARY_CHARS = 800;
const MAX_INBOX_DETAIL_CHARS = 8_000;
const MAX_INBOX_NOTE_CHARS = 1_000;

const VALID_MEMORY_CATEGORIES = new Set<ButlerMemoryCategory>([
  "preference",
  "project",
  "workflow",
  "fact"
]);

const VALID_MEMORY_SOURCES = new Set<ButlerMemorySource>([
  "manual",
  "butler_tool",
  "auto_digest"
]);

const VALID_INBOX_KINDS = new Set<ButlerInboxKind>([
  "approval",
  "report",
  "alert"
]);

const VALID_INBOX_STATUSES = new Set<ButlerInboxStatus>([
  "pending",
  "approved",
  "dismissed",
  "resolved"
]);

const VALID_INBOX_SOURCES = new Set<"butler" | "scheduled_task" | "system">([
  "butler",
  "scheduled_task",
  "system"
]);

interface ButlerMemoryRow {
  id: string;
  category: string;
  title: string;
  content: string;
  source: string;
  source_conversation_id: string | null;
  pinned: number;
  enabled: number;
  owner_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ButlerInboxRow {
  id: string;
  kind: string;
  status: string;
  title: string;
  summary: string;
  detail: string | null;
  proposed_action_json: string | null;
  source_kind: string;
  source_task_id: string | null;
  conversation_id: string | null;
  reply_conversation_id: string | null;
  reply_message_id: string | null;
  dispatch_id: string | null;
  read_at: string | null;
  resolved_at: string | null;
  resolution_note: string | null;
  owner_id: string | null;
  created_at: string;
  updated_at: string;
}

export type ButlerInboxChangedEvent = {
  reason: "created" | "updated" | "deleted";
  scope?: "inbox" | "dispatch" | "settings";
  item?: ButlerInboxItem;
  suppressProactiveReply?: boolean;
};

let memoriesChangedNotifier: (() => void) | null = null;
let inboxChangedNotifier: ((event: ButlerInboxChangedEvent) => void) | null =
  null;

export function bindButlerMemoriesChangedNotifier(
  listener: (() => void) | null
): void {
  memoriesChangedNotifier = listener;
}

export function bindButlerInboxChangedNotifier(
  listener: ((event: ButlerInboxChangedEvent) => void) | null
): void {
  inboxChangedNotifier = listener;
}

function notifyMemoriesChanged(): void {
  memoriesChangedNotifier?.();
}

function notifyInboxChanged(event: ButlerInboxChangedEvent): void {
  inboxChangedNotifier?.(event);
}

function ownerVisibilitySql(alias = ""): {
  clause: string;
  params: unknown[];
} {
  const caller = getCallerUserId();
  if (caller === null || isCallerAdmin()) {
    return { clause: "1 = 1", params: [] };
  }
  const column = alias ? `${alias}.owner_id` : "owner_id";
  return { clause: `${column} = ?`, params: [caller] };
}

function callerCanAccessOwner(ownerId: string | null): boolean {
  const caller = getCallerUserId();
  if (caller === null || isCallerAdmin()) return true;
  return ownerId === caller;
}

function normalizeMemoryCategory(value: unknown): ButlerMemoryCategory {
  return typeof value === "string" &&
    VALID_MEMORY_CATEGORIES.has(value as ButlerMemoryCategory)
    ? (value as ButlerMemoryCategory)
    : "fact";
}

function normalizeMemorySource(value: unknown): ButlerMemorySource {
  return typeof value === "string" &&
    VALID_MEMORY_SOURCES.has(value as ButlerMemorySource)
    ? (value as ButlerMemorySource)
    : "manual";
}

function normalizeInboxKind(value: unknown): ButlerInboxKind {
  if (
    typeof value === "string" &&
    VALID_INBOX_KINDS.has(value as ButlerInboxKind)
  ) {
    return value as ButlerInboxKind;
  }
  throw new Error("Invalid Butler inbox item kind");
}

function normalizeInboxSourceKind(
  value: unknown
): "butler" | "scheduled_task" | "system" {
  return typeof value === "string" &&
    VALID_INBOX_SOURCES.has(value as "butler" | "scheduled_task" | "system")
    ? (value as "butler" | "scheduled_task" | "system")
    : "butler";
}

function clampText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function normalizeProposedAction(
  value: unknown
): ButlerInboxProposedAction | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const label = clampText(raw.label, 80) || undefined;
  if (raw.type === "run_prompt") {
    const prompt = clampText(raw.prompt, 4_000);
    if (!prompt) return undefined;
    return {
      type: "run_prompt",
      ...(label ? { label } : {}),
      prompt,
      ...(clampText(raw.conversationId, 160)
        ? { conversationId: clampText(raw.conversationId, 160) }
        : {}),
      ...(clampText(raw.agentId, 120)
        ? { agentId: clampText(raw.agentId, 120) }
        : {}),
      ...(clampText(raw.cwd, 500) ? { cwd: clampText(raw.cwd, 500) } : {})
    };
  }
  if (raw.type === "run_scheduled_task") {
    const taskId = clampText(raw.taskId, 160);
    if (!taskId) return undefined;
    return {
      type: "run_scheduled_task",
      ...(label ? { label } : {}),
      taskId
    };
  }
  if (raw.type === "open_conversation") {
    const conversationId = clampText(raw.conversationId, 160);
    if (!conversationId) return undefined;
    return {
      type: "open_conversation",
      ...(label ? { label } : {}),
      conversationId
    };
  }
  return undefined;
}

function parseProposedAction(
  raw: string | null
): ButlerInboxProposedAction | undefined {
  if (!raw) return undefined;
  try {
    return normalizeProposedAction(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function rowToMemory(row: ButlerMemoryRow): ButlerMemoryItem {
  return {
    id: row.id,
    category: normalizeMemoryCategory(row.category),
    title: row.title,
    content: row.content,
    source: normalizeMemorySource(row.source),
    sourceConversationId: row.source_conversation_id ?? undefined,
    pinned: row.pinned === 1,
    enabled: row.enabled !== 0,
    ownerId: row.owner_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function rowToInboxItem(row: ButlerInboxRow): ButlerInboxItem {
  const status = VALID_INBOX_STATUSES.has(row.status as ButlerInboxStatus)
    ? (row.status as ButlerInboxStatus)
    : "pending";
  const kind = VALID_INBOX_KINDS.has(row.kind as ButlerInboxKind)
    ? (row.kind as ButlerInboxKind)
    : "report";
  return {
    id: row.id,
    kind,
    status,
    title: row.title,
    summary: row.summary,
    detail: row.detail ?? undefined,
    proposedAction: parseProposedAction(row.proposed_action_json),
    sourceKind: normalizeInboxSourceKind(row.source_kind),
    sourceTaskId: row.source_task_id ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    replyConversationId: row.reply_conversation_id ?? undefined,
    replyMessageId: row.reply_message_id ?? undefined,
    dispatchId: row.dispatch_id ?? undefined,
    readAt: row.read_at ?? undefined,
    resolvedAt: row.resolved_at ?? undefined,
    resolutionNote: row.resolution_note ?? undefined,
    ownerId: row.owner_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// ---- Butler Persistent Memory ----

export function listButlerMemories(options?: {
  includeDisabled?: boolean;
}): ButlerMemoryItem[] {
  const { clause, params } = ownerVisibilitySql();
  const enabledClause = options?.includeDisabled ? "1 = 1" : "enabled = 1";
  const rows = getDb()
    .prepare(
      `SELECT * FROM butler_memories
       WHERE ${clause} AND ${enabledClause}
       ORDER BY pinned DESC, updated_at DESC, created_at DESC`
    )
    .all(...params) as ButlerMemoryRow[];
  return rows.map(rowToMemory);
}

export function getButlerMemory(id: string): ButlerMemoryItem | undefined {
  const trimmed = id.trim();
  if (!trimmed) return undefined;
  const row = getDb()
    .prepare("SELECT * FROM butler_memories WHERE id = ?")
    .get(trimmed) as ButlerMemoryRow | undefined;
  if (!row || !callerCanAccessOwner(row.owner_id)) return undefined;
  return rowToMemory(row);
}

export function upsertButlerMemory(
  input: ButlerMemoryUpsertInput
): ButlerMemoryItem {
  const title = clampText(input.title, MAX_MEMORY_TITLE_CHARS);
  const content = clampText(input.content, MAX_MEMORY_CONTENT_CHARS);
  if (!title) throw new Error("Butler memory title is required");
  if (!content) throw new Error("Butler memory content is required");

  const category = normalizeMemoryCategory(input.category);
  const source = normalizeMemorySource(input.source);
  const sourceConversationId =
    clampText(input.sourceConversationId, 160) || null;
  const now = new Date().toISOString();
  const caller = getCallerUserId();
  const db = getDb();

  let existing: ButlerMemoryRow | undefined;
  const explicitId = clampText(input.id, 160);
  if (explicitId) {
    const byId = db
      .prepare("SELECT * FROM butler_memories WHERE id = ?")
      .get(explicitId) as ButlerMemoryRow | undefined;
    if (byId) {
      if (!callerCanAccessOwner(byId.owner_id)) {
        throw new Error("Butler memory not found");
      }
      existing = byId;
    }
  } else {
    existing = caller
      ? (db
          .prepare(
            `SELECT * FROM butler_memories
             WHERE category = ? AND LOWER(title) = LOWER(?)
               AND (${isCallerAdmin() ? "(owner_id = ? OR owner_id IS NULL)" : "owner_id = ?"})
             ORDER BY updated_at DESC LIMIT 1`
          )
          .get(category, title, caller) as ButlerMemoryRow | undefined)
      : (db
          .prepare(
            `SELECT * FROM butler_memories
             WHERE category = ? AND LOWER(title) = LOWER(?)
             ORDER BY updated_at DESC LIMIT 1`
          )
          .get(category, title) as ButlerMemoryRow | undefined);
  }

  let savedId: string;
  if (existing) {
    savedId = existing.id;
    const pinned =
      typeof input.pinned === "boolean" ? (input.pinned ? 1 : 0) : existing.pinned;
    const enabled =
      typeof input.enabled === "boolean"
        ? input.enabled
          ? 1
          : 0
        : existing.enabled;
    db.prepare(
      `UPDATE butler_memories
       SET category = ?, title = ?, content = ?, source = ?,
           source_conversation_id = COALESCE(?, source_conversation_id),
           pinned = ?, enabled = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      category,
      title,
      content,
      source,
      sourceConversationId,
      pinned,
      enabled,
      now,
      existing.id
    );
  } else {
    savedId = explicitId || randomUUID();
    const pinned = input.pinned ? 1 : 0;
    const enabled = input.enabled === false ? 0 : 1;
    db.prepare(
      `INSERT INTO butler_memories (
         id, category, title, content, source, source_conversation_id,
         pinned, enabled, owner_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      savedId,
      category,
      title,
      content,
      source,
      sourceConversationId,
      pinned,
      enabled,
      caller ?? null,
      now,
      now
    );
  }

  const row = db
    .prepare("SELECT * FROM butler_memories WHERE id = ?")
    .get(savedId) as ButlerMemoryRow;
  notifyMemoriesChanged();
  return rowToMemory(row);
}

export function deleteButlerMemory(id: string): boolean {
  const existing = getButlerMemory(id);
  if (!existing) return false;
  const result = getDb()
    .prepare("DELETE FROM butler_memories WHERE id = ?")
    .run(existing.id);
  if (result.changes > 0) {
    notifyMemoriesChanged();
    return true;
  }
  return false;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export function formatButlerMemoryPromptPrefix(): string {
  const memories = listButlerMemories({ includeDisabled: false }).slice(
    0,
    MAX_PROMPT_MEMORIES
  );
  if (memories.length === 0) return "";

  const header =
    "<butler-memory>\n" +
    "Persistent user preferences, project facts, and standing rules remembered across ButlerBuddy sessions:\n";
  const footer = "</butler-memory>\n\n";
  const lines: string[] = [];
  let charBudget = header.length + footer.length;

  for (const memory of memories) {
    const prefix = memory.pinned ? "* " : "";
    const line = `- ${prefix}[${memory.category}] ${oneLine(memory.title)}: ${oneLine(memory.content)}`;
    if (lines.length > 0 && charBudget + line.length + 1 > MAX_PROMPT_MEMORY_CHARS) {
      break;
    }
    lines.push(line);
    charBudget += line.length + 1;
  }

  if (lines.length === 0) return "";
  return `${header}${lines.join("\n")}\n${footer}`;
}

// ---- Butler Learned Skills Registry ----

function normalizeSkillIdList(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of ids) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function listButlerLearnedSkillIds(): string[] {
  const raw = getSetting(LEARNED_SKILLS_SETTING_KEY);
  if (!raw) return [];
  try {
    return normalizeSkillIdList(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function addButlerLearnedSkillId(skillId: string): string[] {
  const trimmed = skillId.trim();
  if (!trimmed) return listButlerLearnedSkillIds();
  const next = normalizeSkillIdList([...listButlerLearnedSkillIds(), trimmed]);
  setSetting(LEARNED_SKILLS_SETTING_KEY, JSON.stringify(next));
  return next;
}

export function removeButlerLearnedSkillId(skillId: string): string[] {
  const trimmed = skillId.trim();
  const next = listButlerLearnedSkillIds().filter((id) => id !== trimmed);
  setSetting(LEARNED_SKILLS_SETTING_KEY, JSON.stringify(next));
  return next;
}

// ---- Butler Proactive Inbox ----

export function listButlerInboxItems(options?: {
  status?: ButlerInboxStatus | "all";
  limit?: number;
}): ButlerInboxItem[] {
  const { clause, params } = ownerVisibilitySql();
  const statusFilter = options?.status;
  const hasStatusFilter =
    statusFilter &&
    statusFilter !== "all" &&
    VALID_INBOX_STATUSES.has(statusFilter);
  const statusClause = hasStatusFilter ? "status = ?" : "1 = 1";
  const limit =
    typeof options?.limit === "number" && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(200, Math.trunc(options.limit)))
      : 100;

  const rows = getDb()
    .prepare(
      `SELECT * FROM butler_inbox_items
       WHERE ${clause} AND ${statusClause}
       ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
       LIMIT ?`
    )
    .all(
      ...params,
      ...(hasStatusFilter ? [statusFilter] : []),
      limit
    ) as ButlerInboxRow[];
  return rows.map(rowToInboxItem);
}

export function getButlerInboxItem(id: string): ButlerInboxItem | undefined {
  const trimmed = id.trim();
  if (!trimmed) return undefined;
  const row = getDb()
    .prepare("SELECT * FROM butler_inbox_items WHERE id = ?")
    .get(trimmed) as ButlerInboxRow | undefined;
  if (!row || !callerCanAccessOwner(row.owner_id)) return undefined;
  return rowToInboxItem(row);
}

export function getButlerInboxSummary(): ButlerInboxSummary {
  const { clause, params } = ownerVisibilitySql();
  const db = getDb();
  const counts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN status = 'pending' AND read_at IS NULL THEN 1 ELSE 0 END) AS unread_count
       FROM butler_inbox_items
       WHERE ${clause}`
    )
    .get(...params) as
    | { pending_count: number | null; unread_count: number | null }
    | undefined;
  const latest = db
    .prepare(
      `SELECT title FROM butler_inbox_items
       WHERE ${clause} AND status = 'pending'
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(...params) as { title: string } | undefined;

  return {
    pendingCount: Number(counts?.pending_count ?? 0),
    unreadCount: Number(counts?.unread_count ?? 0),
    ...(latest?.title ? { latestPendingTitle: latest.title } : {})
  };
}

export function createButlerInboxItem(
  input: ButlerInboxCreateInput
): ButlerInboxItem {
  const kind = normalizeInboxKind(input.kind);
  const title = clampText(input.title, MAX_INBOX_TITLE_CHARS);
  const summary = clampText(input.summary, MAX_INBOX_SUMMARY_CHARS);
  if (!title) throw new Error("Butler inbox item title is required");
  if (!summary) throw new Error("Butler inbox item summary is required");

  const detail = clampText(input.detail, MAX_INBOX_DETAIL_CHARS) || null;
  const proposedAction = normalizeProposedAction(input.proposedAction);
  const sourceKind = normalizeInboxSourceKind(input.sourceKind);
  const sourceTaskId = clampText(input.sourceTaskId, 160) || null;
  const conversationId = clampText(input.conversationId, 160) || null;
  const replyConversationId = clampText(input.replyConversationId, 160) || null;
  const dispatchId = clampText(input.dispatchId, 160) || null;
  const caller = getCallerUserId();
  const now = new Date().toISOString();
  const id = randomUUID();

  getDb()
    .prepare(
      `INSERT INTO butler_inbox_items (
         id, kind, status, title, summary, detail, proposed_action_json,
         source_kind, source_task_id, conversation_id, reply_conversation_id,
         dispatch_id, owner_id, created_at, updated_at
       ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      kind,
      title,
      summary,
      detail,
      proposedAction ? JSON.stringify(proposedAction) : null,
      sourceKind,
      sourceTaskId,
      conversationId,
      replyConversationId,
      dispatchId,
      caller ?? null,
      now,
      now
    );

  const row = getDb()
    .prepare("SELECT * FROM butler_inbox_items WHERE id = ?")
    .get(id) as ButlerInboxRow;
  const item = rowToInboxItem(row);
  notifyInboxChanged({
    reason: "created",
    item,
    ...(input.suppressProactiveReply ? { suppressProactiveReply: true } : {})
  });
  return item;
}

export function markButlerInboxRead(id?: string): number {
  const { clause, params } = ownerVisibilitySql();
  const now = new Date().toISOString();
  const trimmedId = id?.trim();
  const idClause = trimmedId ? "id = ?" : "1 = 1";
  const result = getDb()
    .prepare(
      `UPDATE butler_inbox_items
       SET read_at = COALESCE(read_at, ?), updated_at = ?
       WHERE ${clause} AND ${idClause} AND read_at IS NULL`
    )
    .run(now, now, ...params, ...(trimmedId ? [trimmedId] : []));
  if (result.changes > 0) {
    notifyInboxChanged({ reason: "updated" });
  }
  return result.changes;
}

export function resolveButlerInboxItem(input: {
  id: string;
  status: "approved" | "dismissed" | "resolved";
  resolutionNote?: string;
}): ButlerInboxItem | undefined {
  if (
    input.status !== "approved" &&
    input.status !== "dismissed" &&
    input.status !== "resolved"
  ) {
    throw new Error("Invalid Butler inbox resolution status");
  }
  const existing = getButlerInboxItem(input.id);
  if (!existing) return undefined;

  const now = new Date().toISOString();
  const note = clampText(input.resolutionNote, MAX_INBOX_NOTE_CHARS) || null;
  getDb()
    .prepare(
      `UPDATE butler_inbox_items
       SET status = ?,
           resolved_at = ?,
           read_at = COALESCE(read_at, ?),
           resolution_note = COALESCE(?, resolution_note),
           updated_at = ?
       WHERE id = ?`
    )
    .run(input.status, now, now, note, now, existing.id);

  const updated = getButlerInboxItem(existing.id);
  if (updated) {
    notifyInboxChanged({ reason: "updated", item: updated });
  }
  return updated;
}

export function deleteButlerInboxItem(id: string): boolean {
  const existing = getButlerInboxItem(id);
  if (!existing) return false;
  const result = getDb()
    .prepare("DELETE FROM butler_inbox_items WHERE id = ?")
    .run(existing.id);
  if (result.changes > 0) {
    notifyInboxChanged({ reason: "deleted" });
    return true;
  }
  return false;
}

export function attachButlerInboxReplyMessage(
  id: string,
  replyMessageId: string
): ButlerInboxItem | undefined {
  const existing = getButlerInboxItem(id);
  if (!existing) return undefined;
  const trimmedMsgId = clampText(replyMessageId, 160);
  if (!trimmedMsgId) return existing;
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE butler_inbox_items
       SET reply_message_id = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(trimmedMsgId, now, existing.id);
  const updated = getButlerInboxItem(existing.id);
  if (updated) {
    notifyInboxChanged({ reason: "updated", item: updated });
  }
  return updated;
}

export function notifyButlerInboxRefresh(
  scope: "inbox" | "dispatch" | "settings" = "inbox"
): void {
  notifyInboxChanged({ reason: "updated", scope });
}

export function getButlerProactiveSettings(): ButlerProactiveSettings {
  const raw = getSetting(PROACTIVE_SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_BUTLER_PROACTIVE_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<ButlerProactiveSettings>;
    const replyMode: ButlerProactiveReplyMode =
      parsed.replyMode === "all" ||
      parsed.replyMode === "attention_only" ||
      parsed.replyMode === "off"
        ? parsed.replyMode
        : DEFAULT_BUTLER_PROACTIVE_SETTINGS.replyMode;
    const quietHoursEnabled =
      typeof parsed.quietHoursEnabled === "boolean"
        ? parsed.quietHoursEnabled
        : DEFAULT_BUTLER_PROACTIVE_SETTINGS.quietHoursEnabled;
    const quietHoursStart =
      typeof parsed.quietHoursStart === "string" &&
      HHMM_24H_RE.test(parsed.quietHoursStart.trim())
        ? parsed.quietHoursStart.trim()
        : DEFAULT_BUTLER_PROACTIVE_SETTINGS.quietHoursStart;
    const quietHoursEnd =
      typeof parsed.quietHoursEnd === "string" &&
      HHMM_24H_RE.test(parsed.quietHoursEnd.trim())
        ? parsed.quietHoursEnd.trim()
        : DEFAULT_BUTLER_PROACTIVE_SETTINGS.quietHoursEnd;
    return {
      replyMode,
      quietHoursEnabled,
      quietHoursStart,
      quietHoursEnd
    };
  } catch {
    return { ...DEFAULT_BUTLER_PROACTIVE_SETTINGS };
  }
}

export function setButlerProactiveSettings(
  patch: Partial<ButlerProactiveSettings>
): ButlerProactiveSettings {
  const current = getButlerProactiveSettings();
  let replyMode = current.replyMode;
  if (patch.replyMode !== undefined) {
    if (
      patch.replyMode !== "all" &&
      patch.replyMode !== "attention_only" &&
      patch.replyMode !== "off"
    ) {
      throw new Error(
        "Invalid replyMode. Use 'all', 'attention_only', or 'off'."
      );
    }
    replyMode = patch.replyMode;
  }

  let quietHoursEnabled = current.quietHoursEnabled;
  if (patch.quietHoursEnabled !== undefined) {
    if (typeof patch.quietHoursEnabled !== "boolean") {
      throw new Error("quietHoursEnabled must be a boolean.");
    }
    quietHoursEnabled = patch.quietHoursEnabled;
  }

  let quietHoursStart = current.quietHoursStart;
  if (patch.quietHoursStart !== undefined) {
    const trimmed = String(patch.quietHoursStart).trim();
    if (!HHMM_24H_RE.test(trimmed)) {
      throw new Error("Quiet hours start must use 24h HH:MM format.");
    }
    quietHoursStart = trimmed;
  }

  let quietHoursEnd = current.quietHoursEnd;
  if (patch.quietHoursEnd !== undefined) {
    const trimmed = String(patch.quietHoursEnd).trim();
    if (!HHMM_24H_RE.test(trimmed)) {
      throw new Error("Quiet hours end must use 24h HH:MM format.");
    }
    quietHoursEnd = trimmed;
  }

  const next: ButlerProactiveSettings = {
    replyMode,
    quietHoursEnabled,
    quietHoursStart,
    quietHoursEnd
  };
  setSetting(PROACTIVE_SETTINGS_KEY, JSON.stringify(next));
  notifyButlerInboxRefresh("settings");
  return next;
}

export function isWithinQuietHours(
  settings: ButlerProactiveSettings,
  now: Date = new Date()
): boolean {
  if (!settings.quietHoursEnabled) return false;
  const parseMinutes = (hhmm: string): number | null => {
    const match = HHMM_24H_RE.exec(hhmm.trim());
    if (!match) return null;
    return Number(match[1]) * 60 + Number(match[2]);
  };
  const start = parseMinutes(settings.quietHoursStart);
  const end = parseMinutes(settings.quietHoursEnd);
  if (start === null || end === null || start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
}

export function shouldTriggerProactiveReply(
  item: ButlerInboxItem,
  settings: ButlerProactiveSettings,
  now: Date = new Date()
): boolean {
  if (settings.replyMode === "off") return false;
  if (settings.replyMode === "attention_only" && item.kind === "report") {
    return false;
  }
  if (isWithinQuietHours(settings, now)) return false;
  return true;
}

export function backfillButlerDataOwners(ownerId: string): void {
  const trimmed = ownerId.trim();
  if (!trimmed) return;
  const db = getDb();
  db.prepare(
    "UPDATE butler_memories SET owner_id = ? WHERE owner_id IS NULL"
  ).run(trimmed);
  db.prepare(
    "UPDATE butler_inbox_items SET owner_id = ? WHERE owner_id IS NULL"
  ).run(trimmed);
  db.prepare(
    "UPDATE butler_dispatched_tasks SET owner_id = ? WHERE owner_id IS NULL"
  ).run(trimmed);
}
