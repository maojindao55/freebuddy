import { useState, type ReactNode } from "react";
import {
  AlertCircle, CalendarDays, CheckCircle2, ChevronDown, ChevronUp, Circle, Eye
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { BriefItemKind, BriefShare } from "@/store/imStore";
import {
  AgentIdentityChip, AgentIdentityIcon, formatCompactTokens, formatShortDate
} from "./agentMeta";

function BriefStatusIcon({ kind }: { kind?: BriefItemKind }) {
  switch (kind) {
    case "done":
      return <CheckCircle2 size={13} className="is-done" aria-hidden="true" />;
    case "blocked":
      return <AlertCircle size={13} className="is-blocked" aria-hidden="true" />;
    default:
      return <Circle size={12} className="is-open" aria-hidden="true" />;
  }
}

export function BriefCard({
  brief,
  peeks = 0,
  onPeek,
  preview = false
}: {
  brief: BriefShare;
  peeks?: number;
  onPeek?: () => void;
  preview?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const items = brief.items ?? [];
  const agents = (brief.agents ?? []).slice(0, 3);
  const agentAdapters = new Map<string, string>();
  for (const agent of brief.agents ?? []) {
    const key = agent.name?.trim().toLowerCase();
    if (key && agent.adapter) {
      agentAdapters.set(key, agent.adapter);
    }
  }
  const hasMore = !preview && items.length > 2;
  const visibleItems = preview || expanded ? items : items.slice(0, 2);
  const hiddenCount = Math.max(0, items.length - 2);

  const toggleExpand = () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    onPeek?.();
  };

  const metaParts: Array<{ key: string; node: ReactNode }> = [];
  if (brief.runs && brief.runs > 0) {
    metaParts.push({ key: "runs", node: <span>{t("im.brief.runs", { count: brief.runs })}</span> });
  }
  if (brief.conversations && brief.conversations > 0) {
    metaParts.push({ key: "convs", node: <span>{t("im.brief.conversations", { count: brief.conversations })}</span> });
  }
  if (brief.files && brief.files > 0) {
    metaParts.push({ key: "files", node: <span>{t("im.brief.files", { count: brief.files })}</span> });
  }
  if (brief.tokens && brief.tokens > 0) {
    metaParts.push({
      key: "tokens",
      node: <span>{formatCompactTokens(brief.tokens)} {t("im.brief.tokens")}</span>
    });
  }
  if (brief.source) {
    metaParts.push({
      key: "source",
      node: <span>{t(brief.source === "llm" ? "im.session.sourceLlm" : "im.session.sourceRule")}</span>
    });
  }

  return (
    <div className="im-session-card im-brief-card">
      <div className="im-session-head">
        <div className="im-brief-title-wrap">
          <span className="im-brief-date">
            <CalendarDays size={12} aria-hidden="true" />
            {formatShortDate(brief.date)}
          </span>
          <h4 className="im-session-title">{brief.headline}</h4>
        </div>
        {agents.length > 0 && (
          <div className="im-brief-agents">
            {agents.map((a, idx) => (
              <AgentIdentityChip
                key={`${a.name}-${idx}`}
                agent={a.name}
                adapter={a.adapter}
                compact
              />
            ))}
          </div>
        )}
      </div>

      {brief.summary && brief.summary !== brief.headline && (
        <p className="im-brief-summary">{brief.summary}</p>
      )}

      {metaParts.length > 0 && (
        <div className="im-session-meta-line">
          {metaParts.map((part, idx) => (
            <span key={part.key} className="im-session-meta-item">
              {idx > 0 && <span className="im-session-dot-sep" aria-hidden="true">·</span>}
              {part.node}
            </span>
          ))}
        </div>
      )}

      <ol className="im-session-topics">
        {visibleItems.map((item, idx) => (
          <li
            key={`${idx}-${item.title}`}
            className={`im-session-topic is-${item.kind === "done" ? "done" : item.kind === "blocked" ? "blocked" : "open"}`}
          >
            <span className="im-session-topic-index">{idx + 1}</span>
            <BriefStatusIcon kind={item.kind} />
            <span className="im-session-topic-title">{item.title}</span>
            {item.agent && (
              <AgentIdentityIcon
                agent={item.agent}
                adapter={agentAdapters.get(item.agent.trim().toLowerCase())}
              />
            )}
          </li>
        ))}
      </ol>

      {hasMore && !expanded && (
        <button type="button" className="im-session-curtain" onClick={toggleExpand}>
          <ChevronDown size={13} aria-hidden="true" />
          <span className="im-session-curtain-label">
            {t("im.brief.curtainMore", { count: hiddenCount })}
          </span>
          {peeks > 0 && (
            <span className="im-session-peeks">{t("im.peek.peekCount", { count: peeks })}</span>
          )}
        </button>
      )}

      {hasMore && expanded && (
        <div className="im-session-actions">
          <span className="im-session-revealed">
            <Eye size={12} aria-hidden="true" />
            {peeks > 0
              ? t("im.peek.peekCount", { count: peeks })
              : t("im.brief.itemsCount", { selected: items.length, total: items.length })}
          </span>
          <button type="button" className="im-session-collapse" onClick={() => setExpanded(false)}>
            <ChevronUp size={13} aria-hidden="true" />
            {t("im.peek.collapse")}
          </button>
        </div>
      )}
    </div>
  );
}
