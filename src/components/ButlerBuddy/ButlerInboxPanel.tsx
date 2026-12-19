import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileText,
  FolderGit2,
  GitMerge,
  Inbox,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  X
} from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  ButlerInboxItem,
  ButlerProactiveReplyMode
} from "@/services/cli/types";
import { useButlerDotStore } from "@/store/butlerDotStore";
import {
  extractActionErrorMessage,
  findWorktreeDispatchForItem,
  resolveInboxTargetConversationId
} from "./butlerInboxHelpers";

const HHMM_24H_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

export function ButlerInboxPanel({
  onClose,
  onOpenConversation,
  compact = false
}: {
  onClose?: () => void;
  onOpenConversation?: (conversationId: string) => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const inboxItems = useButlerDotStore((s) => s.inboxItems);
  const inboxSummary = useButlerDotStore((s) => s.inboxSummary);
  const dispatches = useButlerDotStore((s) => s.dispatches);
  const proactiveSettings = useButlerDotStore((s) => s.proactiveSettings);
  const ensureSubscribed = useButlerDotStore((s) => s.ensureSubscribed);
  const refreshInbox = useButlerDotStore((s) => s.refreshInbox);
  const refreshDispatches = useButlerDotStore((s) => s.refreshDispatches);
  const refreshProactiveSettings = useButlerDotStore(
    (s) => s.refreshProactiveSettings
  );
  const updateProactiveSettings = useButlerDotStore(
    (s) => s.updateProactiveSettings
  );
  const markInboxRead = useButlerDotStore((s) => s.markInboxRead);
  const approveInboxItem = useButlerDotStore((s) => s.approveInboxItem);
  const dismissInboxItem = useButlerDotStore((s) => s.dismissInboxItem);
  const deleteInboxItem = useButlerDotStore((s) => s.deleteInboxItem);
  const applyWorktree = useButlerDotStore((s) => s.applyWorktree);
  const cleanupWorktree = useButlerDotStore((s) => s.cleanupWorktree);

  const [filter, setFilter] = useState<"pending" | "all">("pending");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [showSettings, setShowSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [quietStartDraft, setQuietStartDraft] = useState(
    proactiveSettings.quietHoursStart
  );
  const [quietEndDraft, setQuietEndDraft] = useState(
    proactiveSettings.quietHoursEnd
  );
  const [cardFeedback, setCardFeedback] = useState<
    Record<string, { kind: "success" | "error"; text: string }>
  >({});

  useEffect(() => {
    ensureSubscribed();
    void Promise.all([
      refreshInbox("all"),
      refreshDispatches(),
      refreshProactiveSettings()
    ]);
  }, [
    ensureSubscribed,
    refreshDispatches,
    refreshInbox,
    refreshProactiveSettings
  ]);

  useEffect(() => {
    setQuietStartDraft(proactiveSettings.quietHoursStart);
    setQuietEndDraft(proactiveSettings.quietHoursEnd);
  }, [proactiveSettings.quietHoursStart, proactiveSettings.quietHoursEnd]);

  const visibleItems = useMemo(() => {
    if (filter === "pending") {
      return inboxItems.filter((item) => item.status === "pending");
    }
    return inboxItems;
  }, [filter, inboxItems]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openChat = (item: ButlerInboxItem) => {
    const targetId = resolveInboxTargetConversationId(item);
    if (!targetId) return;
    if (onOpenConversation) {
      onOpenConversation(targetId);
      return;
    }
    window.freebuddy?.butlerBuddy?.openConversationInMain?.(targetId);
  };

  const setFeedbackForCard = (
    itemId: string,
    next: { kind: "success" | "error"; text: string } | null
  ) => {
    setCardFeedback((prev) => {
      const copy = { ...prev };
      if (next) copy[itemId] = next;
      else delete copy[itemId];
      return copy;
    });
  };

  const handleSaveProactivePatch = (
    patch: Parameters<typeof updateProactiveSettings>[0]
  ) => {
    setSettingsError(null);
    void updateProactiveSettings(patch).catch((err) => {
      setSettingsError(extractActionErrorMessage(err));
    });
  };

  const commitQuietTimes = (start: string, end: string) => {
    if (!HHMM_24H_RE.test(start) || !HHMM_24H_RE.test(end)) {
      setSettingsError(t("butler.inbox.invalidQuietTime"));
      return;
    }
    if (
      start === proactiveSettings.quietHoursStart &&
      end === proactiveSettings.quietHoursEnd
    ) {
      setSettingsError(null);
      return;
    }
    handleSaveProactivePatch({
      quietHoursStart: start,
      quietHoursEnd: end
    });
  };

  const renderKindIcon = (kind: ButlerInboxItem["kind"]) => {
    if (kind === "approval") return <ShieldAlert size={13} aria-hidden="true" />;
    if (kind === "alert") return <AlertTriangle size={13} aria-hidden="true" />;
    return <FileText size={13} aria-hidden="true" />;
  };

  const renderKindLabel = (kind: ButlerInboxItem["kind"]) => {
    if (kind === "approval") return t("butler.inbox.kindApproval");
    if (kind === "alert") return t("butler.inbox.kindAlert");
    return t("butler.inbox.kindReport");
  };

  const renderStatusBadge = (status: ButlerInboxItem["status"]) => {
    if (status === "approved") return t("butler.inbox.approvedBadge");
    if (status === "dismissed") return t("butler.inbox.dismissedBadge");
    if (status === "resolved") return t("butler.inbox.resolvedBadge");
    return null;
  };

  return (
    <div className={`butler-dot-drawer${compact ? " is-compact" : ""}`}>
      <div className="butler-dot-drawer-header">
        <div className="butler-dot-drawer-title">
          <Inbox size={14} aria-hidden="true" />
          <span>{t("butler.inbox.title")}</span>
          {inboxSummary.pendingCount > 0 && (
            <span className="butler-dot-count-pill">
              {inboxSummary.pendingCount}
            </span>
          )}
        </div>
        <div className="butler-dot-drawer-actions">
          <div className="butler-dot-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={filter === "pending"}
              className={`butler-dot-tab${filter === "pending" ? " is-active" : ""}`}
              onClick={() => setFilter("pending")}
            >
              {t("butler.inbox.pendingTab")} ({inboxSummary.pendingCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "all"}
              className={`butler-dot-tab${filter === "all" ? " is-active" : ""}`}
              onClick={() => setFilter("all")}
            >
              {t("butler.inbox.allTab")} ({inboxItems.length})
            </button>
          </div>
          <button
            type="button"
            className={`butler-dot-icon-btn${showSettings ? " is-active" : ""}`}
            title={t("butler.inbox.proactiveSettingsTitle")}
            aria-label={t("butler.inbox.proactiveSettingsTitle")}
            aria-expanded={showSettings}
            onClick={() => setShowSettings((prev) => !prev)}
          >
            <SlidersHorizontal size={14} />
          </button>
          {inboxSummary.unreadCount > 0 && (
            <button
              type="button"
              className="butler-dot-icon-btn"
              title={t("butler.inbox.markAllRead")}
              aria-label={t("butler.inbox.markAllRead")}
              onClick={() => void markInboxRead()}
            >
              <CheckCheck size={14} />
            </button>
          )}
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

      {showSettings && (
        <div className="butler-proactive-settings">
          <div className="butler-proactive-settings-row">
            <label htmlFor="butler-proactive-mode">
              {t("butler.inbox.proactiveReplyModeLabel")}
            </label>
            <select
              id="butler-proactive-mode"
              value={proactiveSettings.replyMode}
              onChange={(e) =>
                handleSaveProactivePatch({
                  replyMode: e.target.value as ButlerProactiveReplyMode
                })
              }
            >
              <option value="all">{t("butler.inbox.proactiveModeAll")}</option>
              <option value="attention_only">
                {t("butler.inbox.proactiveModeAttentionOnly")}
              </option>
              <option value="off">{t("butler.inbox.proactiveModeOff")}</option>
            </select>
          </div>
          <div className="butler-proactive-settings-row">
            <label className="butler-proactive-quiet-toggle">
              <input
                type="checkbox"
                checked={proactiveSettings.quietHoursEnabled}
                onChange={(e) =>
                  handleSaveProactivePatch({
                    quietHoursEnabled: e.target.checked
                  })
                }
              />
              <span>{t("butler.inbox.quietHoursLabel")}</span>
            </label>
            {proactiveSettings.quietHoursEnabled && (
              <div className="butler-proactive-quiet-times">
                <input
                  type="time"
                  aria-label={t("butler.inbox.quietHoursStartAria")}
                  value={quietStartDraft}
                  onChange={(e) => {
                    const next = e.target.value;
                    setQuietStartDraft(next);
                    if (HHMM_24H_RE.test(next)) {
                      commitQuietTimes(next, quietEndDraft);
                    }
                  }}
                  onBlur={() => commitQuietTimes(quietStartDraft, quietEndDraft)}
                />
                <span>–</span>
                <input
                  type="time"
                  aria-label={t("butler.inbox.quietHoursEndAria")}
                  value={quietEndDraft}
                  onChange={(e) => {
                    const next = e.target.value;
                    setQuietEndDraft(next);
                    if (HHMM_24H_RE.test(next)) {
                      commitQuietTimes(quietStartDraft, next);
                    }
                  }}
                  onBlur={() => commitQuietTimes(quietStartDraft, quietEndDraft)}
                />
              </div>
            )}
          </div>
          {settingsError && (
            <div className="butler-dot-error">{settingsError}</div>
          )}
        </div>
      )}

      <div className="butler-dot-drawer-body">
        {visibleItems.length === 0 ? (
          <div className="butler-dot-empty">
            <strong>{t("butler.inbox.emptyTitle")}</strong>
            <p>{t("butler.inbox.emptyHint")}</p>
          </div>
        ) : (
          <div className="butler-dot-list">
            {visibleItems.map((item) => {
              const isExpanded = expandedIds.has(item.id);
              const isBusy = busyId === item.id;
              const statusLabel = renderStatusBadge(item.status);
              const hasRunnableAction =
                item.proposedAction?.type === "run_scheduled_task" ||
                item.proposedAction?.type === "run_prompt";
              const targetConvId = resolveInboxTargetConversationId(item);
              const worktreeDispatch = findWorktreeDispatchForItem(
                item,
                dispatches
              );
              const worktreeReady =
                worktreeDispatch && worktreeDispatch.status !== "running";
              const feedback = cardFeedback[item.id];

              return (
                <article
                  key={item.id}
                  className={`butler-inbox-card is-${item.kind}${item.readAt ? "" : " is-unread"}`}
                >
                  <div className="butler-inbox-card-top">
                    <div className="butler-inbox-card-badges">
                      <span className={`butler-inbox-kind is-${item.kind}`}>
                        {renderKindIcon(item.kind)}
                        <span>{renderKindLabel(item.kind)}</span>
                      </span>
                      {worktreeDispatch && (
                        <span
                          className={`butler-worktree-pill is-${worktreeDispatch.worktreeStatus ?? "active"}`}
                        >
                          <FolderGit2 size={11} aria-hidden="true" />
                          <span>
                            {worktreeDispatch.worktreeStatus === "applied"
                              ? t("butler.inbox.worktreeApplied")
                              : worktreeDispatch.worktreeStatus === "cleaned"
                                ? t("butler.inbox.worktreeCleaned")
                                : "Worktree"}
                          </span>
                        </span>
                      )}
                    </div>
                    <div className="butler-inbox-card-meta">
                      {statusLabel && (
                        <span className={`butler-inbox-status is-${item.status}`}>
                          {statusLabel}
                        </span>
                      )}
                      <time>{formatShortTime(item.createdAt)}</time>
                      <button
                        type="button"
                        className="butler-dot-icon-btn is-subtle"
                        aria-label={t("butler.inbox.deleteAria")}
                        disabled={isBusy}
                        onClick={() => {
                          setBusyId(item.id);
                          void deleteInboxItem(item.id).finally(() =>
                            setBusyId(null)
                          );
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  <h4 className="butler-inbox-card-title">{item.title}</h4>
                  <p className="butler-inbox-card-summary">{item.summary}</p>

                  {item.detail && (
                    <div className="butler-inbox-detail-wrap">
                      <button
                        type="button"
                        className="butler-inbox-detail-toggle"
                        onClick={() => toggleExpand(item.id)}
                      >
                        {isExpanded ? (
                          <ChevronUp size={12} />
                        ) : (
                          <ChevronDown size={12} />
                        )}
                        <span>
                          {isExpanded
                            ? t("butler.inbox.hideDetail")
                            : t("butler.inbox.showDetail")}
                        </span>
                      </button>
                      {isExpanded && (
                        <pre className="butler-inbox-detail">{item.detail}</pre>
                      )}
                    </div>
                  )}

                  {feedback && (
                    <div
                      className={
                        feedback.kind === "error"
                          ? "butler-dot-error"
                          : "butler-dot-success"
                      }
                    >
                      {feedback.text}
                    </div>
                  )}

                  <div className="butler-inbox-card-actions">
                    {item.status === "pending" &&
                      (hasRunnableAction || item.kind === "approval") && (
                        <button
                          type="button"
                          className="butler-dot-btn is-primary"
                          disabled={isBusy}
                          onClick={() => {
                            setBusyId(item.id);
                            setFeedbackForCard(item.id, null);
                            void approveInboxItem(item)
                              .catch((err) => {
                                setFeedbackForCard(item.id, {
                                  kind: "error",
                                  text: extractActionErrorMessage(err)
                                });
                              })
                              .finally(() => setBusyId(null));
                          }}
                        >
                          <Check size={12} />
                          <span>
                            {hasRunnableAction
                              ? t("butler.inbox.approveAndRun")
                              : t("butler.inbox.approveOnly")}
                          </span>
                        </button>
                      )}
                    {worktreeReady &&
                      worktreeDispatch.worktreeStatus === "active" && (
                        <>
                          <button
                            type="button"
                            className="butler-dot-btn"
                            disabled={isBusy}
                            onClick={() => {
                              setBusyId(item.id);
                              setFeedbackForCard(item.id, null);
                              void applyWorktree({
                                dispatchId: worktreeDispatch.dispatchId
                              })
                                .then((res) => {
                                  if (res) {
                                    setFeedbackForCard(item.id, {
                                      kind: "success",
                                      text:
                                        res.appliedFiles.length > 0
                                          ? t("butler.inbox.worktreeAppliedCount", {
                                              count: res.appliedFiles.length
                                            })
                                          : res.message
                                    });
                                  }
                                })
                                .catch((err) => {
                                  setFeedbackForCard(item.id, {
                                    kind: "error",
                                    text: extractActionErrorMessage(err)
                                  });
                                })
                                .finally(() => setBusyId(null));
                            }}
                          >
                            <GitMerge size={12} />
                            <span>{t("butler.inbox.worktreeApply")}</span>
                          </button>
                          <button
                            type="button"
                            className="butler-dot-btn is-ghost"
                            disabled={isBusy}
                            onClick={() => {
                              setBusyId(item.id);
                              setFeedbackForCard(item.id, null);
                              void cleanupWorktree(worktreeDispatch.dispatchId)
                                .then(() => {
                                  setFeedbackForCard(item.id, {
                                    kind: "success",
                                    text: t("butler.inbox.worktreeCleanedFeedback")
                                  });
                                })
                                .catch((err) => {
                                  setFeedbackForCard(item.id, {
                                    kind: "error",
                                    text: extractActionErrorMessage(err)
                                  });
                                })
                                .finally(() => setBusyId(null));
                            }}
                          >
                            <Trash2 size={12} />
                            <span>{t("butler.inbox.worktreeCleanupShort")}</span>
                          </button>
                        </>
                      )}
                    {worktreeReady &&
                      worktreeDispatch.worktreeStatus === "applied" && (
                        <button
                          type="button"
                          className="butler-dot-btn"
                          disabled={isBusy}
                          onClick={() => {
                            setBusyId(item.id);
                            setFeedbackForCard(item.id, null);
                            void cleanupWorktree(worktreeDispatch.dispatchId)
                              .then(() => {
                                setFeedbackForCard(item.id, {
                                  kind: "success",
                                  text: t("butler.inbox.worktreeCleanedFeedback")
                                });
                              })
                              .catch((err) => {
                                setFeedbackForCard(item.id, {
                                  kind: "error",
                                  text: extractActionErrorMessage(err)
                                });
                              })
                              .finally(() => setBusyId(null));
                          }}
                        >
                          <Trash2 size={12} />
                          <span>{t("butler.inbox.worktreeCleanup")}</span>
                        </button>
                      )}
                    {targetConvId && (
                      <button
                        type="button"
                        className="butler-dot-btn"
                        disabled={isBusy}
                        onClick={() => openChat(item)}
                      >
                        <ExternalLink size={12} />
                        <span>{t("butler.inbox.openChat")}</span>
                      </button>
                    )}
                    {item.status === "pending" && (
                      <button
                        type="button"
                        className="butler-dot-btn is-ghost"
                        disabled={isBusy}
                        onClick={() => {
                          setBusyId(item.id);
                          void dismissInboxItem(item.id).finally(() =>
                            setBusyId(null)
                          );
                        }}
                      >
                        {t("butler.inbox.dismiss")}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
