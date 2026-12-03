const legacyNames: Record<string, string> = {
  "Codex ACP": "Codex",
  "Codex Legacy": "Codex",
  "Claude Agent ACP": "ClaudeCode",
  "Claude Code Legacy": "ClaudeCode",
  "OpenCode ACP": "OpenCode",
  "OpenCode Legacy": "OpenCode"
};

export function resolveAgentDisplayName(name?: string, adapterLabel?: string): string {
  if (name) {
    return Object.hasOwn(legacyNames, name) ? legacyNames[name] : name.replace(/\s+(ACP|Legacy)\b/g, "");
  }
  return adapterLabel ?? "Agent";
}

const defaultAgentIcons: Record<string, string> = {
  "codex-acp": "OpenAI",
  codex: "OpenAI",
  "claude-agent-acp": "Claude",
  claude: "Claude",
  "opencode-acp": "OpenCode",
  opencode: "OpenCode",
  "cursor-agent-acp": "Cursor",
  "kimi-acp": "Kimi",
  "qoder-acp": "Qoder",
  // Use the ERNIE brand-family icon for Comate.
  "comate-acp": "Wenxin",
  "codebuddy-acp": "CodeBuddy",
  "grok-acp": "Grok",
  "agy-acp": "Gemini",
  "dsh-acp": "DeepSeek",
  "zcode-acp": "ZCode",
  "cline-acp": "Cline",
  "devin-acp": "Devin",
  "pi-acp": "Pi",
  pi: "Pi"
};

const LOBEHUB_AVATAR_PREFIX = "lobehub:";

export function isLobehubAvatar(value?: string | null): boolean {
  return !!value?.startsWith(LOBEHUB_AVATAR_PREFIX);
}

export function encodeLobehubAvatar(iconId: string): string {
  return `${LOBEHUB_AVATAR_PREFIX}${iconId}`;
}

export function parseLobehubAvatar(value?: string | null): string | null {
  return value?.startsWith(LOBEHUB_AVATAR_PREFIX) ? value.slice(LOBEHUB_AVATAR_PREFIX.length) || null : null;
}

export function getAgentIconId(adapter?: string, overrideIcon?: string): string | null {
  if (overrideIcon) return parseLobehubAvatar(overrideIcon) ?? overrideIcon;
  return adapter && Object.hasOwn(defaultAgentIcons, adapter) ? defaultAgentIcons[adapter] : null;
}
