import type { ConversationMessage } from "@/services/cli/types";
import type { Excerpt } from "@/store/imStore";

const privateLinks = /(?:freebuddy|file):\/\/[^\s<>"']+|data:[\w.+/-]+;base64,[a-zA-Z0-9+/=]+/gi;

// Local, best-effort redaction before selection. Never serialize the source
// record, tool output, reasoning, attachments, project, or provider metadata.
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

export function shareableTurn(message: ConversationMessage): Excerpt["turns"][number] | null {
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

export function excerptText(share: Excerpt) {
  return [share.title + " \xb7 " + share.agent, ...share.turns.map(t => "[" + t.role + "]\n" + t.text)].join("\n\n");
}

export function forkDraft(share: Excerpt, notice: string) {
  const quoted = excerptText(share).replace(privateLinks, "[link]").replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
  return notice + "\n\n" + quoted.split(/\r\n?|\n/).map(line => "> " + line).join("\n") + "\n\n";
}
