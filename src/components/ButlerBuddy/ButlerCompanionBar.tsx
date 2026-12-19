import { useEffect, useRef, useState } from "react";
import { Brain, Inbox, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { ButlerCompanionPanel } from "@/services/cli/types";
import { useButlerDotStore } from "@/store/butlerDotStore";
import { useConversationStore } from "@/store/conversationStore";
import { ButlerInboxPanel } from "./ButlerInboxPanel";
import { ButlerMemoryPanel } from "./ButlerMemoryPanel";
import { ButlerSkillDistillPanel } from "./ButlerSkillDistillPanel";

export function ButlerCompanionBar({
  conversationId,
  hasMessages
}: {
  conversationId: string;
  hasMessages: boolean;
}) {
  const { t } = useTranslation();
  const [activePanel, setActivePanel] = useState<ButlerCompanionPanel | null>(
    null
  );
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const inboxSummary = useButlerDotStore((s) => s.inboxSummary);
  const memoriesCount = useButlerDotStore((s) => s.memories.length);
  const ensureSubscribed = useButlerDotStore((s) => s.ensureSubscribed);
  const refreshAll = useButlerDotStore((s) => s.refreshAll);

  useEffect(() => {
    ensureSubscribed();
    void refreshAll();
  }, [ensureSubscribed, refreshAll]);

  useEffect(() => {
    if (!activePanel) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setActivePanel(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActivePanel(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activePanel]);

  const togglePanel = (panel: ButlerCompanionPanel) => {
    setActivePanel((current) => (current === panel ? null : panel));
  };

  return (
    <div className="butler-companion-wrap" ref={wrapRef}>
      <div className="butler-companion-bar" role="toolbar">
        <button
          type="button"
          className={`butler-companion-pill${activePanel === "inbox" ? " is-active" : ""}`}
          onClick={() => togglePanel("inbox")}
        >
          <Inbox size={13} aria-hidden="true" />
          <span>{t("butler.inbox.buttonLabel")}</span>
          {inboxSummary.pendingCount > 0 && (
            <span className="butler-dot-count-pill">
              {inboxSummary.pendingCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className={`butler-companion-pill${activePanel === "memory" ? " is-active" : ""}`}
          onClick={() => togglePanel("memory")}
        >
          <Brain size={13} aria-hidden="true" />
          <span>{t("butler.memory.buttonLabel")}</span>
          {memoriesCount > 0 && (
            <span className="butler-dot-count-pill is-muted">
              {memoriesCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className={`butler-companion-pill${activePanel === "distill" ? " is-active" : ""}`}
          onClick={() => togglePanel("distill")}
        >
          <Sparkles size={13} aria-hidden="true" />
          <span>{t("butler.distill.buttonLabel")}</span>
        </button>
      </div>

      {activePanel === "inbox" && (
        <div className="butler-companion-drawer">
          <ButlerInboxPanel
            onClose={() => setActivePanel(null)}
            onOpenConversation={(targetId) => {
              setActivePanel(null);
              void useConversationStore.getState().setActive(targetId);
            }}
          />
        </div>
      )}
      {activePanel === "memory" && (
        <div className="butler-companion-drawer">
          <ButlerMemoryPanel onClose={() => setActivePanel(null)} />
        </div>
      )}
      {activePanel === "distill" && (
        <div className="butler-companion-drawer">
          <ButlerSkillDistillPanel
            conversationId={conversationId}
            hasMessages={hasMessages}
            onClose={() => setActivePanel(null)}
          />
        </div>
      )}
    </div>
  );
}
