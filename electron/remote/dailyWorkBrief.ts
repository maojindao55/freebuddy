import {
  MAX_FRAME_BYTES,
  type DailyBriefAgentStat,
  type DailyBriefDetail,
  type DailyBriefItem,
  type DailyBriefItemKind,
  type DailyBriefListItem,
  type DailyBriefSource,
  type DailyBriefStatus,
  type DailyBriefWarning,
  type RemoteErrorCode,
  type RemoteMethodResultMap
} from "@freebuddy/protocol/remote";
import {
  generateDailyWorkBrief,
  getDailyWorkBrief,
  listDailyWorkBriefs,
  resolveDailyWorkBriefJump
} from "../cli/dailyWorkBrief.js";
import {
  isValidLocalDate,
  localDateKeyFromMs,
  systemTimeZone
} from "../cli/scheduledTaskUtils.js";
import type { DailyWorkBrief } from "../shared/dailyWorkBriefTypes.js";
import { sanitizeRemoteText } from "./snapshotService.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LOCAL_DATE_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const MAX_LIST_ITEMS = 30;
const MAX_DETAIL_ITEMS = 12;
const MAX_FILES_PER_ITEM = 4;
const MAX_AGENTS = 6;
const MAX_BRIEF_BYTES = MAX_FRAME_BYTES - 8_192;

const VALID_STATUSES = new Set<DailyBriefStatus>([
  "idle",
  "running",
  "ready",
  "empty",
  "error"
]);
const VALID_SOURCES = new Set<DailyBriefSource>(["rule", "llm"]);
const VALID_KINDS = new Set<DailyBriefItemKind>(["done", "progress", "blocked"]);
const VALID_WARNINGS = new Set<DailyBriefWarning>(["no_provider", "llm_failed"]);

function clampChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return chars.slice(0, maxChars).join("");
}

function sanitizeBriefText(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const stripped = raw.replace(CONTROL_CHARS_RE, " ");
  const sanitized = sanitizeRemoteText(stripped).replace(/\s+/g, " ").trim();
  return clampChars(sanitized, maxChars);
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

function normalizeStatus(value: unknown): DailyBriefStatus {
  return typeof value === "string" && VALID_STATUSES.has(value as DailyBriefStatus)
    ? (value as DailyBriefStatus)
    : "idle";
}

function normalizeSource(value: unknown): DailyBriefSource {
  return typeof value === "string" && VALID_SOURCES.has(value as DailyBriefSource)
    ? (value as DailyBriefSource)
    : "rule";
}

function normalizeKind(value: unknown): DailyBriefItemKind {
  return typeof value === "string" && VALID_KINDS.has(value as DailyBriefItemKind)
    ? (value as DailyBriefItemKind)
    : "progress";
}

function normalizeWarning(value: unknown): DailyBriefWarning | undefined {
  return typeof value === "string" && VALID_WARNINGS.has(value as DailyBriefWarning)
    ? (value as DailyBriefWarning)
    : undefined;
}

function nonNegInt(value: unknown, max?: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const floored = Math.max(0, Math.floor(num));
  return max !== undefined ? Math.min(max, floored) : floored;
}

function projectBasenames(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of files) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
    if (!cleaned) continue;
    const segments = cleaned.split(/[\\/]+/).filter(Boolean);
    const base = segments[segments.length - 1] ?? "";
    if (!base || base === "." || base === "..") continue;
    const bounded = clampChars(base, 120);
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    result.push(bounded);
    if (result.length >= MAX_FILES_PER_ITEM) break;
  }
  return result;
}

/**
 * Projects a desktop `DailyWorkBrief` into a compact, privacy-redacted list entry
 * suitable for `brief.list`.
 */
export function projectRemoteDailyBriefListItem(
  brief: DailyWorkBrief,
  fallbackNowMs = Date.now()
): DailyBriefListItem {
  const items = Array.isArray(brief.items) ? brief.items : [];
  const followUpCount = Math.min(
    50,
    items.filter((item) => item.kind !== "done").length
  );
  const blockedCount = Math.min(
    50,
    items.filter((item) => item.kind === "blocked").length
  );
  return {
    localDate: LOCAL_DATE_RE.test(brief.localDate) ? brief.localDate : "1970-01-01",
    status: normalizeStatus(brief.status),
    source: normalizeSource(brief.source),
    headline: sanitizeBriefText(brief.headline, 160),
    followUpCount,
    blockedCount,
    conversationCount: nonNegInt(brief.conversationCount, 500),
    updatedAt: normalizeIsoTimestamp(brief.updatedAt, fallbackNowMs)
  };
}

/**
 * Projects a desktop `DailyWorkBrief` into the bounded, privacy-redacted
 * `brief.get` wire shape.
 */
