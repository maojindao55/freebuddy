/**
 * Version comparison for cached entities.
 *
 * The host is authoritative and every cache entry carries an `updatedAt` (or, for messages,
 * `createdAt`). Without this guard a slow page response could land after a fresh event and
 * silently roll the UI back — the classic "stale write wins" bug.
 *
 * Timestamps are RFC3339 UTC with a trailing `Z`, so lexical comparison is chronological.
 * Entities without a usable timestamp have no versioning channel, so the newest arrival wins.
 */

export function isNewerTimestamp(candidate: string | undefined, current: string | undefined): boolean {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return false;
  }
  if (typeof current !== "string" || current.length === 0) {
    return true;
  }
  return candidate > current;
}

/** Total order used for message rendering: `createdAt`, then id for stability. */
export function compareMessagesByCreation(
  left: { createdAt?: string; messageId: string },
  right: { createdAt?: string; messageId: string }
): number {
  const leftAt = typeof left.createdAt === "string" ? left.createdAt : "";
  const rightAt = typeof right.createdAt === "string" ? right.createdAt : "";
  if (leftAt !== rightAt) {
    return leftAt < rightAt ? -1 : 1;
  }
  return left.messageId < right.messageId ? -1 : left.messageId > right.messageId ? 1 : 0;
}

export function conversationActivityTimestamp(item: {
  readonly lastMessageAt?: string;
  readonly updatedAt?: string;
}): string {
  if (typeof item.lastMessageAt === "string" && item.lastMessageAt.length > 0) {
    return item.lastMessageAt;
  }
  return typeof item.updatedAt === "string" ? item.updatedAt : "";
}

/** Total order for conversation rows: latest activity (`lastMessageAt ?? updatedAt`) first, then id. */
export function compareConversationsByActivity(
  left: { readonly conversationId: string; readonly lastMessageAt?: string; readonly updatedAt?: string },
  right: { readonly conversationId: string; readonly lastMessageAt?: string; readonly updatedAt?: string }
): number {
  const leftAt = conversationActivityTimestamp(left);
  const rightAt = conversationActivityTimestamp(right);
  const leftParsed = Date.parse(leftAt);
  const rightParsed = Date.parse(rightAt);
  const leftTs = Number.isFinite(leftParsed) ? leftParsed : 0;
  const rightTs = Number.isFinite(rightParsed) ? rightParsed : 0;
  if (leftTs !== rightTs) {
    return rightTs - leftTs;
  }
  if (leftAt !== rightAt) {
    return leftAt > rightAt ? -1 : 1;
  }
  return left.conversationId < right.conversationId ? -1 : left.conversationId > right.conversationId ? 1 : 0;
}
