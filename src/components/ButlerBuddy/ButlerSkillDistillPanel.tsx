import { useCallback, useEffect, useState } from "react";
import { Check, RefreshCw, Sparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useButlerDotStore } from "@/store/butlerDotStore";

export function ButlerSkillDistillPanel({
  conversationId,
  hasMessages = true,
  onClose,
  onSaved,
  compact = false
}: {
  conversationId?: string;
  hasMessages?: boolean;
  onClose?: () => void;
  onSaved?: (skillName: string) => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const draftSkill = useButlerDotStore((s) => s.draftSkill);
  const saveSkill = useButlerDotStore((s) => s.saveSkill);

  const [hint, setHint] = useState("");
  const [markdown, setMarkdown] = useState("");
  const [source, setSource] = useState<"llm" | "heuristic" | null>(null);
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedName, setSavedName] = useState<string | null>(null);
  const [error, setError] = useState("");

  const generateDraft = useCallback(
    async (nextHint?: string) => {
      if (!conversationId || !hasMessages) return;
      setGenerating(true);
      setError("");
      setSavedName(null);
      try {
        const draft = await draftSkill({
          conversationId,
          hint: nextHint?.trim() || undefined
        });
        if (draft) {
          setMarkdown(draft.markdown);
          setSource(draft.source);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setGenerating(false);
      }
    },
    [conversationId, draftSkill, hasMessages]
  );

  useEffect(() => {
    void generateDraft();
  }, [generateDraft]);

  const handleSave = async () => {
    if (!markdown.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = await saveSkill({
        markdown,
        attachToButler: true,
        conversationId
      });
      if (saved) {
        setSavedName(saved.name);
        onSaved?.(saved.name);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={`butler-dot-drawer${compact ? " is-compact" : ""}`}>
      <div className="butler-dot-drawer-header">
        <div className="butler-dot-drawer-title">
          <Sparkles size={14} aria-hidden="true" />
          <span>{t("butler.distill.title")}</span>
          {source && (
            <span
              className={`butler-dot-tag ${source === "llm" ? "is-brand" : "is-neutral"}`}
            >
              {source === "llm"
                ? t("butler.distill.sourceLlm")
                : t("butler.distill.sourceHeuristic")}
            </span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            className="butler-dot-icon-btn"
            aria-label={t("butler.closeAria")}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        )}
      </div>

      <div className="butler-dot-drawer-body butler-distill-panel">
        <p className="butler-distill-subtitle">{t("butler.distill.subtitle")}</p>

        {!conversationId ? (
          <div className="butler-dot-empty">
            <p>{t("butler.distill.noConversation")}</p>
          </div>
        ) : !hasMessages ? (
          <div className="butler-dot-empty">
            <p>{t("butler.distill.emptyConversationHint")}</p>
          </div>
        ) : (
          <>
            <div className="butler-distill-hint-row">
              <input
                type="text"
                value={hint}
                placeholder={t("butler.distill.hintPlaceholder")}
                onChange={(e) => setHint(e.target.value)}
              />
              <button
                type="button"
                className="butler-dot-btn"
                disabled={generating}
                onClick={() => void generateDraft(hint)}
              >
                <RefreshCw
                  size={12}
                  className={generating ? "is-spinning" : undefined}
                />
                <span>
                  {generating
                    ? t("butler.distill.generating")
                    : t("butler.distill.regenerateButton")}
                </span>
              </button>
            </div>

            <textarea
              className="butler-distill-editor"
              rows={compact ? 8 : 10}
              value={markdown}
              disabled={generating}
              onChange={(e) => setMarkdown(e.target.value)}
            />

            {error && <div className="butler-dot-error">{error}</div>}
            {savedName && (
              <div className="butler-dot-success">
                {t("butler.distill.savedToast", { name: savedName })}
              </div>
            )}

            <div className="butler-distill-footer">
              <button
                type="button"
                className="butler-dot-btn is-primary"
                disabled={generating || saving || !markdown.trim()}
                onClick={() => void handleSave()}
              >
                <Check size={12} />
                <span>
                  {saving
                    ? t("butler.distill.saving")
                    : t("butler.distill.saveAndTeachButton")}
                </span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
