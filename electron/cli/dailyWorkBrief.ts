import { randomUUID } from "node:crypto";

import { getCallerUserId, isCallerAdmin } from "./callerContext.js";
import {
  clipLine,
  extractConversationTurns,
  firstMeaningfulLine,
  getConversationDigest,
  getConversationDigestConfig,
  stripMarkdownForPreview,
  type ExtractedTurn
} from "./conversationDigest.js";
import { requireOwnedConversation } from "./conversations.js";
import {
  callProviderJson,
  resolveDigestProvider,
  resolveDigestProviders,
  type ResolvedDigestProvider
} from "./conversationDigestLlm.js";
import { getDb } from "./db.js";
import { getLanguage, getSetting, setSetting } from "./settings.js";
import {
  instantForLocalDateTime,
  isValidLocalDate,
  isValidLocalTime,
  localDateKeyFromMs,
  localDayBoundsMs,
  shiftLocalDate,
  systemTimeZone
} from "./scheduledTaskUtils.js";
import type {
  ConversationShareSummary,
  ConversationShareTopic,
  ConversationShareTopicStatus,
  DailyWorkBrief,
  DailyWorkBriefChangedEvent,
  DailyWorkBriefConfig,
  DailyWorkBriefConfigState,
  DailyWorkBriefItem,
  DailyWorkBriefItemKind,
  DailyWorkBriefMetrics,
  DailyWorkBriefSource,
  DailyWorkBriefStatus,
  DailyWorkBriefWarning
} from "../shared/dailyWorkBriefTypes.js";

const CONFIG_SETTING_KEY = "butlerbuddy.dailyWorkBrief.config";
const DEFAULT_TIME_LOCAL = "09:00";
const MAX_CONVERSATIONS = 20;
const MAX_TURNS_PER_CONV = 6;
const MAX_TOPICS_PER_CONV = 6;
const MAX_ITEMS_PER_CONV = 4;
const MAX_ITEMS = 12;
const MAX_FILES_PER_ITEM = 4;
const MAX_AGENTS = 6;
const SCHEDULER_TICK_MS = 30_000;
const ERROR_RETRY_MS = 30 * 60_000;

interface BriefRow {
  id: string;
  owner_id: string;
  local_date: string;
  status: string;
  source: string;
  headline: string;
  summary: string;
  items_json: string;
  conversation_count: number;
  metrics_json: string | null;
  warning: string | null;
  warning_detail: string | null;
  error: string | null;
  notified_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DayTopic {
  id: string;
  title: string;
  summary: string;
  kind: DailyWorkBriefItemKind;
  startMessageId: string;
  files: string[];
}

interface DayTurn {
  startMessageId: string;
  kind: DailyWorkBriefItemKind;
  request: string;
  result: string;
  files: string[];
}

interface ActivityConversation {
  id: string;
  title: string;
  agentName: string;
  topics: DayTopic[];
  turns: DayTurn[];
}

interface DayActivity {
  conversations: ActivityConversation[];
  metrics: DailyWorkBriefMetrics;
}

interface SynthesizedBrief {
  status: DailyWorkBriefStatus;
  source: DailyWorkBriefSource;
  headline: string;
  summary: string;
  items: DailyWorkBriefItem[];
  metrics: DailyWorkBriefMetrics;
  warning?: DailyWorkBriefWarning;
  warningDetail?: string;
}

type GenerateTrigger = "manual" | "schedule";
type ChangedNotifier = (event: DailyWorkBriefChangedEvent) => void;
type NotifyFn = (payload: {
  title: string;
  body: string;
  localDate: string;
}) => void;

const EMPTY_METRICS: DailyWorkBriefMetrics = {
  requestCount: 0,
  conversationCount: 0,
  fileCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  agents: []
};

let changedNotifier: ChangedNotifier | null = null;
let desktopNotify: NotifyFn | null = null;
let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let fetchImplForTest: typeof fetch | null = null;
let nowMsForTest: (() => number) | null = null;
const inFlight = new Map<string, Promise<DailyWorkBrief>>();

export function bindDailyWorkBriefNotifier(fn: ChangedNotifier | null): void {
  changedNotifier = fn;
}

export function bindDailyWorkBriefDesktopNotify(fn: NotifyFn | null): void {
  desktopNotify = fn;
}

export function setDailyWorkBriefFetchForTest(fn: typeof fetch | null): void {
  fetchImplForTest = fn;
}

export function setDailyWorkBriefNowForTest(fn: (() => number) | null): void {
  nowMsForTest = fn;
}

function nowMs(): number {
  return nowMsForTest?.() ?? Date.now();
}

function isChinese(): boolean {
  return getLanguage() === "zh-CN";
}

function emitChanged(brief: DailyWorkBrief): void {
  changedNotifier?.({
    localDate: brief.localDate,
    status: brief.status,
    source: brief.source,
    updatedAt: brief.updatedAt
  });
}

function clip(value: string, maxChars: number): string {
  return clipLine(value, maxChars);
}

function clipTail(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `…${chars.slice(chars.length - maxChars + 1).join("")}`;
}

function basenameOnly(pathLike: string): string {
  const cleaned = pathLike.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (!cleaned) return "";
  const segments = cleaned.split(/[\\/]+/).filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  if (!base || base === "." || base === "..") return "";
  return clip(base, 80);
}

function basenames(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const file of files) {
    if (typeof file !== "string") continue;
    const base = basenameOnly(file);
    if (!base || seen.has(base)) continue;
    seen.add(base);
    result.push(base);
    if (result.length >= MAX_FILES_PER_ITEM) break;
  }
  return result;
}

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function optionalString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clipped = clip(value, maxChars);
  return clipped || undefined;
}

function normalizeStatus(value: unknown): DailyWorkBriefStatus {
  return value === "idle" ||
    value === "running" ||
    value === "ready" ||
    value === "empty" ||
    value === "error"
    ? value
    : "idle";
}

