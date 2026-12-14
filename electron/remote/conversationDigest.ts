import {
  MAX_FRAME_BYTES,
  type ConversationDigestSource,
  type ConversationDigestStatus,
  type ConversationDigestTopic,
  type ConversationTopicStatus,
  type RemoteMethodResultMap
} from "@freebuddy/protocol/remote";
import { getConversationDigest } from "../cli/conversationDigest.js";
import type { ConversationDigest } from "../shared/conversationDigestTypes.js";
import { sanitizeRemoteText } from "./snapshotService.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const MAX_DIGEST_TOPICS = 50;
const MAX_FILES_PER_TOPIC = 8;
const MAX_DIGEST_BYTES = MAX_FRAME_BYTES - 8_192;

const VALID_DIGEST_STATUSES = new Set<ConversationDigestStatus>([
  "idle",
  "queued",
  "running",
  "ready",
  "error"
]);
const VALID_DIGEST_SOURCES = new Set<ConversationDigestSource>(["rule", "llm"]);
const VALID_TOPIC_STATUSES = new Set<ConversationTopicStatus>([
  "open",
  "done",
  "blocked",
  "abandoned"
]);

function clampChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return chars.slice(0, maxChars).join("");
}

function sanitizeDigestString(raw: unknown, maxChars: number): string {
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

function projectTopicBasenames(files: unknown): string[] {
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
    if (result.length >= MAX_FILES_PER_TOPIC) break;
  }
  return result;
}

function normalizeDigestStatus(value: unknown): ConversationDigestStatus {
  return typeof value === "string" && VALID_DIGEST_STATUSES.has(value as ConversationDigestStatus)
    ? (value as ConversationDigestStatus)
    : "idle";
}

function normalizeDigestSource(value: unknown): ConversationDigestSource {
  return typeof value === "string" && VALID_DIGEST_SOURCES.has(value as ConversationDigestSource)
    ? (value as ConversationDigestSource)
    : "rule";
}

function normalizeTopicStatus(value: unknown): ConversationTopicStatus {
  return typeof value === "string" && VALID_TOPIC_STATUSES.has(value as ConversationTopicStatus)
    ? (value as ConversationTopicStatus)
    : "open";
}

function clampTurnCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 1;
  return Math.max(1, Math.min(999, Math.floor(num)));
}

function mapDigestError(error: unknown): string | undefined {
  if (typeof error !== "string") return undefined;
  const trimmed = error.trim();
  if (!trimmed) return undefined;
  return trimmed === "no_provider" ? "no_provider" : "digest_failed";
}

/**
 * Projects a desktop `ConversationDigest` into the bounded, privacy-redacted
 * `conversation.digest` wire shape.
 */
export function projectRemoteConversationDigest(
  digest: ConversationDigest,
  fallbackNowMs = Date.now()
): RemoteMethodResultMap["conversation.digest"] {
  const validTopics: ConversationDigestTopic[] = [];

  for (const topic of digest.topics ?? []) {
    if (
      !ID_RE.test(topic.id) ||
      !ID_RE.test(topic.startMessageId) ||
      !ID_RE.test(topic.endMessageId)
    ) {
      continue;
    }
    const title = sanitizeDigestString(topic.title, 160) || "未命名需求";
    const summary = sanitizeDigestString(topic.summary, 480);
    validTopics.push({
      topicId: topic.id,
      title,
      summary,
      status: normalizeTopicStatus(topic.status),
      source: normalizeDigestSource(topic.source),
      startMessageId: topic.startMessageId,
      endMessageId: topic.endMessageId,
      turnCount: clampTurnCount(topic.turnCount),
      files: projectTopicBasenames(topic.files),
      updatedAt: normalizeIsoTimestamp(topic.updatedAt, fallbackNowMs)
    });
  }

  const topicCount = Math.min(500, validTopics.length);
  const topics =
    validTopics.length > MAX_DIGEST_TOPICS
      ? validTopics.slice(-MAX_DIGEST_TOPICS)
      : validTopics;

  const overallSummary = sanitizeDigestString(digest.overallSummary, 320);
  const error = mapDigestError(digest.error);

  const result: RemoteMethodResultMap["conversation.digest"] = {
    conversationId: digest.conversationId,
    ...(overallSummary ? { overallSummary } : {}),
    source: normalizeDigestSource(digest.source),
    status: normalizeDigestStatus(digest.status),
    topicCount,
    topics,
    ...(error ? { error } : {}),
    updatedAt: normalizeIsoTimestamp(digest.updatedAt, fallbackNowMs)
  };

  while (
    result.topics.length > 0 &&
    Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_DIGEST_BYTES
  ) {
    result.topics.shift();
  }

  return result;
}

/**
 * Reads and projects the conversation digest for remote inspection under the
 * caller's local owner context. Returns `undefined` when the conversation is missing.
 */
export function readRemoteConversationDigest(
  conversationId: string
): RemoteMethodResultMap["conversation.digest"] | undefined {
  if (!ID_RE.test(conversationId)) return undefined;
  const digest = getConversationDigest(conversationId);
  if (!digest || !ID_RE.test(digest.conversationId)) return undefined;
  return projectRemoteConversationDigest(digest);
}
