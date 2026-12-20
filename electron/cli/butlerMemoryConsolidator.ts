import { parseStoredStreamItems, plainAssistantText } from "@freebuddy/cli-stream";

import type {
  ButlerMemoryCategory,
  ButlerMemoryItem
} from "../shared/butlerDotTypes.js";
import { logMain } from "../debugLog.js";
import { BUTLERBUDDY_AGENT_ID } from "./agentProfiles.js";
import {
  listButlerMemories,
  upsertButlerMemory
} from "./butlerStore.js";
import { runAsCaller } from "./callerContext.js";
import { getConversationDigestConfig } from "./conversationDigest.js";
import {
  callProviderJson,
  resolveDigestProviders
} from "./conversationDigestLlm.js";
import { getConversation, listMessagesForIpc } from "./conversations.js";
import type { ConversationMessage } from "./conversations.js";

const DEFAULT_DEBOUNCE_MS = 4_000;
const MAX_EXCHANGE_CHARS = 2_400;
const MAX_CONSOLIDATED_ITEMS = 3;
const SECRET_LIKE_RE =
  /(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}|AIza[0-9A-Za-z_-]{20,})/;

const VALID_CATEGORIES = new Set<ButlerMemoryCategory>([
  "preference",
  "project",
  "workflow",
  "fact"
]);

const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightConversations = new Set<string>();

function stripInlineMedia(text: string): string {
  return text.replace(
    /data:[^;,\s]+;base64,[a-z0-9+/=]+/gi,
    "[inline media removed]"
  );
}

function extractMessagePlainText(message: ConversationMessage): string {
  if (message.role !== "assistant") {
    return stripInlineMedia(String(message.content ?? "")).trim();
  }
  const raw = String(message.content ?? "");
  if (!raw.trim()) return "";
  try {
    const items = parseStoredStreamItems(raw) ?? [];
    const prose = plainAssistantText(items);
    if (prose) return stripInlineMedia(prose).trim();
  } catch {
    // Fall back to raw text when not stored as stream JSON.
  }
  return stripInlineMedia(raw).trim();
}

function clipText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function parseMemoryJson(raw: string): Array<{
  category: ButlerMemoryCategory;
  title: string;
  content: string;
}> {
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
  const parsed = JSON.parse(candidate) as { memories?: unknown };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.memories)) {
    return [];
  }
  const results: Array<{
    category: ButlerMemoryCategory;
    title: string;
    content: string;
  }> = [];
  for (const entry of parsed.memories) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const content = typeof item.content === "string" ? item.content.trim() : "";
    if (!title || !content) continue;
    if (SECRET_LIKE_RE.test(title) || SECRET_LIKE_RE.test(content)) continue;
    const rawCategory =
      typeof item.category === "string" ? item.category.trim() : "fact";
    const category = VALID_CATEGORIES.has(rawCategory as ButlerMemoryCategory)
      ? (rawCategory as ButlerMemoryCategory)
      : "fact";
    results.push({ category, title, content });
    if (results.length >= MAX_CONSOLIDATED_ITEMS) break;
  }
  return results;
}

function buildConsolidationPrompts(input: {
  existingMemories: ButlerMemoryItem[];
  userText: string;
  assistantText: string;
}) {
  const existingSummary =
    input.existingMemories.length > 0
      ? input.existingMemories
          .slice(0, 25)
          .map(
            (m) =>
              `- [${m.category}] ${m.title}: ${clipText(m.content.replace(/\s+/g, " "), 160)}`
          )
          .join("\n")
      : "(none)";

  const systemPrompt = [
    "You maintain persistent cross-session memories for ButlerBuddy (a personal desktop AI butler).",
    "Extract ONLY durable, high-signal facts worth remembering in future conversations:",
    "- 'preference': user's communication/coding/workflow preferences or standing rules.",
    "- 'project': repository paths, architecture facts, recurring build/test conventions.",
    "- 'workflow': repeatable procedures, schedules, or tool choices the user relies on.",
    "- 'fact': stable personal/environment facts.",
    "STRICTLY SKIP: transient one-off requests, greetings, generic answers, temporary errors, or ANY API keys, tokens, passwords, or secrets.",
    "Skip facts already captured identically in Existing Memories; only emit an item if it is new or refines an existing memory.",
    "Return JSON only: { \"memories\": [{ \"category\": \"preference\"|\"project\"|\"workflow\"|\"fact\", \"title\": \"short title\", \"content\": \"concise 1-2 sentence rule/fact\" }] }.",
    "Return { \"memories\": [] } when nothing durable should be saved. Max 3 items."
  ].join("\n");

  const userPrompt = [
    "Existing Memories:",
    existingSummary,
    "",
    "Latest ButlerBuddy Exchange:",
    `User: ${clipText(input.userText, MAX_EXCHANGE_CHARS)}`,
    `Assistant: ${clipText(input.assistantText, MAX_EXCHANGE_CHARS)}`
  ].join("\n");

  return { systemPrompt, userPrompt };
}