function normalizeItemKind(value: unknown): DailyWorkBriefItemKind {
  return value === "done" || value === "blocked" ? value : "progress";
}

function normalizeWarning(value: unknown): DailyWorkBriefWarning | undefined {
  return value === "no_provider" || value === "llm_failed" ? value : undefined;
}

function topicKind(status: string): DailyWorkBriefItemKind {
  if (status === "done") return "done";
  if (status === "blocked" || status === "abandoned") return "blocked";
  return "progress";
}

function parseItem(entry: unknown): DailyWorkBriefItem | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  const title = optionalString(rec.title, 60);
  if (!title) return null;
  const next = optionalString(rec.next, 120);
  const conversationId = optionalString(rec.conversationId, 128);
  const conversationTitle = optionalString(rec.conversationTitle, 80);
  const agentName = optionalString(rec.agentName, 60);
  const topicId = optionalString(rec.topicId, 128);
  const startMessageId = optionalString(rec.startMessageId, 128);
  return {
    id: optionalString(rec.id, 128) ?? randomUUID(),
    kind: normalizeItemKind(rec.kind),
    title,
    detail: optionalString(rec.detail, 200) ?? "",
    ...(next ? { next } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(conversationTitle ? { conversationTitle } : {}),
    ...(agentName ? { agentName } : {}),
    ...(topicId ? { topicId } : {}),
    ...(startMessageId ? { startMessageId } : {}),
    files: basenames(rec.files)
  };
}

function parseMetrics(raw: string | null, conversationCount: number): DailyWorkBriefMetrics {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...EMPTY_METRICS, conversationCount };
  }
  const rec = parsed as Record<string, unknown>;
  const count = (value: unknown) =>
    Math.max(0, Math.floor(Number(value) || 0));
  const agents = Array.isArray(rec.agents)
    ? rec.agents
        .map((agent) => {
          if (!agent || typeof agent !== "object") return null;
          const a = agent as Record<string, unknown>;
          const name = optionalString(a.name, 60);
          return name ? { name, requestCount: count(a.requestCount) } : null;
        })
        .filter((agent): agent is { name: string; requestCount: number } => Boolean(agent))
        .slice(0, MAX_AGENTS)
    : [];
  return {
    requestCount: count(rec.requestCount),
    conversationCount: count(rec.conversationCount) || conversationCount,
    fileCount: count(rec.fileCount),
    inputTokens: count(rec.inputTokens),
    outputTokens: count(rec.outputTokens),
    agents
  };
}

