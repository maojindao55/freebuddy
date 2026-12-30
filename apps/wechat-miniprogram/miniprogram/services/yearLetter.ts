import { pickMessage, pickTask } from "../stores/entityFields";
import type { ButlerState } from "./butlerFlow";
import { agentAvatarSrc, inferAgentIconKey } from "../utils/agentAvatar";
import type { TrackedRunStatus } from "../stores/runStore";
import type { ReadRpcApi } from "./readRpc";
import type { SavedLetter } from "./yearReviewHistory";
import { LETTER_LIMIT } from "./yearPoster";

export interface YearLetter {
  lines: string[];
  paragraphs: { start: number; indices: number[] }[];
  highlights: number[];
  checked: boolean[];
  text: string;
  length: number;
  count: number;
}

// Preserve punctuation, including closing quotes. If a sentence won't fit on
// a poster, prefer a clause boundary over cutting in the middle of a word.
function fragments(paragraph: string) {
  const parts: string[] = [];
  const sentences = paragraph.match(/.+?(?:[。！？!?]+[」』”’）】"']*|\.+[”"']*(?=\s|$)|$)/g) ?? [];
  for (const sentence of sentences) {
    const chars = Array.from(sentence.trim());
    for (let start = 0; start < chars.length;) {
      let end = Math.min(start + LETTER_LIMIT, chars.length);
      if (end < chars.length) {
        for (let i = end; i > start + 24; i--) {
          if (/[，、；：,;:\s]/.test(chars[i - 1])) { end = i; break; }
        }
      }
      const text = chars.slice(start, end).join("").trim();
      if (text) parts.push(text);
      start = end;
    }
  }
  return parts;
}

// ButlerBuddy's own icon is independent of the runtime that actually wrote the letter.
export function letterAgent(state: Pick<ButlerState, "hostId" | "agentId" | "agentName" | "runtime">, host: string, agentId: string) {
  if (state.hostId !== host || state.agentId !== agentId) return { agent: "", avatar: "" };
  const runtime = state.runtime;
  const option = runtime?.options.find(item => item.key === runtime.key);
  const agent = creditName(option?.label ?? state.agentName);
  const icon = inferAgentIconKey(option?.key ?? agentId, agent);
  const src = agentAvatarSrc(icon);
  return { agent, avatar: src.startsWith("/assets/agents/") ? src : "" };
}

export function creditName(value?: string) {
  return Array.from((value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()).slice(0, 48).join("");
}

function letterBody(source: string) {
  const body = source.replace(/\r\n?/g, "\n").trim();
  // Only strip an isolated initial lookup notice. A greeting may appear anywhere in the letter.
  return body.replace(/^(?:我|让我)?先(?:查找|查阅|检索|读取|翻阅)(?:一下)?(?:过往|历史|相关|聊天|会话)*(?:记录|片段|会话|记忆)[。…]+\n{2,}/, "");
}

export function letterPreview(source: string) {
  return letterBody(source).replace(/\*\*|\*$/g, "");
}

function readLetter(source: string): YearLetter | null {
  const lines: string[] = [];
  const paragraphs: YearLetter["paragraphs"] = [];
  const marked: number[] = [];
  const candidates: number[] = [];
  for (const para of letterBody(source).split("\n")) {
    const emphasis = new Set<string>();
    const plain = para.trim().replace(/^#{1,6}\s+|^>\s*/, "").replace(/\*\*(.+?)\*\*/g, (_, phrase: string) => {
      emphasis.add(phrase.trim());
      return phrase;
    });
    const indices: number[] = [];
    for (const text of fragments(plain)) {
      const index = lines.push(text) - 1;
      indices.push(index);
      if (/^(——|你的 FreeBuddy)/.test(text)) continue;
      if (emphasis.has(text) || emphasis.has(text.replace(/[。！？!?]$/, ""))) {
        marked.push(index);
      } else if (text.length >= 10 && text.length <= 52 && /[。！？!?.」”]$/.test(text)) {
        candidates.push(index);
      }
    }
    if (indices.length) paragraphs.push({ start: indices[0], indices });
  }
  if (!lines.length) return null;
  // No generated substitutes or example copy. Suggestions and full text
  // point at the same indices so a sentence can be toggled in either place.
  const highlights: number[] = [];
  for (const index of marked.length ? marked : candidates) {
    if (!highlights.some(other => lines[other] === lines[index])) highlights.push(index);
    if (highlights.length === 3) break;
  }
  return { lines, paragraphs, highlights, checked: lines.map(() => false), text: "", count: 0, length: 0 };
}

// A reconnect can lose the live run. Message rows are saved mid-stream, so
// confirm the matching desktop task finished before reading the final text.
export async function recoverLetterStatus(reads: Pick<ReadRpcApi, "listTasks">, conversationId: string,
  runId: string): Promise<TrackedRunStatus | undefined> {
  const page = await reads.listTasks({ limit: 100 }).catch(() => null);
  if (!page?.ok || !Array.isArray(page.value?.items)) return;
  for (const item of page.value.items) {
    const task = pickTask(item);
    if (task?.taskId !== runId || task.conversationId !== conversationId) continue;
    if (task.status === "completed") return "finished";
    if (task.status === "cancelled") return "stopped";
    if (task.status === "failed") return "failed";
    return "running";
  }
  return undefined;
}

export function letterFromReply(items: unknown[], conversationId: string, runId: string,
  status: TrackedRunStatus | undefined): YearLetter | "incomplete" | null {
  if (!conversationId || !runId || status !== "finished") return null;
  for (const item of items) {
    const message = pickMessage(item);
    if (!message || message.role !== "assistant" || message.conversationId !== conversationId ||
      message.runId !== runId) continue;
    if (message.truncated || /^Error:\s/m.test(message.content)) return "incomplete";
    return readLetter(message.content);
  }
  return null;
}

// A completed letter may have been followed by other turns in the same conversation.
// The original run is no longer in the live run store after a cold start.
export async function readSavedLetter(
  reads: Pick<ReadRpcApi, "listMessages">, { id, runId }: SavedLetter, active: () => boolean
) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  while (active()) {
    const page = await reads.listMessages(id, { limit: 50, cursor }).catch(() => null);
    if (!active()) return null;
    if (!page?.ok || !Array.isArray(page.value?.items)) return "unavailable";
    const reply = letterFromReply(page.value.items, id, runId, "finished");
    if (reply || !page.value.nextCursor) return reply;
    cursor = page.value.nextCursor;
    if (typeof cursor !== "string" || seen.has(cursor)) return "unavailable";
    seen.add(cursor);
  }
  return null;
}

export function toggleLetterQuote(letter: YearLetter, index: number): YearLetter {
  if (!Number.isInteger(index) || !letter.lines[index]) return letter;
  const checked = letter.checked.slice();
  checked[index] = !checked[index];
  const picked = letter.lines.filter((_, i) => checked[i]);
  const text = picked.join(" ");
  return { ...letter, checked, text, count: picked.length, length: Array.from(text).length };
}
