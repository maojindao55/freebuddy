import { useEffect, useState, type FormEvent } from "react";
import {
  Brain,
  Check,
  Pencil,
  Pin,
  Plus,
  Sparkles,
  Trash2,
  X
} from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  ButlerMemoryCategory,
  ButlerMemoryItem
} from "@/services/cli/types";
import { useButlerDotStore } from "@/store/butlerDotStore";

const CATEGORIES: ButlerMemoryCategory[] = [
  "preference",
  "project",
  "workflow",
  "fact"
];

export function ButlerMemoryPanel({
  onClose,
  compact = false
}: {
  onClose?: () => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const memories = useButlerDotStore((s) => s.memories);
  const learnedSkillIds = useButlerDotStore((s) => s.learnedSkillIds);
  const ensureSubscribed = useButlerDotStore((s) => s.ensureSubscribed);
  const refreshMemories = useButlerDotStore((s) => s.refreshMemories);
  const upsertMemory = useButlerDotStore((s) => s.upsertMemory);
  const deleteMemory = useButlerDotStore((s) => s.deleteMemory);
  const removeLearnedSkill = useButlerDotStore((s) => s.removeLearnedSkill);

  const [editingId, setEditingId] = useState<string | "new" | null>(null);
  const [category, setCategory] = useState<ButlerMemoryCategory>("preference");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    ensureSubscribed();
    void refreshMemories();
  }, [ensureSubscribed, refreshMemories]);

  const categoryLabel = (cat: ButlerMemoryCategory) => {
    if (cat === "preference") return t("butler.memory.categoryPreference");
    if (cat === "project") return t("butler.memory.categoryProject");
    if (cat === "workflow") return t("butler.memory.categoryWorkflow");
    return t("butler.memory.categoryFact");
  };

  const sourceLabel = (source: ButlerMemoryItem["source"]) => {
    if (source === "auto_digest") return t("butler.memory.sourceAuto");
    if (source === "butler_tool") return t("butler.memory.sourceButler");
    return t("butler.memory.sourceManual");
  };

  const openCreateForm = () => {
    setEditingId("new");
    setCategory("preference");
    setTitle("");
    setContent("");
    setPinned(false);
    setError("");
  };

  const openEditForm = (item: ButlerMemoryItem) => {
    setEditingId(item.id);
    setCategory(item.category);
    setTitle(item.title);
    setContent(item.content);
    setPinned(item.pinned);
    setError("");
  };

  const cancelForm = () => {
    setEditingId(null);
    setError("");
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || !content.trim()) return;
    setSaving(true);
    setError("");
    try {
      await upsertMemory({
        ...(editingId && editingId !== "new" ? { id: editingId } : {}),
        category,
        title: title.trim(),
        content: content.trim(),
        source: "manual",
        pinned,
        enabled: true
      });
      setEditingId(null);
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
          <Brain size={14} aria-hidden="true" />
          <span>{t("butler.memory.title")}</span>
          {memories.length > 0 && (
            <span className="butler-dot-count-pill is-muted">
              {memories.length}
            </span>
          )}
        </div>
        <div className="butler-dot-drawer-actions">
          <button
            type="button"
            className="butler-dot-btn is-primary"
            onClick={openCreateForm}
          >
            <Plus size={12} />
            <span>{t("butler.memory.addButton")}</span>
          </button>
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
      </div>

      <div className="butler-dot-drawer-body">
        {editingId !== null && (
          <form className="butler-memory-form" onSubmit={(e) => void handleSave(e)}>
            <div className="butler-memory-form-row">
              <select
                value={category}
                onChange={(e) =>
                  setCategory(e.target.value as ButlerMemoryCategory)
                }
              >
                {CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {categoryLabel(cat)}
                  </option>
                ))}
              </select>
              <label className="butler-memory-pin-check">
                <input
                  type="checkbox"
                  checked={pinned}
                  onChange={(e) => setPinned(e.target.checked)}
                />
                <span>{t("butler.memory.pinLabel")}</span>
              </label>
            </div>
            <input
              type="text"
              value={title}
              maxLength={160}
              placeholder={t("butler.memory.titlePlaceholder")}
              onChange={(e) => setTitle(e.target.value)}
            />
            <textarea
              rows={3}
              value={content}
              maxLength={2000}
              placeholder={t("butler.memory.contentPlaceholder")}
              onChange={(e) => setContent(e.target.value)}
            />
            {error && <div className="butler-dot-error">{error}</div>}
            <div className="butler-memory-form-actions">
              <button
                type="submit"
                className="butler-dot-btn is-primary"
                disabled={saving || !title.trim() || !content.trim()}
              >
                <Check size={12} />
                <span>{t("butler.memory.saveButton")}</span>
              </button>
              <button
                type="button"
                className="butler-dot-btn is-ghost"
                disabled={saving}
                onClick={cancelForm}
              >
                {t("butler.memory.cancelButton")}
              </button>
            </div>
          </form>
        )}

        {memories.length === 0 && editingId === null ? (
          <div className="butler-dot-empty">
            <strong>{t("butler.memory.emptyTitle")}</strong>
            <p>{t("butler.memory.emptyHint")}</p>
          </div>
        ) : (
          <div className="butler-dot-list">
            {memories.map((item) => (
              <article
                key={item.id}
                className={`butler-memory-card${item.enabled ? "" : " is-disabled"}`}
              >
                <div className="butler-memory-card-top">
                  <div className="butler-memory-badges">
                    <span className={`butler-memory-category is-${item.category}`}>
                      {categoryLabel(item.category)}
                    </span>
                    <span className="butler-memory-source">
                      {sourceLabel(item.source)}
                    </span>
                  </div>
                  <div className="butler-memory-controls">
                    <button
                      type="button"
                      className={`butler-dot-icon-btn is-subtle${item.pinned ? " is-pinned" : ""}`}
                      aria-label={t("butler.memory.pinAria")}
                      onClick={() =>
                        void upsertMemory({
                          id: item.id,
                          category: item.category,
                          title: item.title,
                          content: item.content,
                          pinned: !item.pinned,
                          enabled: item.enabled
                        })
                      }
                    >
                      <Pin size={12} />
                    </button>
                    <input
                      type="checkbox"
                      checked={item.enabled}
                      aria-label={t("butler.memory.enableAria")}
                      onChange={(e) =>
                        void upsertMemory({
                          id: item.id,
                          category: item.category,
                          title: item.title,
                          content: item.content,
                          pinned: item.pinned,
                          enabled: e.target.checked
                        })
                      }
                    />
                    <button
                      type="button"
                      className="butler-dot-icon-btn is-subtle"
                      aria-label={t("butler.memory.editButton")}
                      onClick={() => openEditForm(item)}
                    >
                      <Pencil size={12} />
                    </button>
                    <button
                      type="button"
                      className="butler-dot-icon-btn is-subtle"
                      aria-label={t("butler.memory.deleteAria")}
                      onClick={() => void deleteMemory(item.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <h4 className="butler-memory-card-title">{item.title}</h4>
                <p className="butler-memory-card-content">{item.content}</p>
              </article>
            ))}
          </div>
        )}

        {learnedSkillIds.length > 0 && (
          <section className="butler-learned-skills">
            <div className="butler-learned-skills-title">
              <Sparkles size={12} aria-hidden="true" />
              <span>{t("butler.memory.learnedSkillsTitle")}</span>
            </div>
            <div className="butler-learned-skills-list">
              {learnedSkillIds.map((skillId) => (
                <span key={skillId} className="butler-learned-skill-chip">
                  <span>{skillId}</span>
                  <button
                    type="button"
                    aria-label={t("butler.memory.detachSkillAria", {
                      skill: skillId
                    })}
                    onClick={() => void removeLearnedSkill(skillId)}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