function rowToBrief(row: BriefRow): DailyWorkBrief {
  const rawItems = parseJson(row.items_json);
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .map(parseItem)
    .filter((item): item is DailyWorkBriefItem => Boolean(item))
    .slice(0, MAX_ITEMS);
  const conversationCount = Math.max(0, Number(row.conversation_count) || 0);
  const warning = normalizeWarning(row.warning);
  return {
    id: row.id,
    ownerId: row.owner_id ?? "",
    localDate: row.local_date,
    status: normalizeStatus(row.status),
    source: row.source === "llm" ? "llm" : "rule",
    headline: row.headline ?? "",
    summary: row.summary ?? "",
    items,
    metrics: parseMetrics(row.metrics_json, conversationCount),
    conversationCount,
    ...(warning ? { warning } : {}),
    ...(warning && row.warning_detail ? { warningDetail: row.warning_detail } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.notified_at ? { notifiedAt: row.notified_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function ownerScope(): { ownerId: string; scoped: boolean } {
  const caller = getCallerUserId();
  const scoped = caller !== null && !isCallerAdmin();
  return { ownerId: scoped ? caller : "", scoped };
}

function todayKey(): string {
  const today = localDateKeyFromMs(nowMs(), systemTimeZone());
  if (!today) throw new Error("unable to resolve local date");
  return today;
}

// ---- Configuration ----

export function getDailyWorkBriefConfig(): DailyWorkBriefConfig {
  const defaults: DailyWorkBriefConfig = {
    enabled: true,
    scope: "yesterday",
    timeLocal: DEFAULT_TIME_LOCAL,
    notify: true
  };
  const raw = getSetting(CONFIG_SETTING_KEY);
  if (!raw) return defaults;
  const parsed = parseJson(raw) as Partial<DailyWorkBriefConfig> | undefined;
  if (!parsed || typeof parsed !== "object") return defaults;
  return {
    enabled: parsed.enabled !== false,
    scope: parsed.scope === "today" ? "today" : "yesterday",
    timeLocal:
      typeof parsed.timeLocal === "string" && isValidLocalTime(parsed.timeLocal)
        ? parsed.timeLocal
        : DEFAULT_TIME_LOCAL,
    notify: parsed.notify !== false
  };
}

export function getDailyWorkBriefConfigState(): DailyWorkBriefConfigState {
  const config = getDailyWorkBriefConfig();
  const resolved = resolveDigestProvider(getConversationDigestConfig());
  return {
    config,
    availability: resolved
      ? {
          hasAvailableProvider: true,
          resolvedProviderId: resolved.provider.id,
          resolvedProviderName: resolved.provider.name,
          resolvedModel: resolved.model
        }
      : { hasAvailableProvider: false }
  };
}

export function setDailyWorkBriefConfig(
  patch: Partial<DailyWorkBriefConfig>
): DailyWorkBriefConfigState {
  const current = getDailyWorkBriefConfig();
  const next: DailyWorkBriefConfig = {
    enabled:
      patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    scope:
      patch.scope === "today" || patch.scope === "yesterday"
        ? patch.scope
        : current.scope,
    timeLocal:
      typeof patch.timeLocal === "string" && isValidLocalTime(patch.timeLocal)
        ? patch.timeLocal
        : current.timeLocal,
    notify: patch.notify !== undefined ? Boolean(patch.notify) : current.notify
  };
  setSetting(CONFIG_SETTING_KEY, JSON.stringify(next));
  return getDailyWorkBriefConfigState();
}

// ---- Storage ----

function selectBriefRow(localDate: string, ownerId = ownerScope().ownerId): BriefRow | undefined {
  return getDb()
    .prepare(
      `SELECT * FROM daily_work_briefs
       WHERE local_date = ? AND owner_id = ?
       LIMIT 1`
    )
    .get(localDate, ownerId) as BriefRow | undefined;
}

/** Brief for a specific date, or the most recent brief when no date is given. */
export function getDailyWorkBrief(localDate?: string): DailyWorkBrief | null {
  if (typeof localDate === "string" && isValidLocalDate(localDate)) {
    const row = selectBriefRow(localDate);
    return row ? rowToBrief(row) : null;
  }
  return listDailyWorkBriefs(1)[0] ?? null;
}

export function listDailyWorkBriefs(limit = 30): DailyWorkBrief[] {
  const capped = Math.min(90, Math.max(1, Math.floor(Number(limit) || 30)));
  const rows = getDb()
    .prepare(
      `SELECT * FROM daily_work_briefs
       WHERE owner_id = ?
       ORDER BY local_date DESC
       LIMIT ?`
    )
    .all(ownerScope().ownerId, capped) as BriefRow[];
  return rows.map(rowToBrief);
}

function markRunning(localDate: string): DailyWorkBrief {
  const db = getDb();
  const { ownerId } = ownerScope();
  const nowIso = new Date(nowMs()).toISOString();
  const existing = selectBriefRow(localDate, ownerId);
  if (existing) {
    db.prepare(
      `UPDATE daily_work_briefs
       SET status = 'running', error = NULL, updated_at = ?
       WHERE id = ?`
    ).run(nowIso, existing.id);
  } else {
    db.prepare(
      `INSERT INTO daily_work_briefs (
         id, owner_id, local_date, status, source, headline, summary, items_json,
         conversation_count, message_count, metrics_json, created_at, updated_at
       ) VALUES (?, ?, ?, 'running', 'rule', '', '', '[]', 0, 0, '{}', ?, ?)`
    ).run(randomUUID(), ownerId, localDate, nowIso, nowIso);
  }
  const row = selectBriefRow(localDate, ownerId);
  if (!row) throw new Error("failed to create daily work brief row");
  return rowToBrief(row);
}

function persistBrief(
  localDate: string,
  input: SynthesizedBrief & { error?: string }
): DailyWorkBrief {
  const db = getDb();
  const { ownerId } = ownerScope();
  const nowIso = new Date(nowMs()).toISOString();
  const existing = selectBriefRow(localDate, ownerId);
  const values = [
    input.status,
    input.source,
    input.headline,
    input.summary,
    JSON.stringify(input.items.slice(0, MAX_ITEMS)),
    input.metrics.conversationCount,
    input.metrics.requestCount,
    JSON.stringify(input.metrics),
    input.warning ?? null,
    input.warningDetail ?? null,
    input.error ?? null,
    nowIso
  ];
  if (existing) {
    db.prepare(
      `UPDATE daily_work_briefs
       SET status = ?, source = ?, headline = ?, summary = ?, items_json = ?,
           conversation_count = ?, message_count = ?, metrics_json = ?,
           warning = ?, warning_detail = ?, error = ?, updated_at = ?
       WHERE id = ?`
    ).run(...values, existing.id);
  } else {
    db.prepare(
      `INSERT INTO daily_work_briefs (
         status, source, headline, summary, items_json,
         conversation_count, message_count, metrics_json,
         warning, warning_detail, error, updated_at,
         id, owner_id, local_date, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(...values, randomUUID(), ownerId, localDate, nowIso);
  }
  const row = selectBriefRow(localDate, ownerId);
  if (!row) throw new Error("failed to persist daily work brief");
  return rowToBrief(row);
}

function markNotified(brief: DailyWorkBrief): DailyWorkBrief {
  const nowIso = new Date(nowMs()).toISOString();
  getDb()
    .prepare(`UPDATE daily_work_briefs SET notified_at = ? WHERE id = ?`)
    .run(nowIso, brief.id);
  return { ...brief, notifiedAt: nowIso };
}

/** A crash or quit mid-generation must not leave a date stuck in `running`. */
function recoverInterruptedBriefs(): void {
  getDb()
    .prepare(
      `UPDATE daily_work_briefs SET status = 'idle' WHERE status = 'running'`
    )
    .run();
}

// ---- Activity collection ----

function turnKind(turn: ExtractedTurn): DailyWorkBriefItemKind {
  if (turn.hasActiveAssistant) return "progress";
  return topicKind(turn.status);
}

/**
 * Each run persists several cumulative `runMetrics` snapshots, so take the
 * largest per run instead of summing every snapshot.
 */
function collectDayTokens(
  startIso: string,
  endIso: string
): { inputTokens: number; outputTokens: number } {
  const { ownerId, scoped } = ownerScope();
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(it), 0) AS inputTokens, COALESCE(SUM(ot), 0) AS outputTokens
       FROM (
         SELECT MAX(it) AS it, MAX(ot) AS ot FROM (
           SELECT COALESCE(json_extract(j.value, '$.runMetrics.runId'), m.id) AS rid,
                  COALESCE(json_extract(j.value, '$.runMetrics.inputTokens'), 0) AS it,
                  COALESCE(json_extract(j.value, '$.runMetrics.outputTokens'), 0) AS ot
           FROM conversation_messages m
           JOIN conversations c ON c.id = m.conversation_id,
                json_each(m.content) j
           WHERE m.role = 'assistant'
             AND m.created_at >= ?
             AND m.created_at < ?
             AND c.archived = 0
             AND c.kind != 'game'
             ${scoped ? "AND c.owner_id = ?" : ""}
             AND m.content LIKE '%"runMetrics"%'
             AND json_valid(m.content)
             AND json_extract(j.value, '$.kind') = 'usage'
             AND json_type(j.value, '$.runMetrics') = 'object'
         )
         GROUP BY rid
       )`
    )
    .get(...(scoped ? [startIso, endIso, ownerId] : [startIso, endIso])) as
    | { inputTokens: number; outputTokens: number }
    | undefined;
  return {
    inputTokens: Math.max(0, Math.floor(Number(row?.inputTokens) || 0)),
    outputTokens: Math.max(0, Math.floor(Number(row?.outputTokens) || 0))
  };
}

function collectActivity(localDate: string): DayActivity {
  const bounds = localDayBoundsMs(localDate, systemTimeZone());
  if (!bounds) return { conversations: [], metrics: { ...EMPTY_METRICS } };
  const startIso = new Date(bounds.startMs).toISOString();
  const endIso = new Date(bounds.endMs).toISOString();
  const inWindow = (iso: string) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms >= bounds.startMs && ms < bounds.endMs;
  };

  const db = getDb();
  const { ownerId, scoped } = ownerScope();
  const convRows = db
    .prepare(
      `SELECT c.id, c.title, c.agent_name AS agentName, MAX(m.created_at) AS lastAt
       FROM conversations c
       JOIN conversation_messages m ON m.conversation_id = c.id
       WHERE c.archived = 0
         AND c.kind != 'game'
         AND m.role IN ('user', 'assistant')
         AND m.created_at >= ?
         AND m.created_at < ?
         ${scoped ? "AND c.owner_id = ?" : ""}
       GROUP BY c.id
       ORDER BY lastAt DESC
       LIMIT ?`
    )
    .all(
      ...(scoped ? [startIso, endIso, ownerId] : [startIso, endIso]),
      MAX_CONVERSATIONS
    ) as Array<{ id: string; title: string; agentName: string }>;

  // Topics overlapping the day: started before it ends, last touched after it starts.
  const topicStmt = db.prepare(
    `SELECT t.id, t.title, t.summary, t.status, t.start_message_id, t.files_json
     FROM conversation_topics t
     JOIN conversation_messages ms ON ms.id = t.start_message_id
     JOIN conversation_messages me ON me.id = t.end_message_id
     WHERE t.conversation_id = ?
       AND ms.created_at < ?
       AND me.created_at >= ?
     ORDER BY t.sort_order ASC
     LIMIT ?`
  );

  const conversations: ActivityConversation[] = [];
  const files = new Set<string>();
  const agentRequests = new Map<string, number>();
  let requestCount = 0;

  for (const conv of convRows) {
    const dayTurns = extractConversationTurns(conv.id).turns.filter(
      (turn) =>
        inWindow(turn.createdAt) ||
        (inWindow(turn.updatedAt) && Date.parse(turn.createdAt) < bounds.startMs)
    );
    const startedToday = dayTurns.filter((turn) => inWindow(turn.createdAt)).length;
    requestCount += startedToday;
    if (startedToday > 0) {
      agentRequests.set(
        conv.agentName,
        (agentRequests.get(conv.agentName) ?? 0) + startedToday
      );
    }
    for (const turn of dayTurns) {
      for (const file of turn.files) files.add(file);
    }

    const topics = (
      topicStmt.all(conv.id, endIso, startIso, MAX_TOPICS_PER_CONV) as Array<{
        id: string;
        title: string;
        summary: string;
        status: string;
        start_message_id: string;
        files_json: string;
      }>
    ).map((topic) => ({
      id: topic.id,
      title: clip(topic.title || "Untitled", 60),
      summary: clip(topic.summary || "", 160),
      kind: topicKind(topic.status),
      startMessageId: topic.start_message_id,
      files: basenames(parseJson(topic.files_json))
    }));

    const turns = dayTurns.slice(-MAX_TURNS_PER_CONV).map((turn) => ({
      startMessageId: turn.startMessageId,
      kind: turnKind(turn),
      request: clip(
        firstMeaningfulLine(stripMarkdownForPreview(turn.userText)),
        120
      ),
      result: clipTail(stripMarkdownForPreview(turn.assistantText), 200),
      files: basenames(turn.files)
    }));

    if (turns.length === 0 && topics.length === 0) continue;
    conversations.push({
      id: conv.id,
      title: conv.title,
      agentName: conv.agentName,
      topics,
      turns
    });
  }

  const tokens = collectDayTokens(startIso, endIso);
  return {
    conversations,
    metrics: {
      requestCount,
      conversationCount: conversations.length,
      fileCount: files.size,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      agents: [...agentRequests.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_AGENTS)
        .map(([name, count]) => ({ name, requestCount: count }))
    }
  };
}

// ---- Synthesis ----

function conversationItems(conv: ActivityConversation): DailyWorkBriefItem[] {
  const base = {
    conversationId: conv.id,
    conversationTitle: conv.title,
    agentName: conv.agentName
  };
  if (conv.topics.length > 0) {
    return conv.topics.slice(0, MAX_ITEMS_PER_CONV).map((topic) => ({
      ...base,
      id: topic.id,
      kind: topic.kind,
      title: topic.title,
      detail: topic.summary,
      topicId: topic.id,
      ...(topic.startMessageId ? { startMessageId: topic.startMessageId } : {}),
      files: topic.files
    }));
  }
  return conv.turns.slice(-MAX_ITEMS_PER_CONV).map((turn) => ({
    ...base,
    id: `turn-${turn.startMessageId}`,
    kind: turn.kind,
    title: turn.request || clip(conv.title, 60),
    detail: turn.result,
    startMessageId: turn.startMessageId,
    files: turn.files
  }));
}

/** Round-robin across conversations so one busy thread cannot crowd out the rest. */
function interleave(groups: DailyWorkBriefItem[][]): DailyWorkBriefItem[] {
  const result: DailyWorkBriefItem[] = [];
  for (let round = 0; result.length < MAX_ITEMS; round += 1) {
    let added = false;
    for (const group of groups) {
      const item = group[round];
      if (!item) continue;
      result.push(item);
      added = true;
      if (result.length >= MAX_ITEMS) break;
    }
    if (!added) break;
  }
  return result;
}

function synthesizeRule(activity: DayActivity): SynthesizedBrief {
  const chinese = isChinese();
  if (activity.conversations.length === 0) {
    return {
      status: "empty",
      source: "rule",
      headline: chinese ? "这一天没有使用记录" : "No activity this day",
      summary: "",
      items: [],
      metrics: activity.metrics
    };
  }

  const items = interleave(activity.conversations.map(conversationItems));
  const done = items.filter((item) => item.kind === "done");
  const pending = items.length - done.length;
  const headline = chinese
    ? done.length > 0
      ? `完成 ${done.length} 项${pending > 0 ? `，${pending} 项待跟进` : ""}：${done[0]!.title}`
      : `推进了 ${activity.conversations.length} 个会话，${pending} 项待跟进`
    : done.length > 0
      ? `${done.length} done${pending > 0 ? `, ${pending} to follow up` : ""}: ${done[0]!.title}`
      : `Worked across ${activity.conversations.length} conversations, ${pending} to follow up`;
  const titles = activity.conversations.slice(0, 4).map((conv) => conv.title);
  const summary = chinese
    ? `主要在：${titles.join("、")}${activity.conversations.length > titles.length ? " 等" : ""}`
    : `Mostly in: ${titles.join(", ")}${activity.conversations.length > titles.length ? ", …" : ""}`;

  return {
    status: "ready",
    source: "rule",
    headline: clip(headline, 80),
    summary: clip(summary, 200),
    items,
    metrics: activity.metrics
  };
}

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  let candidate = (fenced ? fenced[1] : trimmed).trim();
  if (!candidate.startsWith("{")) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }
  return candidate;
}

interface BriefLlmOutput {
  headline?: string;
  summary?: string;
  items: Array<Record<string, unknown>>;
}

function parseBriefLlmJson(raw: string): BriefLlmOutput {
  const parsed = JSON.parse(extractJsonObject(raw)) as {
    headline?: unknown;
    summary?: unknown;
    items?: unknown;
  };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
    throw new Error("Daily brief response JSON missing items array.");
  }
  return {
    ...(typeof parsed.headline === "string" ? { headline: parsed.headline } : {}),
    ...(typeof parsed.summary === "string" ? { summary: parsed.summary } : {}),
    items: parsed.items.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === "object" && !Array.isArray(entry))
    )
  };
}