export async function consolidateButlerConversationMemories(
  conversationId: string,
  options?: { fetchImpl?: typeof fetch; signal?: AbortSignal }
): Promise<ButlerMemoryItem[]> {
  const conversation = getConversation(conversationId);
  if (!conversation || conversation.agentId !== BUTLERBUDDY_AGENT_ID) {
    return [];
  }

  const run = async (): Promise<ButlerMemoryItem[]> => {
    const providers = resolveDigestProviders(getConversationDigestConfig());
    if (providers.length === 0) return [];

    const { messages } = listMessagesForIpc(conversationId, { limit: 6 });
    const latestAssistant = [...messages]
      .reverse()
      .find(
        (m) =>
          m.role === "assistant" &&
          m.status === "done" &&
          extractMessagePlainText(m).length > 0
      );
    if (!latestAssistant) return [];

    const assistantIndex = messages.indexOf(latestAssistant);
    const latestUser = messages
      .slice(0, assistantIndex)
      .reverse()
      .find((m) => m.role === "user" && extractMessagePlainText(m).length > 0);
    if (!latestUser) return [];

    const userText = extractMessagePlainText(latestUser);
    const assistantText = extractMessagePlainText(latestAssistant);
    if (!userText || !assistantText) return [];

    const existingMemories = listButlerMemories({ includeDisabled: true });
    const { systemPrompt, userPrompt } = buildConsolidationPrompts({
      existingMemories,
      userText,
      assistantText
    });

    const extracted = await callProviderJson({
      resolved: providers[0],
      systemPrompt,
      userPrompt,
      parse: parseMemoryJson,
      signal: options?.signal,
      fetchImpl: options?.fetchImpl,
      errorPrefix: "ButlerMemory"
    });

    const saved: ButlerMemoryItem[] = [];
    for (const entry of extracted) {
      saved.push(
        upsertButlerMemory({
          category: entry.category,
          title: entry.title,
          content: entry.content,
          source: "auto_digest",
          sourceConversationId: conversationId
        })
      );
    }
    return saved;
  };

  try {
    return await (conversation.ownerId
      ? runAsCaller(conversation.ownerId, run)
      : run());
  } catch (error) {
    logMain().warn("butler-memory", "auto consolidation failed", {
      conversationId,
      error: error instanceof Error ? error.message : String(error)
    });
    return [];
  }
}

export function scheduleButlerMemoryConsolidation(
  conversationId: string
): boolean {
  const conv = getConversation(conversationId);
  if (!conv || conv.archived || conv.agentId !== BUTLERBUDDY_AGENT_ID) {
    return false;
  }

  const existing = pendingTimers.get(conversationId);
  if (existing) {
    clearTimeout(existing);
    pendingTimers.delete(conversationId);
  }

  const timer = setTimeout(() => {
    pendingTimers.delete(conversationId);
    if (inFlightConversations.has(conversationId)) return;
    inFlightConversations.add(conversationId);
    void consolidateButlerConversationMemories(conversationId).finally(() => {
      inFlightConversations.delete(conversationId);
    });
  }, DEFAULT_DEBOUNCE_MS);
  timer.unref?.();
  pendingTimers.set(conversationId, timer);
  return true;
}

export function cancelButlerMemoryConsolidation(conversationId: string): void {
  const existing = pendingTimers.get(conversationId);
  if (existing) {
    clearTimeout(existing);
    pendingTimers.delete(conversationId);
  }
}
