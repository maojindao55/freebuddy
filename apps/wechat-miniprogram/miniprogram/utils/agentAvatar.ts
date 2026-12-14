const localIcons = new Set([
  "bilibili", "claude", "cline", "codebuddy", "cursor", "deepseek", "devin", "gemini",
  "grok", "kimi", "openai", "opencode", "pi", "qoder", "wenxin", "zcode"
]);

const adapterIcons: Readonly<Record<string, string>> = {
  butlerbuddy: "bilibili",
  "codex-acp": "openai",
  codex: "openai",
  "claude-agent-acp": "claude",
  claude: "claude",
  "opencode-acp": "opencode",
  opencode: "opencode",
  "cursor-agent-acp": "cursor",
  cursor: "cursor",
  "kimi-acp": "kimi",
  kimi: "kimi",
  "qoder-acp": "qoder",
  qoder: "qoder",
  "comate-acp": "wenxin",
  comate: "wenxin",
  "codebuddy-acp": "codebuddy",
  codebuddy: "codebuddy",
  "grok-acp": "grok",
  grok: "grok",
  "agy-acp": "gemini",
  antigravity: "gemini",
  gemini: "gemini",
  "dsh-acp": "deepseek",
  deepseek: "deepseek",
  "zcode-acp": "zcode",
  zcode: "zcode",
  "cline-acp": "cline",
  cline: "cline",
  "devin-acp": "devin",
  devin: "devin",
  "pi-acp": "pi",
  pi: "pi"
};

export function isAgentIconKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

export function inferAgentIconKey(agentId?: string, name?: string): string | undefined {
  if (typeof agentId === "string" && agentId.length > 0) {
    const normalized = agentId.toLowerCase();
    const stripped = normalized.startsWith("cli-") ? normalized.slice(4) : normalized;
    if (Object.prototype.hasOwnProperty.call(adapterIcons, stripped)) {
      return adapterIcons[stripped];
    }
    for (const [prefix, icon] of Object.entries(adapterIcons)) {
      if (stripped.startsWith(`${prefix}-`) || stripped.startsWith(`${prefix}_`)) {
        return icon;
      }
    }
  }
  if (typeof name === "string" && name.trim().length > 0) {
    const lower = name.trim().toLowerCase();
    if (lower.includes("codex") || lower.includes("openai")) return "openai";
    if (lower.includes("claude")) return "claude";
    if (lower.includes("gemini") || lower.includes("antigravity")) return "gemini";
    if (lower.includes("cursor")) return "cursor";
    if (lower.includes("deepseek")) return "deepseek";
    if (lower.includes("kimi")) return "kimi";
    if (lower.includes("opencode")) return "opencode";
    if (lower.includes("qoder")) return "qoder";
    if (lower.includes("comate") || lower.includes("wenxin")) return "wenxin";
    if (lower.includes("codebuddy")) return "codebuddy";
    if (lower.includes("grok")) return "grok";
    if (lower.includes("cline")) return "cline";
    if (lower.includes("devin")) return "devin";
    if (lower.includes("zcode")) return "zcode";
    if (lower === "pi" || lower.startsWith("pi ")) return "pi";
  }
  return undefined;
}

export function agentAvatarSrc(iconKey: string | undefined): string {
  if (!isAgentIconKey(iconKey)) return "";
  if (localIcons.has(iconKey)) {
    return `/assets/agents/${iconKey}.png`;
  }
  return `https://registry.npmmirror.com/@lobehub/icons-static-avatar/latest/files/avatars/${iconKey}.webp`;
}