export function projectRemoteDailyBriefDetail(
  brief: DailyWorkBrief,
  options: {
    resolveJump?: typeof resolveDailyWorkBriefJump;
    fallbackNowMs?: number;
  } = {}
): DailyBriefDetail {
  const resolveJump = options.resolveJump ?? resolveDailyWorkBriefJump;
  const fallbackNowMs = options.fallbackNowMs ?? Date.now();
  const items: DailyBriefItem[] = [];

  for (const [index, rawItem] of (brief.items ?? []).slice(0, MAX_DETAIL_ITEMS).entries()) {
    const title = sanitizeBriefText(rawItem.title, 120);
    if (!title) continue;

    const itemId = ID_RE.test(rawItem.id) ? rawItem.id : `brief-item-${index}`;
    const kind = normalizeKind(rawItem.kind);
    const detail = sanitizeBriefText(rawItem.detail, 320);
    const next = kind === "done" ? "" : sanitizeBriefText(rawItem.next, 180);
    const agentName = sanitizeBriefText(rawItem.agentName, 60);
    const rawConvId =
      typeof rawItem.conversationId === "string" && ID_RE.test(rawItem.conversationId)
        ? rawItem.conversationId
        : undefined;
    const rawTopicId =
      typeof rawItem.topicId === "string" && ID_RE.test(rawItem.topicId)
        ? rawItem.topicId
        : undefined;
    const rawStartMessageId =
      typeof rawItem.startMessageId === "string" && ID_RE.test(rawItem.startMessageId)
        ? rawItem.startMessageId
        : undefined;

    let conversationId: string | undefined;
    let topicId: string | undefined;
    let startMessageId: string | undefined;
    let conversationTitle = "";

    if (rawConvId || rawTopicId) {
      const resolved = resolveJump({
        conversationId: rawConvId,
        topicId: rawTopicId,
        startMessageId: rawStartMessageId
      });
      if (resolved?.conversationId && ID_RE.test(resolved.conversationId)) {
        conversationId = resolved.conversationId;
        conversationTitle = sanitizeBriefText(rawItem.conversationTitle, 120);
        if (rawTopicId) topicId = rawTopicId;
        if (resolved.messageId && ID_RE.test(resolved.messageId)) {
          startMessageId = resolved.messageId;
        } else if (rawStartMessageId) {
          startMessageId = rawStartMessageId;
        }
      }
    }

    items.push({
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
      files: projectBasenames(rawItem.files)
    });
  }

  const agents: DailyBriefAgentStat[] = [];
  for (const agent of (brief.metrics?.agents ?? []).slice(0, MAX_AGENTS)) {
    const name = sanitizeBriefText(agent?.name, 60);
    if (!name) continue;
    agents.push({
      name,
      requestCount: nonNegInt(agent?.requestCount, 100_000)
    });
  }

  const warning = normalizeWarning(brief.warning);
  const result: DailyBriefDetail = {
    localDate: LOCAL_DATE_RE.test(brief.localDate) ? brief.localDate : "1970-01-01",
    status: normalizeStatus(brief.status),
    source: normalizeSource(brief.source),
    headline: sanitizeBriefText(brief.headline, 160),
    summary: sanitizeBriefText(brief.summary, 320),
    items,
    metrics: {
      requestCount: nonNegInt(brief.metrics?.requestCount),
      conversationCount: nonNegInt(brief.metrics?.conversationCount),
      fileCount: nonNegInt(brief.metrics?.fileCount),
      inputTokens: nonNegInt(brief.metrics?.inputTokens),
      outputTokens: nonNegInt(brief.metrics?.outputTokens),
      agents
    },
    ...(warning ? { warning } : {}),
    updatedAt: normalizeIsoTimestamp(brief.updatedAt, fallbackNowMs)
  };

  while (
    result.items.length > 0 &&
    Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_BRIEF_BYTES
  ) {
    result.items.pop();
  }

  return result;
}

export function readRemoteDailyBriefList(
  limit = MAX_LIST_ITEMS
): RemoteMethodResultMap["brief.list"] {
  const capped = Math.min(MAX_LIST_ITEMS, Math.max(1, Math.floor(Number(limit) || MAX_LIST_ITEMS)));
  const items = listDailyWorkBriefs(capped)
    .filter((entry) => LOCAL_DATE_RE.test(entry.localDate))
    .map((entry) => projectRemoteDailyBriefListItem(entry));
  while (
    items.length > 0 &&
    Buffer.byteLength(JSON.stringify({ items }), "utf8") > MAX_BRIEF_BYTES
  ) {
    items.pop();
  }
  return { items };
}

export function readRemoteDailyBrief(
  localDate?: string
): RemoteMethodResultMap["brief.get"] {
  if (localDate !== undefined && !isValidLocalDate(localDate)) {
    return { brief: null };
  }
  const brief = getDailyWorkBrief(localDate);
  if (!brief || !LOCAL_DATE_RE.test(brief.localDate)) {
    return { brief: null };
  }
  return { brief: projectRemoteDailyBriefDetail(brief) };
}

export function triggerRemoteDailyBriefGenerate(
  params: { localDate: string; force?: boolean },
  options: {
    nowMs?: () => number;
    getBrief?: typeof getDailyWorkBrief;
    startGenerate?: typeof generateDailyWorkBrief;
  } = {}
):
  | { ok: true; value: RemoteMethodResultMap["brief.generate"] }
  | { ok: false; error: { code: RemoteErrorCode; message: string; retryable: false } } {
  if (!isValidLocalDate(params.localDate)) {
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: "localDate must be a valid YYYY-MM-DD date",
        retryable: false
      }
    };
  }
  const now = (options.nowMs ?? Date.now)();
  const today = localDateKeyFromMs(now, systemTimeZone());
  if (!today || params.localDate > today) {
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: "Cannot generate a brief for a future date",
        retryable: false
      }
    };
  }

  const getBrief = options.getBrief ?? getDailyWorkBrief;
  const startGenerate = options.startGenerate ?? generateDailyWorkBrief;

  if (!params.force) {
    const existing = getBrief(params.localDate);
    if (existing && (existing.status === "ready" || existing.status === "empty")) {
      return {
        ok: true,
        value: { localDate: params.localDate, status: existing.status }
      };
    }
  }

  void startGenerate({
    localDate: params.localDate,
    force: params.force === true,
    trigger: "manual"
  }).catch(() => {
    // Generation errors are persisted onto the brief row and observed on subsequent reads.
  });

  return {
    ok: true,
    value: { localDate: params.localDate, status: "running" }
  };
}
