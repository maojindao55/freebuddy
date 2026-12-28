import Database from "better-sqlite3";
import { setImmediate as yieldToDesktop } from "node:timers/promises";
import { isTimestamp, type ConversationYearSummary, type RemoteMethodParamsMap } from "@freebuddy/protocol/remote";
import { getCallerUserId, isCallerAdmin } from "../cli/callerContext.js";
import { getDb } from "../cli/db.js";
import { agentFamily, YearAgentActivity } from "./yearAgentStats.js";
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

type Reply = {
  rowId: number;
  at: string;
  task: string | null;
  status: string;
  author: string | null;
  adapter: string | null;
  partnerId: string;
};

export async function readYearSummary(params: YearParams): Promise<ConversationYearSummary> {
  const source = getDb();
  if (source.memory) return collect(source, params);
  // Model metadata lives in the original reply streams. Use a separate WAL
  // snapshot so we can yield without holding the app's connection or mixing in
  // new messages while unpacking a large year.
  const db = new Database(source.name, { readonly: true, fileMustExist: true });
  try {
    db.exec("BEGIN");
    return await collect(db, params);
  } finally {
    db.close();
  }
}

async function collect(db: Database.Database, { year, asOf, timeZone }: YearParams): Promise<ConversationYearSummary> {
  let nextYield = performance.now() + 12;
  async function pause() {
    await yieldToDesktop();
    nextYield = performance.now() + 12;
  }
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
    SELECT m.rowid AS rowId, m.created_at AS at, m.task_id AS task, m.status,
           COALESCE(NULLIF(m.agent_id, ''), t.agent_id) AS author,
           COALESCE(o.base_adapter, NULLIF(m.adapter, ''), t.adapter) AS adapter,
           COALESCE(m.agent_id, c.agent_id) AS partnerId
    FROM conversations c JOIN conversation_messages m ON m.conversation_id = c.id
    LEFT JOIN cli_tasks t ON t.id = m.task_id
    LEFT JOIN cli_executor_overrides o ON o.id = COALESCE(NULLIF(m.adapter, ''), t.adapter)
    WHERE c.id = ? AND m.role = 'assistant' AND m.created_at BETWEEN ? AND ?
    ORDER BY m.created_at, m.rowid
  `);
  const content = db.prepare("SELECT content FROM conversation_messages WHERE rowid = ?").pluck();

  const counts = new Map<number, number>();
  const early = new Set<number>();
  const months = Array<number>(12).fill(0);
  const conversations = new Set<string>();
  const partners = new Set<string>();
  let messages = 0;
  for (const row of users.iterate({ from, until, owner }) as Iterable<{ id: string; at: string }>) {
    if (!db.memory && performance.now() >= nextYield) await pause();
    const date = localDate(row.at);
    if (!date) continue;
    conversations.add(row.id);
    messages++;
    if (!counts.has(date.key)) months[date.month]++;
    counts.set(date.key, (counts.get(date.key) ?? 0) + 1);
    if (date.hour < 6) early.add(date.key);
  }

  const activity = new YearAgentActivity();
  for (const id of conversations) {
    for (const row of replies.iterate(id, from, until) as Iterable<Reply>) {
      if (!db.memory && performance.now() >= nextYield) await pause();
      const date = localDate(row.at);
      if (!date) continue;
      let stored: string | undefined;
      const stream = () => stored ??= content.get(row.rowId) as string;
      // Keep the existing visible-reply counter for the inscription and older clients.
      const partner = agentFamily(row.partnerId);
      if (partner && !partners.has(partner) && projectMessageContent("assistant", stream()).content.trim()) {
        partners.add(partner);
      }
      // Author and model must belong to the original task. Reassigning a
      // conversation later must not move its history to the current Agent.
      if (row.status !== "done" || !row.task || row.author === "cli-onboarding-guide") continue;
      const agent = agentFamily(row.author ?? "") ?? agentFamily(row.adapter ?? "");
      if (agent && agent !== "butlerbuddy") activity.add(id, row.task, agent, date.month, stream);
    }
  }
  const agentStats = activity.summary();
  let longestStreak = 0, streak = 0, previous = -1;
  for (const day of [...counts.keys()].sort((a, b) => a - b)) {
    streak = day === previous + 1 ? streak + 1 : 1;
    longestStreak = Math.max(longestStreak, streak);
    previous = day;
  }
  return {
    messages, conversations: conversations.size, days: counts.size, months,
    longestStreak, earlyDays: early.size, peakCount: Math.max(0, ...counts.values()), partners: partners.size,
    ...(agentStats ? { agentStats } : {})
  };
}
