import { useState } from "react";
import {
  AlertCircle, CheckCircle2, ChevronDown, ChevronUp, Circle, Eye, XCircle, Zap
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionShare, SessionTopicStatus } from "@/store/imStore";
import { formatDuration } from "@/utils/duration";
import { AgentIdentityChip, formatCompactTokens } from "./agentMeta";

function TopicStatusIcon({ status }: { status?: SessionTopicStatus }) {
  switch (status) {
    case "done":
      return <CheckCircle2 size={13} className="is-done" aria-hidden="true" />;
    case "blocked":
      return <AlertCircle size={13} className="is-blocked" aria-hidden="true" />;
    case "abandoned":
      return <XCircle size={13} className="is-abandoned" aria-hidden="true" />;
    default:
      return <Circle size={12} className="is-open" aria-hidden="true" />;
  }
}

export function SessionCard({
  session,
  peeks = 0,
  onPeek,
  preview = false
}: {
  session: SessionShare;
  peeks?: number;
  onPeek?: () => void;
  preview?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const topics = session.topics ?? [];
  const hasMore = !preview && topics.length > 2;
  const visibleTopics = preview || expanded ? topics : topics.slice(0, 2);
  const hiddenCount = Math.max(0, topics.length - 2);
  const isFast = Boolean(session.seconds && session.seconds <= 600);

  const toggleExpand = () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    onPeek?.();
  };

  const metaParts: Array<{ key: string; node: React.ReactNode }> = [];
  if (session.seconds && session.seconds > 0) {
    metaParts.push({
      key: "time",
      node: (
        <span className={isFast ? "is-fast" : undefined}>
          {isFast && <Zap size={11} aria-hidden="true" />}
          {formatDuration(session.seconds * 1000)}
        </span>
      )
    });
  }
  if (session.tokens && session.tokens > 0) {
    metaParts.push({
      key: "tokens",
      node: <span>{formatCompactTokens(session.tokens)} {t("im.session.tokens")}</span>
    });
  }
  if (session.turns && session.turns > 0) {
    metaParts.push({
      key: "turns",
      node: <span>{t("im.session.turns", { count: session.turns })}</span>
    });
  }
  if (session.files && session.files > 0) {
    metaParts.push({
      key: "files",
      node: <span>{t("im.session.files", { count: session.files })}</span>
    });
  }
  if (session.source) {
    metaParts.push({
      key: "source",
      node: <span>{t(session.source === "llm" ? "im.session.sourceLlm" : "im.session.sourceRule")}</span>
    });
  }

  return (
    <div className="im-session-card">
      <div className="im-session-head">
        <h4 className="im-session-title">{session.title}</h4>
        <AgentIdentityChip
          agent={session.agent}
          adapter={session.adapter}
          model={session.model}
        />
      </div>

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
        {visibleTopics.map((topic, idx) => (
          <li
            key={`${idx}-${topic.title}`}
            className={`im-session-topic is-${topic.status || "open"}`}
          >
            <span className="im-session-topic-index">{idx + 1}</span>
            <TopicStatusIcon status={topic.status} />
            <span className="im-session-topic-title">{topic.title}</span>
            {Boolean(topic.turns && topic.turns > 1) && (
              <span className="im-session-topic-turns">
                {t("im.session.turns", { count: topic.turns })}
              </span>
            )}
          </li>
        ))}
      </ol>

      {hasMore && !expanded && (
        <button type="button" className="im-session-curtain" onClick={toggleExpand}>
          <ChevronDown size={13} aria-hidden="true" />
          <span className="im-session-curtain-label">
            {t("im.session.curtainMore", { count: hiddenCount })}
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
              : t("im.session.topicsCount", { count: topics.length })}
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
