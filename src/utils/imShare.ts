import type { ConversationMessage } from "@/services/cli/types";

const privateLinks = /(?:freebuddy|file):\/\/[^\s<>"']+|data:[\w.+/-]+;base64,[a-zA-Z0-9+/=]+/gi;

// Local, best-effort redaction before previewing a post draft. Never serialize
// tool output, reasoning, attachments, project, or provider metadata.
export function redactIM(text: string): string {
  return text
    .replace(/(?:\x60{3,}|~{3,})[\s\S]*?(?:\x60{3,}|~{3,}|$)/g, "[code]")
    .replace(/\x60[^\x60\n]+\x60/g, "[code]")
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, "[secret]")
    .replace(privateLinks, "[link]")
    .replace(/(?:https?:\/\/)?fb\.okrd\.cn\/pair\/v1\?[^\s<>"']+/gi, "[link]")
    .replace(/\b(?:bearer|basic)\s+[\w.+/=-]+/gi, "[secret]")
    // Also match Chinese password and key labels in pasted configuration.
    .replace(/(?:\b[\w-]*(?:key|token|password|passwd|secret|authorization|cookie|credential)|\u5bc6\u7801|\u5bc6\u94a5)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "[secret]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[a-zA-Z0-9._-]{8,}/g, "[secret]")
    .replace(/\b[a-z][\w+.-]*:\/\/[^/\s@]+@/gi, "[credentials]@")
    .replace(/(?:\b[a-z]:[\\/]|\\\\|~?\/(?:Users|home|private|tmp|root|var|mnt|opt|workspace|Volumes|etc|data|srv)\/|~\/)[^\s<>"'\uff0c\u3002\uff1b]*/gi, "[path]")
    .trim();
}

export interface ActivityTitleSource {
  title?: string;
  agentName?: string;
  cwd?: string;
  titleSource?: "default" | "prompt" | "agent" | "user";
}

export function sanitizeActivityText(raw: string | undefined): string {
  const normalized = (raw ?? "").replace(/\0/g, "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const redacted = redactIM(normalized).replace(/\0/g, "").replace(/\s+/g, " ").trim();
  const meaningful = redacted.replace(/\[(?:code|secret|link|path|credentials)\]@?/g, "");
  if (!/[\p{L}\p{N}]/u.test(meaningful)) return "";
  return Array.from(redacted).slice(0, 80).join("").trim();
}

export function shareableActivityTitle(conversation?: ActivityTitleSource | null): string {
  if (!conversation) return "";
  const raw = (conversation.title ?? "").replace(/\0/g, "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  if (conversation.titleSource === "default") return "";
  if (!conversation.titleSource && conversation.agentName) {
    const tail = conversation.cwd
      ? conversation.cwd.split(/[/\\]/).filter(Boolean).slice(-1)[0]
      : undefined;
    const defaultTitle = tail ? `${conversation.agentName} · ${tail}` : conversation.agentName;
    if (raw === defaultTitle) return "";
  }
  const lower = raw.toLowerCase();
  if (
    lower.includes("[freebuddy active skills]") ||
    lower.includes("freebuddy-skills mcp") ||
    lower.includes("self-organizing delegation") ||
    /^[-\s]*delegation\s+\([^)]+\):/i.test(raw)
  ) {
    return "";
  }
  return sanitizeActivityText(raw);
}

export function shareableTurn(message: ConversationMessage): { role: "user" | "assistant"; text: string } | null {
  if (message.role === "system" || message.status === "running") return null;
  let content = message.content;
  if (message.role === "assistant") {
    try {
      const items = JSON.parse(content);
      if (!Array.isArray(items)) return null;
      content = items.filter(i => i?.kind === "text" && i.role === "assistant" && typeof i.content === "string")
        .map(i => i.content).join("\n");
    } catch {
      // A malformed stream could contain a partial tool result.
      return null;
    }
  }
  const text = redactIM(content);
  return text ? { role: message.role, text } : null;
}
