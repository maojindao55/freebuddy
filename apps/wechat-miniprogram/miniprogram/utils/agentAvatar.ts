const localIcons = new Set([
  "bilibili", "claude", "cline", "codebuddy", "cursor", "deepseek", "devin", "gemini",
  "grok", "kimi", "openai", "opencode", "pi", "qoder", "wenxin", "zcode"
]);

export function isAgentIconKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

export function agentAvatarSrc(iconKey: string | undefined): string {
  if (!isAgentIconKey(iconKey)) return "";
  if (localIcons.has(iconKey)) {
    return `/assets/agents/${iconKey}.png`;
  }
  return `https://registry.npmmirror.com/@lobehub/icons-static-avatar/latest/files/avatars/${iconKey}.webp`;
}