function buildLlmPrompts(localDate: string, activity: DayActivity) {
  const systemPrompt = isChinese()
    ? [
        "你是 FreeBuddy 的每日工作简报助手，根据用户某一天在多个 AI 编码会话里的真实记录写简报。",
        "只依据输入里的事实，不要编造；同一件事在多个轮次里出现时合并成一条。",
        "kind：done=已有明确结果；progress=还在进行或没有结论；blocked=失败、报错或卡住。",
        "detail：done 写做成了什么；progress/blocked 写现在卡在哪/进展到哪（一句话，<=80字）。",
        "next：仅 progress/blocked 需要，写明天可直接执行的下一步（<=50字）。",
        "每条必须原样带上 conversationId；来自 topics 的带 topicId，来自 turns 的带 startMessageId。",
        "headline：一句话说清当天最重要的成果（<=36字，不要写日期）；summary：<=100字总览。",
        "items 按重要性排序，最多 10 条。只输出 JSON：",
        '{"headline":"","summary":"","items":[{"kind":"done|progress|blocked","title":"<=24字","detail":"","next":"","conversationId":"","topicId":"","startMessageId":""}]}'
      ].join("\n")
    : [
        "You write a FreeBuddy daily work brief from a user's real AI coding conversations for one day.",
        "Use only facts from the input; merge repeated threads into one item.",
        "kind: done = clear outcome; progress = ongoing or inconclusive; blocked = failed, errored, or stuck.",
        "detail: for done, what was achieved; for progress/blocked, where it stands (one sentence, <=120 chars).",
        "next: only for progress/blocked, a concrete next step for tomorrow (<=80 chars).",
        "Every item must echo conversationId verbatim; include topicId for topics and startMessageId for turns.",
        "headline: the day's most important outcome in one sentence (<=60 chars, no date); summary: <=160 chars.",
        "Order items by importance, at most 10. Return JSON only:",
        '{"headline":"","summary":"","items":[{"kind":"done|progress|blocked","title":"<=40 chars","detail":"","next":"","conversationId":"","topicId":"","startMessageId":""}]}'
      ].join("\n");

  const userPrompt = JSON.stringify({
    localDate,
    conversations: activity.conversations.map((conv) => ({
      conversationId: conv.id,
      title: conv.title,
      agentName: conv.agentName,
      topics: conv.topics.map((topic) => ({
        topicId: topic.id,
        title: topic.title,
        summary: topic.summary,
        status: topic.kind,
        files: topic.files
      })),
      turns: conv.turns.map((turn) => ({
        startMessageId: turn.startMessageId,
        status: turn.kind,
        request: turn.request,
        result: turn.result,
        files: turn.files
      }))
    }))
  });
  return { systemPrompt, userPrompt };
}

