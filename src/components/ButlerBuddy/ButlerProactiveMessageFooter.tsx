import { useEffect, useState } from "react";
import {
  Check,
  CheckCheck,
  ExternalLink,
  FolderGit2,
  GitMerge,
  Trash2
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { useButlerDotStore } from "@/store/butlerDotStore";
import { useConversationStore } from "@/store/conversationStore";
import {
  extractActionErrorMessage,
  findWorktreeDispatchForItem,
  resolveInboxTargetConversationId
} from "./butlerInboxHelpers";

export function ButlerProactiveMessageFooter({
  messageId,
  variant = "default"
}: {
  messageId: string;
  variant?: "default" | "mini";
}) {
  const { t } = useTranslation();
  const ensureSubscribed = useButlerDotStore((s) => s.ensureSubscribed);
  const item = useButlerDotStore((s) =>
    s.inboxItems.find((entry) => entry.replyMessageId === messageId)
  );
  const dispatches = useButlerDotStore((s) => s.dispatches);
  const approveInboxItem = useButlerDotStore((s) => s.approveInboxItem);
  const resolveInboxItem = useButlerDotStore((s) => s.resolveInboxItem);
  const applyWorktree = useButlerDotStore((s) => s.applyWorktree);
  const cleanupWorktree = useButlerDotStore((s) => s.cleanupWorktree);

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  useEffect(() => {
    ensureSubscribed();
  }, [ensureSubscribed]);

  if (!item) return null;

  const worktreeDispatch = findWorktreeDispatchForItem(item, dispatches);
  const targetConvId = resolveInboxTargetConversationId(item);
  const hasRunnableAction =
    item.proposedAction?.type === "run_scheduled_task" ||
    item.proposedAction?.type === "run_prompt";
  const worktreeReadyForAction =
    worktreeDispatch && worktreeDispatch.status !== "running";

  const openWorkerChat = () => {
    if (!targetConvId) return;
    if (variant === "mini") {
      window.freebuddy?.butlerBuddy?.openConversationInMain?.(targetConvId);
      return;
    }
    void useConversationStore.getState().setActive(targetConvId);
  };

  const handleApprove = () => {
    setBusy(true);
    setFeedback(null);
    void approveInboxItem(item)
      .catch((err) => {
        setFeedback({ kind: "error", text: extractActionErrorMessage(err) });
      })
      .finally(() => setBusy(false));
  };

  const handleResolve = () => {
    setBusy(true);
    setFeedback(null);
    void resolveInboxItem(item.id, "resolved")
      .catch((err) => {
        setFeedback({ kind: "error", text: extractActionErrorMessage(err) });
      })
      .finally(() => setBusy(false));
  };

  const handleApplyWorktree = () => {
    if (!worktreeDispatch) return;
    setBusy(true);
    setFeedback(null);
    void applyWorktree({ dispatchId: worktreeDispatch.dispatchId })
      .then((res) => {
        if (res) {
          setFeedback({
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
        setFeedback({ kind: "error", text: extractActionErrorMessage(err) });
      })
      .finally(() => setBusy(false));
  };

  const handleCleanupWorktree = () => {
    if (!worktreeDispatch) return;
    setBusy(true);
    setFeedback(null);
    void cleanupWorktree(worktreeDispatch.dispatchId)
      .then(() => {
        setFeedback({
          kind: "success",
          text: t("butler.inbox.worktreeCleanedFeedback")
        });
      })
      .catch((err) => {
        setFeedback({ kind: "error", text: extractActionErrorMessage(err) });
      })
      .finally(() => setBusy(false));
  };

  const statusBadge =
    item.status === "approved"
      ? t("butler.inbox.approvedBadge")
      : item.status === "dismissed"
        ? t("butler.inbox.dismissedBadge")
        : item.status === "resolved"
          ? t("butler.inbox.resolvedBadge")
          : null;

  return (
    <div className="butler-proactive-footer">
      <div className="butler-proactive-footer-actions">
        {statusBadge && (
          <span className={`butler-inbox-status is-${item.status}`}>
            {statusBadge}
          </span>
        )}
        {item.status === "pending" &&
          (hasRunnableAction || item.kind === "approval") && (
            <button
              type="button"
              className="butler-dot-btn is-primary"
              disabled={busy}
              onClick={handleApprove}
            >
              <Check size={12} />
              <span>
                {hasRunnableAction
                  ? t("butler.inbox.approveAndRunBg")
                  : t("butler.inbox.approveOnly")}
              </span>
            </button>
          )}
        {worktreeReadyForAction &&
          worktreeDispatch.worktreeStatus === "active" && (
            <>
              <button
                type="button"
                className="butler-dot-btn"
                disabled={busy}
                onClick={handleApplyWorktree}
              >
                <GitMerge size={12} />
                <span>{t("butler.inbox.worktreeApply")}</span>
              </button>
              <button
                type="button"
                className="butler-dot-btn is-ghost"
                disabled={busy}
                onClick={handleCleanupWorktree}
              >
                <Trash2 size={12} />
                <span>{t("butler.inbox.worktreeCleanupShort")}</span>
              </button>
            </>
          )}
        {worktreeReadyForAction &&
          worktreeDispatch.worktreeStatus === "applied" && (
            <button
              type="button"
              className="butler-dot-btn"
              disabled={busy}
              onClick={handleCleanupWorktree}
            >
              <Trash2 size={12} />
              <span>{t("butler.inbox.worktreeCleanup")}</span>
            </button>
          )}
        {worktreeDispatch?.worktreeStatus === "cleaned" && (
          <span className="butler-worktree-pill is-cleaned">
            <FolderGit2 size={11} aria-hidden="true" />
            <span>{t("butler.inbox.worktreeCleaned")}</span>
          </span>
        )}
        {targetConvId && (
          <button
            type="button"
            className="butler-dot-btn"
            disabled={busy}
            onClick={openWorkerChat}
          >
            <ExternalLink size={12} />
            <span>{t("butler.inbox.openChat")}</span>
          </button>
        )}
        {item.status === "pending" && (
          <button
            type="button"
            className="butler-dot-btn is-ghost"
            disabled={busy}
            onClick={handleResolve}
          >
            <CheckCheck size={12} />
            <span>{t("butler.inbox.markResolved")}</span>
          </button>
        )}
      </div>
      {feedback && (
        <div
          className={
            feedback.kind === "error" ? "butler-dot-error" : "butler-dot-success"
          }
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
}
