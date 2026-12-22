import { Bot } from "lucide-react";
import { displayAgentName } from "@/config/agentDisplay";
import { AgentAvatar } from "../CLI/AgentAvatar";

const NAME_ADAPTER_PATTERNS: Array<[RegExp, string]> = [
  [/codex/i, "codex-acp"],
  [/claude/i, "claude-agent-acp"],
  [/gemini|antigravity|agy/i, "agy-acp"],
  [/opencode/i, "opencode-acp"],
  [/cursor/i, "cursor-agent-acp"],
  [/kimi/i, "kimi-acp"],
  [/qoder/i, "qoder-acp"],
  [/deepseek|dsh/i, "dsh-acp"],
  [/grok/i, "grok-acp"],
  [/cline/i, "cline-acp"],
  [/devin/i, "devin-acp"],
  [/comate/i, "comate-acp"],
  [/codebuddy/i, "codebuddy-acp"],
  [/zcode/i, "zcode-acp"],
  [/\bpi\b/i, "pi-acp"]
];

export function formatShortDate(date: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  return match ? `${Number(match[1])}/${Number(match[2])}` : date;
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return (tokens / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (tokens >= 1_000) return (tokens / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  return tokens.toLocaleString();
}

export function inferAgentAdapter(agent?: string, adapter?: string): string | undefined {
  const explicit = adapter?.trim();
  if (explicit) return explicit;
  const raw = agent?.trim();
  if (!raw) return undefined;
  for (const [pattern, inferred] of NAME_ADAPTER_PATTERNS) {
    if (pattern.test(raw)) return inferred;
  }
  return undefined;
}

export function AgentIdentityChip({
  agent,
  adapter,
  model,
  agentId,
  compact = false
}: {
  agent?: string;
  adapter?: string;
  model?: string;
  agentId?: string;
  compact?: boolean;
}) {
  const resolvedAdapter = inferAgentAdapter(agent, adapter);
  const label = agent || resolvedAdapter ? displayAgentName(agent, resolvedAdapter) : "";
  const cleanModel = model?.trim();
  if (!label && !cleanModel) return null;
  const tooltip = [label, cleanModel].filter(Boolean).join(" · ");

  return (
    <span className={"im-agent-chip" + (compact ? " is-compact" : "")} title={tooltip}>
      <AgentAvatar
        adapter={resolvedAdapter}
        agentId={agentId}
        className="im-agent-chip-avatar"
        fallback={<Bot size={compact ? 11 : 12} aria-hidden="true" />}
      />
      {label && <bdi className="im-agent-chip-name">{label}</bdi>}
      {cleanModel && (
        <>
          {label && <span className="im-agent-chip-sep" aria-hidden="true">·</span>}
          <bdi className="im-agent-chip-model">{cleanModel}</bdi>
        </>
      )}
    </span>
  );
}

export function AgentIdentityIcon({
  agent,
  adapter,
  agentId,
  className
}: {
  agent?: string;
  adapter?: string;
  agentId?: string;
  className?: string;
}) {
  const cleanAgent = agent?.trim();
  const resolvedAdapter = inferAgentAdapter(cleanAgent, adapter);
  const label = cleanAgent || resolvedAdapter ? displayAgentName(cleanAgent, resolvedAdapter) : "";
  if (!label) return null;

  return (
    <span
      className={className ? `im-agent-icon ${className}` : "im-agent-icon"}
      title={label}
      role="img"
      aria-label={label}
    >
      <AgentAvatar
        adapter={resolvedAdapter}
        agentId={agentId}
        className="im-agent-icon-avatar"
        fallback={<Bot size={11} aria-hidden="true" />}
      />
    </span>
  );
}