async function synthesizeLlm(
  localDate: string,
  activity: DayActivity,
  resolved: ResolvedDigestProvider
): Promise<SynthesizedBrief> {
  const { systemPrompt, userPrompt } = buildLlmPrompts(localDate, activity);
  const parsed = await callProviderJson({
    resolved,
    systemPrompt,
    userPrompt,
    parse: parseBriefLlmJson,
    fetchImpl: fetchImplForTest ?? fetch,
    errorPrefix: "DailyBrief"
  });

  const convById = new Map(activity.conversations.map((conv) => [conv.id, conv]));
  const topicById = new Map(
    activity.conversations.flatMap((conv) =>
      conv.topics.map((topic) => [topic.id, { conv, topic }] as const)
    )
  );
  const turnByMessage = new Map(
    activity.conversations.flatMap((conv) =>
      conv.turns.map((turn) => [turn.startMessageId, { conv, turn }] as const)
    )
  );

  const items: DailyWorkBriefItem[] = [];
  for (const entry of parsed.items) {
    const title = optionalString(entry.title, 60);
    if (!title) continue;
    const topicMatch =
      typeof entry.topicId === "string" ? topicById.get(entry.topicId) : undefined;
    const turnMatch =
      !topicMatch && typeof entry.startMessageId === "string"
        ? turnByMessage.get(entry.startMessageId)
        : undefined;
    const conv =
      topicMatch?.conv ??
      turnMatch?.conv ??
      (typeof entry.conversationId === "string"
        ? convById.get(entry.conversationId)
        : undefined);
    const kind = normalizeItemKind(entry.kind);
    const next = kind === "done" ? undefined : optionalString(entry.next, 120);
    const startMessageId =
      topicMatch?.topic.startMessageId ?? turnMatch?.turn.startMessageId;
    items.push({
      id: topicMatch?.topic.id ?? (startMessageId ? `turn-${startMessageId}` : randomUUID()),
      kind,
      title,
      detail: optionalString(entry.detail, 200) ?? "",
      ...(next ? { next } : {}),
      ...(conv
        ? {
            conversationId: conv.id,
            conversationTitle: conv.title,
            agentName: conv.agentName
          }
        : {}),
      ...(topicMatch ? { topicId: topicMatch.topic.id } : {}),
      ...(startMessageId ? { startMessageId } : {}),
      files: topicMatch?.topic.files ?? turnMatch?.turn.files ?? []
    });
    if (items.length >= MAX_ITEMS) break;
  }
  if (items.length === 0) {
    throw new Error("Daily brief response contained no usable items.");
  }

  const fallbackHeadline = synthesizeRule(activity).headline;
  return {
    status: "ready",
    source: "llm",
    headline: clip(parsed.headline || fallbackHeadline, 80),
    summary: clip(parsed.summary ?? "", 200),
    items,
    metrics: activity.metrics
  };
}

