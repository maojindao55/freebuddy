import type { CliStreamItem } from "@freebuddy/cli-stream";
import type { Conversation, ConversationMessage, ConversationTitleSource } from "../cli/conversations.js";

export function buildConversationTitle(input: {
  prompt?: string;
  attachmentName?: string;
  fallback: string;
  maxLength?: number;
}): string {
  const maxLength = input.maxLength ?? 80;
  const source =
    normalizeTitleText(input.prompt) ||
    normalizeTitleText(input.attachmentName) ||
    normalizeTitleText(input.fallback) ||
    "New chat";
  return Array.from(source).slice(0, maxLength).join("");
}

export function normalizeTitleText(value: string | undefined): string {
  return value?.replace(/\s+/g, " ").trim() ?? "";
}

export function isInternalSkillAnnouncementTitle(
  title: string | undefined
): boolean {
  const normalized = normalizeTitleText(title);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  if (lower.includes("[freebuddy active skills]")) return true;
  if (lower.includes("freebuddy-skills mcp")) return true;
  if (lower.includes("self-organizing delegation")) return true;
  return /^[-\s]*delegation\s+\([^)]+\):/i.test(normalized);
}

export function defaultTitleForConversation(
  conversation: Pick<Conversation, "agentName" | "cwd">
): string {
  const tail = conversation.cwd
    ? conversation.cwd.split(/[/\\]/).filter(Boolean).slice(-1)[0]
    : undefined;
  return tail ? `${conversation.agentName} · ${tail}` : conversation.agentName;
}

export type ConversationForTitleSource = Pick<
  Conversation,
  "title" | "agentName" | "cwd" | "titleSource"
>;

export function inferConversationTitleSource(
  conversation: ConversationForTitleSource
): ConversationTitleSource {
  if (conversation.titleSource) return conversation.titleSource;
  if (!conversation.agentName) return "prompt";
  const defaultTitle = defaultTitleForConversation({
    agentName: conversation.agentName,
    cwd: conversation.cwd
  });
  return conversation.title === defaultTitle ? "default" : "prompt";
}

export function shouldApplyAgentSessionTitle(
  conversation: ConversationForTitleSource,
  messagesOrTitle:
    | Pick<ConversationMessage, "workflowRunId">[]
    | string
    | undefined,
  maybeTitle?: string
): boolean {
  const messages = Array.isArray(messagesOrTitle) ? messagesOrTitle : [];
  const title = normalizeTitleText(
    Array.isArray(messagesOrTitle) ? maybeTitle : messagesOrTitle
  );
  if (!title || conversation.title === title) return false;
  if (isInternalSkillAnnouncementTitle(title)) return false;
  if (messages.some((message) => Boolean(message.workflowRunId))) return false;
  const source = inferConversationTitleSource(conversation);
  return source === "default" || source === "prompt";
}

export function sessionTitleFromItems(items: readonly CliStreamItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (
      item.kind === "session" &&
      typeof item.title === "string" &&
      item.title.trim().length > 0
    ) {
      return item.title.trim();
    }
  }
  return undefined;
}
