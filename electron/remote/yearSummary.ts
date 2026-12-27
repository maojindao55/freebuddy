import { isTimestamp, type ConversationYearSummary, type RemoteMethodParamsMap } from "@freebuddy/protocol/remote";
import { getCallerUserId, isCallerAdmin } from "../cli/callerContext.js";
import { getDb } from "../cli/db.js";
import { projectMessageContent } from "./snapshotService.js";

type YearParams = RemoteMethodParamsMap["conversation.yearSummary"];
const DAY = 86_400_000;

export function validYearParams(params: Record<string, unknown>): params is YearParams {
  const { year, asOf, timeZone } = params;
  if (typeof year !== "number" || !Number.isInteger(year) || year < 2000 || year > 2100 ||
      !isTimestamp(asOf) || !Number.isFinite(Date.parse(asOf)) ||
      typeof timeZone !== "string" || !timeZone || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
}

// Count recognizable AI families once, including legacy and profile-specific IDs.
// Custom display names and unrecognized IDs do not identify a partner.
function partnerFamily(id: string): string | undefined {
  const name = id.toLowerCase().replace(/^cli-/, "");
  if (/^agy-acp(?:[-_]|$)/.test(name)) return "antigravity";
  if (/^dsh-acp(?:[-_]|$)/.test(name)) return "deepseek";
  return /^(butlerbuddy|codex|claude|opencode|cursor|kimi|qoder|comate|codebuddy|grok|antigravity|gemini|deepseek|zcode|cline|devin|pi)(?:[-_]|$)/.exec(name)?.[1];
}

export function readYearSummary({ year, asOf, timeZone }: YearParams): ConversationYearSummary {
  const db = getDb();
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23"
  });
  function localDate(timestamp: string) {
    let y = 0, month = 0, day = 0, hour = 0;
    for (const part of format.formatToParts(Date.parse(timestamp))) {
      if (part.type === "year") y = Number(part.value);
      if (part.type === "month") month = Number(part.value);
      if (part.type === "day") day = Number(part.value);
      if (part.type === "hour") hour = Number(part.value);
    }
    // A calendar ordinal, not elapsed hours between local midnights (DST).
    return y === year ? { month: month - 1, key: Date.UTC(y, month - 1, day) / DAY, hour } : null;
  }

  // Narrow the indexed UTC scan first. Keep a day of padding on each side
  // for every device time zone, then apply the exact local calendar boundary.
  const from = new Date(Date.UTC(year, 0, 1) - DAY).toISOString();
  const until = new Date(Math.min(Date.parse(asOf), Date.UTC(year + 1, 0, 1) + DAY)).toISOString();
  const owner = isCallerAdmin() ? null : getCallerUserId();
  const users = db.prepare(`
    SELECT c.id, m.created_at AS at
    FROM conversations c JOIN conversation_messages m ON m.conversation_id = c.id
    WHERE c.archived = 0 AND (@owner IS NULL OR c.owner_id = @owner)
      AND m.role = 'user' AND m.created_at BETWEEN @from AND @until
  `);
  const replies = db.prepare(`
    SELECT m.rowid AS rowId, m.created_at AS at, COALESCE(m.agent_id, c.agent_id) AS agentId
    FROM conversations c JOIN conversation_messages m ON m.conversation_id = c.id
    WHERE c.id = ? AND m.role = 'assistant' AND m.created_at BETWEEN ? AND ?
  `);
  const content = db.prepare("SELECT content FROM conversation_messages WHERE rowid = ?").pluck();

  return db.transaction(() => {
    const counts = new Map<number, number>();
    const early = new Set<number>();
    const months = Array<number>(12).fill(0);
    const conversations = new Set<string>();
    const partners = new Set<string>();
    let messages = 0;
    for (const row of users.iterate({ from, until, owner }) as Iterable<{ id: string; at: string }>) {
      const date = localDate(row.at);
      if (!date) continue;
      conversations.add(row.id);
      messages++;
      if (!counts.has(date.key)) months[date.month]++;
      counts.set(date.key, (counts.get(date.key) ?? 0) + 1);
      if (date.hour < 6) early.add(date.key);
    }

    // Inspect text only for a possible first reply from a new family, and
    // only in conversations with user activity in the selected year.
    for (const id of conversations) {
      const rows = replies.iterate(id, from, until) as Iterable<{ rowId: number; at: string; agentId: string }>;
      for (const row of rows) {
        const family = partnerFamily(row.agentId);
        if (!family || partners.has(family) || !localDate(row.at)) continue;
        const text = projectMessageContent("assistant", content.get(row.rowId) as string).content;
        if (text.trim()) partners.add(family);
      }
    }
    let longestStreak = 0, streak = 0, previous = -1;
    for (const day of [...counts.keys()].sort((a, b) => a - b)) {
      streak = day === previous + 1 ? streak + 1 : 1;
      longestStreak = Math.max(longestStreak, streak);
      previous = day;
    }
    return {
      messages, conversations: conversations.size, days: counts.size, months,
      longestStreak, earlyDays: early.size, peakCount: Math.max(0, ...counts.values()), partners: partners.size
    };
  })();
}