// ---- Generation ----

function maybeNotify(brief: DailyWorkBrief): DailyWorkBrief {
  if (brief.notifiedAt || brief.status !== "ready") return brief;
  if (!getDailyWorkBriefConfig().notify || !desktopNotify) return brief;
  const chinese = isChinese();
  const today = todayKey();
  const yesterday = shiftLocalDate(today, -1);
  const title = chinese
    ? brief.localDate === today
      ? "今日工作简报"
      : brief.localDate === yesterday
        ? "昨日工作简报"
        : `${brief.localDate} 工作简报`
    : brief.localDate === today
      ? "Today's work brief"
      : brief.localDate === yesterday
        ? "Yesterday's work brief"
        : `Work brief · ${brief.localDate}`;
  desktopNotify({
    title,
    body: brief.headline || brief.summary,
    localDate: brief.localDate
  });
  return markNotified(brief);
}

async function runGeneration(
  localDate: string,
  trigger: GenerateTrigger
): Promise<DailyWorkBrief> {
  emitChanged(markRunning(localDate));
  try {
    const activity = collectActivity(localDate);
    let synthesized = synthesizeRule(activity);
    if (activity.conversations.length > 0) {
      const candidates = resolveDigestProviders(getConversationDigestConfig());
      if (candidates.length === 0) {
        synthesized = { ...synthesized, warning: "no_provider" };
      } else {
        let lastError: unknown;
        let llmBrief: SynthesizedBrief | null = null;
        for (const resolved of candidates) {
          try {
            llmBrief = await synthesizeLlm(localDate, activity, resolved);
            break;
          } catch (err) {
            lastError = err;
          }
        }
        synthesized = llmBrief ?? {
          ...synthesized,
          warning: "llm_failed",
          warningDetail:
            lastError instanceof Error ? clip(lastError.message, 180) : "unknown error"
        };
      }
    }
    let brief = persistBrief(localDate, synthesized);
    if (trigger === "schedule") brief = maybeNotify(brief);
    emitChanged(brief);
    return brief;
  } catch (err) {
    const failed = persistBrief(localDate, {
      status: "error",
      source: "rule",
      headline: "",
      summary: "",
      items: [],
      metrics: { ...EMPTY_METRICS },
      error: err instanceof Error ? clip(err.message, 180) : "daily brief failed"
    });
    emitChanged(failed);
    return failed;
  }
}

function inFlightKey(localDate: string): string {
  return `${ownerScope().ownerId}|${localDate}`;
}

export async function generateDailyWorkBrief(options?: {
  localDate?: string;
  force?: boolean;
  trigger?: GenerateTrigger;
}): Promise<DailyWorkBrief> {
  const today = todayKey();
  const localDate =
    typeof options?.localDate === "string" && isValidLocalDate(options.localDate)
      ? options.localDate
      : shiftLocalDate(today, -1);
  if (localDate > today) {
    throw new Error("cannot generate a brief for a future date");
  }

  const key = inFlightKey(localDate);
  const pending = inFlight.get(key);
  if (pending) return pending;

  if (!options?.force) {
    const existing = selectBriefRow(localDate);
    if (existing && (existing.status === "ready" || existing.status === "empty")) {
      return rowToBrief(existing);
    }
  }

  const run = runGeneration(localDate, options?.trigger ?? "manual").finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, run);
  return run;
}

/**
 * A ready brief only counts once it was generated after `completeAfterMs`;
 * an earlier manual run covers part of the day and must be refreshed.
 */
function needsGeneration(
  localDate: string,
  now: number,
  completeAfterMs: number
): boolean {
  if (inFlight.has(inFlightKey(localDate))) return false;
  const row = selectBriefRow(localDate);
  if (!row) return true;
  const updated = Date.parse(row.updated_at);
  if (row.status === "ready" || row.status === "empty") {
    return Number.isFinite(updated) && updated < completeAfterMs;
  }
  if (row.status === "error") {
    return !Number.isFinite(updated) || now - updated >= ERROR_RETRY_MS;
  }
  return true;
}

/** Date the scheduler should generate now, or null. Exported for tests. */
export function scheduledBriefTarget(now = nowMs()): string | null {
  const config = getDailyWorkBriefConfig();
  if (!config.enabled) return null;
  const tz = systemTimeZone();
  const today = localDateKeyFromMs(now, tz);
  if (!today) return null;
  const yesterday = shiftLocalDate(today, -1);
  const deliveryMs = (date: string) =>
    instantForLocalDateTime(date, config.timeLocal, tz)?.getTime() ?? null;
  const todayDelivery = deliveryMs(today);
  const due = todayDelivery !== null && now >= todayDelivery;

  let target: { date: string; completeAfterMs: number } | null = null;
  if (config.scope === "today") {
    // Before today's slot, catch up on yesterday's evening brief missed while the app was closed.
    const date = due ? today : yesterday;
    const completeAfterMs = due ? todayDelivery : deliveryMs(yesterday);
    if (completeAfterMs !== null) target = { date, completeAfterMs };
  } else if (due) {
    const startOfToday = localDayBoundsMs(today, tz)?.startMs;
    if (startOfToday !== undefined) target = { date: yesterday, completeAfterMs: startOfToday };
  }
  if (!target) return null;
  return needsGeneration(target.date, now, target.completeAfterMs) ? target.date : null;
}

async function tickScheduler(): Promise<void> {
  const target = scheduledBriefTarget();
  if (!target) return;
  try {
    await generateDailyWorkBrief({ localDate: target, force: true, trigger: "schedule" });
  } catch {
    // Scheduler is best-effort; a failed run is persisted and retried after backoff.
  }
}

export function startDailyWorkBriefScheduler(): void {
  if (schedulerTimer) return;
  recoverInterruptedBriefs();
  void tickScheduler();
  schedulerTimer = setInterval(() => {
    void tickScheduler();
  }, SCHEDULER_TICK_MS);
  schedulerTimer.unref?.();
}

export function stopDailyWorkBriefScheduler(): void {
  if (!schedulerTimer) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
}

export function shutdownDailyWorkBrief(): void {
  stopDailyWorkBriefScheduler();
  inFlight.clear();
  changedNotifier = null;
  desktopNotify = null;
  fetchImplForTest = null;
  nowMsForTest = null;
}

// ---- Navigation ----

/**
 * Resolve a brief item into a conversation jump target, re-checking ownership.
 * A stored topic's start message wins over the item's cached message id.
 */
export function resolveDailyWorkBriefJump(input: {
  conversationId?: string;
  topicId?: string;
  startMessageId?: string;
}): { conversationId: string; messageId?: string } | null {
  const conversationId =
    typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  const topicId = typeof input.topicId === "string" ? input.topicId.trim() : "";
  const startMessageId =
    typeof input.startMessageId === "string" ? input.startMessageId.trim() : "";
  if (!conversationId && !topicId) return null;

  const db = getDb();
  const { ownerId, scoped } = ownerScope();
  const allowed = (rowOwner: string | null) => !scoped || rowOwner === ownerId;

  if (topicId) {
    const row = db
      .prepare(
        `SELECT t.conversation_id AS conversationId, t.start_message_id AS startMessageId,
                c.owner_id AS ownerId
         FROM conversation_topics t
         JOIN conversations c ON c.id = t.conversation_id
         WHERE t.id = ?
         LIMIT 1`
      )
      .get(topicId) as
      | { conversationId: string; startMessageId: string; ownerId: string | null }
      | undefined;
    if (row) {
      if (!allowed(row.ownerId)) return null;
      const messageId = row.startMessageId?.trim() || startMessageId;
      return {
        conversationId: row.conversationId,
        ...(messageId ? { messageId } : {})
      };
    }
  }

  if (!conversationId) return null;
  const conv = db
    .prepare(`SELECT owner_id AS ownerId FROM conversations WHERE id = ? LIMIT 1`)
    .get(conversationId) as { ownerId: string | null } | undefined;
  if (!conv || !allowed(conv.ownerId)) return null;
  return {
    conversationId,
    ...(startMessageId ? { messageId: startMessageId } : {})
  };
}

// ---- Conversation Share Summary ----

function normalizeShareTopicStatus(status: string): ConversationShareTopicStatus {
  return status === "done" || status === "blocked" || status === "abandoned"
    ? status
    : "open";
}

function collectConversationMetrics(conversationId: string): {
  tokens: number;
  seconds: number;
} {
  const db = getDb();
  const usageRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(it), 0) AS inputTokens,
         COALESCE(SUM(ot), 0) AS outputTokens,
         COALESCE(SUM(em), 0) AS elapsedMs
       FROM (
         SELECT MAX(it) AS it, MAX(ot) AS ot, MAX(em) AS em FROM (
           SELECT COALESCE(json_extract(j.value, '$.runMetrics.runId'), m.id) AS rid,
                  COALESCE(json_extract(j.value, '$.runMetrics.inputTokens'), 0) AS it,
                  COALESCE(json_extract(j.value, '$.runMetrics.outputTokens'), 0) AS ot,
                  COALESCE(json_extract(j.value, '$.runMetrics.elapsedMs'), 0) AS em
           FROM conversation_messages m, json_each(m.content) j
           WHERE m.conversation_id = ?
             AND m.role = 'assistant'
             AND m.content LIKE '%"runMetrics"%'
             AND json_valid(m.content)
             AND json_extract(j.value, '$.kind') = 'usage'
             AND json_type(j.value, '$.runMetrics') = 'object'
         )
         GROUP BY rid
       )`
    )
    .get(conversationId) as
    | { inputTokens: number; outputTokens: number; elapsedMs: number }
    | undefined;

  const inputTokens = Math.max(0, Math.floor(Number(usageRow?.inputTokens) || 0));
  const outputTokens = Math.max(0, Math.floor(Number(usageRow?.outputTokens) || 0));
  let totalMs = Math.max(0, Number(usageRow?.elapsedMs) || 0);

  if (totalMs === 0) {
    const msgRows = db
      .prepare(
        `SELECT created_at AS createdAt, updated_at AS updatedAt
         FROM conversation_messages
         WHERE conversation_id = ? AND role = 'assistant' AND status = 'done'`
      )
      .all(conversationId) as Array<{ createdAt: string; updatedAt: string }>;
    for (const row of msgRows) {
      const start = Date.parse(row.createdAt);
      const end = Date.parse(row.updatedAt);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        totalMs += Math.min(4 * 3600 * 1000, end - start);
      }
    }
  }

  return {
    tokens: inputTokens + outputTokens,
    seconds: Math.min(31536000, Math.max(0, Math.round(totalMs / 1000)))
  };
}

function sanitizeModelLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\r\n\t]+/g, " ").trim();
  if (!cleaned) return undefined;
  return clip(cleaned, 80) || undefined;
}

function collectConversationModel(
  conversationId: string,
  overrides?: Record<string, string>
): string | undefined {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT CASE WHEN octet_length(content) <= 131072 THEN content ELSE NULL END AS content
       FROM conversation_messages
       WHERE conversation_id = ?
         AND role = 'assistant'
         AND content LIKE '%"config-options"%'
       ORDER BY created_at ASC, rowid ASC
       LIMIT 30`
    )
    .all(conversationId) as Array<{ content: string | null }>;

  interface MergedOption {
    id: string;
    category?: string;
    currentValue?: string;
    currentLabel?: string;
    values?: Array<{ id: string; name?: string }>;
  }
  const byId = new Map<string, MergedOption>();
  for (const row of rows) {
    if (!row.content) continue;
    const items = parseJson(row.content);
    if (!Array.isArray(items)) continue;
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      if (item.kind !== "config-options" || !Array.isArray(item.options)) continue;
      for (const rawOpt of item.options) {
        if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) continue;
        const opt = rawOpt as Record<string, unknown>;
        const id = typeof opt.id === "string" ? opt.id : "";
        if (!id) continue;
        const existing = byId.get(id);
        const incomingValues = Array.isArray(opt.values)
          ? opt.values
              .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"))
              .map((v) => ({
                id: typeof v.id === "string" ? v.id : "",
                ...(typeof v.name === "string" ? { name: v.name } : {})
              }))
              .filter((v) => v.id.length > 0)
          : undefined;
        const mergedValues =
          incomingValues && incomingValues.length > 0 ? incomingValues : existing?.values;
        byId.set(id, {
          id,
          category: typeof opt.category === "string" ? opt.category : existing?.category,
          currentValue:
            typeof opt.currentValue === "string" ? opt.currentValue : existing?.currentValue,
          currentLabel:
            typeof opt.currentLabel === "string" ? opt.currentLabel : existing?.currentLabel,
          ...(mergedValues && mergedValues.length > 0 ? { values: mergedValues } : {})
        });
      }
    }
  }

  const options = Array.from(byId.values());
  const modelOpt =
    options.find((opt) => opt.id === "model") ??
    options.find(
      (opt) =>
        (opt.category === "model" || opt.category === "model_config") &&
        opt.id !== "provider"
    );

  if (modelOpt) {
    const overrideValue = overrides?.[modelOpt.id]?.trim();
    const chosenValue = overrideValue || modelOpt.currentValue?.trim();
    if (chosenValue) {
      const match = modelOpt.values?.find((v) => v.id === chosenValue);
      const label =
        sanitizeModelLabel(match?.name) ??
        (chosenValue === modelOpt.currentValue
          ? sanitizeModelLabel(modelOpt.currentLabel)
          : undefined) ??
        sanitizeModelLabel(chosenValue);
      if (label) return label;
    }
    const fallbackLabel = sanitizeModelLabel(modelOpt.currentLabel);
    if (fallbackLabel) return fallbackLabel;
  }

  return sanitizeModelLabel(overrides?.model);
}

export function getConversationShareSummary(
  conversationId: string
): ConversationShareSummary | null {
  const id = String(conversationId ?? "").trim();
  if (!id) return null;
  const conv = requireOwnedConversation(id);
  if (!conv) return null;

  const digest = getConversationDigest(id);
  const { turns } = extractConversationTurns(id);
  const files = new Set<string>();
  for (const turn of turns) {
    for (const file of turn.files) files.add(file);
  }
  const metrics = collectConversationMetrics(id);
  const model = collectConversationModel(id, conv.configOptionOverrides);
  const topics: ConversationShareTopic[] = (digest?.topics ?? [])
    .slice(0, 20)
    .map((topic) => ({
      id: topic.id,
      title: clip(topic.title || "Untitled", 120).replace(/[\r\n\t]+/g, " "),
      status: normalizeShareTopicStatus(topic.status),
      turns: Math.min(1000, Math.max(0, Math.floor(topic.turnCount || 0)))
    }))
    .filter((topic) => topic.title.length > 0);

  return {
    conversationId: conv.id,
    title: clip(conv.title || "Untitled", 120).replace(/[\r\n\t]+/g, " "),
    agentName: clip(conv.agentName || "", 40).replace(/[\r\n\t]+/g, " "),
    adapter: clip(conv.adapter || "", 40).replace(/[\r\n\t]+/g, " "),
    ...(model ? { model } : {}),
    seconds: metrics.seconds,
    tokens: metrics.tokens,
    turns: Math.min(10000, turns.length),
    files: Math.min(10000, files.size),
    source: digest?.source === "llm" ? "llm" : "rule",
    topics
  };
}
