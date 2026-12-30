/**
 * Incremental `setData` diffing and streaming render coalescing for the chat page.
 *
 * WeChat Mini Program `setData` serializes its payload across the logic/view thread bridge.
 * During token-by-token streaming, sending the full `messages` array (with Markdown AST blocks)
 * on every chunk saturates the bridge and causes visible jank. This module:
 *
 * 1. Computes minimal path-based patches (e.g. `messages[12].blocks[4]`) when existing messages
 *    keep their `renderKey`, avoiding re-transmitting historical messages or completed blocks.
 * 2. Coalesces multi-store updates within the same tick into a single `setData`, and throttles
 *    pure streaming text growth to ~15fps while flushing state transitions immediately.
 */

import type {
  ChatDecisionView,
  ChatDraftAttachmentView,
  ChatMessageAttachmentView,
  ChatMessageView,
  ChatRunView
} from "../../services/pageViews";
import type { ConnectionBanner } from "../../services/pageViews";
import type { UsageGroupView, UsagePillView, UsageProviderView, UsageRowView } from "../../services/usageView";
import type {
  DigestPreviewView,
  DigestRailView,
  DigestSheetView,
  DigestTickView,
  DigestTopicView
} from "../../services/digestView";
import type { ChatButlerCompanionView } from "../../services/butlerView";
import type { ChatScheduledSendView } from "../../services/scheduledSendView";
import type { MarkdownBlock, MarkdownSpan } from "../../utils/markdown";
import type { ChatModelPicker, ChatPageData } from "./controller";

export const DEFAULT_STREAM_FLUSH_INTERVAL_MS = 64;

const SCALAR_KEYS = [
  "conversationId",
  "title",
  "subtitle",
  "loading",
  "hasMore",
  "loadedOlder",
  "truncated",
  "error",
  "empty",
  "emptyMessage",
  "loadOlderEnabled",
  "readonlyNotice",
  "canSend",
  "showComposer",
  "canAttach",
  "attachmentPickerOpen",
  "imageGallery",
  "draft",
  "sendPhase",
  "sendHint",
  "canSubmit",
  "canPickModel",
  "modeLabel",
  "usageSheetOpen",
  "highlightedMessageId"
] as const;

function sameUsageRow(a: UsageRowView | null, b: UsageRowView | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.key === b.key &&
    a.label === b.label &&
    a.leftText === b.leftText &&
    a.leftPercent === b.leftPercent &&
    a.tone === b.tone &&
    a.resetText === b.resetText
  );
}

function sameUsageGroups(a: readonly UsageGroupView[], b: readonly UsageGroupView[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left.key !== right.key || left.label !== right.label || left.rows.length !== right.rows.length) {
      return false;
    }
    for (let r = 0; r < left.rows.length; r += 1) {
      if (!sameUsageRow(left.rows[r], right.rows[r])) return false;
    }
  }
  return true;
}

function sameUsageDetail(a: UsageProviderView, b: UsageProviderView): boolean {
  if (a === b) return true;
  return (
    a.provider === b.provider &&
    a.name === b.name &&
    a.iconKey === b.iconKey &&
    a.iconSrc === b.iconSrc &&
    a.planLabel === b.planLabel &&
    a.expanded === b.expanded &&
    a.expandable === b.expandable &&
    a.expandHint === b.expandHint &&
    a.notice === b.notice &&
    a.creditsText === b.creditsText &&
    sameUsageRow(a.summary, b.summary) &&
    sameUsageGroups(a.groups, b.groups)
  );
}

function sameUsagePill(a: UsagePillView | null, b: UsagePillView | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.text === b.text &&
    a.tone === b.tone &&
    a.loading === b.loading &&
    a.updatedText === b.updatedText &&
    sameUsageDetail(a.detail, b.detail)
  );
}

function sameDigestPreview(a: DigestPreviewView | null, b: DigestPreviewView | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.topicId === b.topicId &&
    a.indexLabel === b.indexLabel &&
    a.title === b.title &&
    a.summary === b.summary &&
    a.status === b.status &&
    a.statusLabel === b.statusLabel &&
    a.turnLabel === b.turnLabel &&
    a.filesText === b.filesText
  );
}

function sameDigestTicks(a: readonly DigestTickView[], b: readonly DigestTickView[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.topicIndex !== right.topicIndex ||
      left.topicId !== right.topicId ||
      left.status !== right.status ||
      left.isActive !== right.isActive ||
      left.scale !== right.scale
    ) {
      return false;
    }
  }
  return true;
}

function sameDigestRail(a: DigestRailView, b: DigestRailView): boolean {
  if (a === b) return true;
  return (
    a.visible === b.visible &&
    a.totalTopics === b.totalTopics &&
    a.scrubbing === b.scrubbing &&
    sameDigestTicks(a.ticks, b.ticks) &&
    sameDigestPreview(a.preview, b.preview)
  );
}

function sameDigestTopics(a: readonly DigestTopicView[], b: readonly DigestTopicView[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.topicId !== right.topicId ||
      left.index !== right.index ||
      left.title !== right.title ||
      left.summary !== right.summary ||
      left.status !== right.status ||
      left.statusLabel !== right.statusLabel ||
      left.turnLabel !== right.turnLabel ||
      left.filesText !== right.filesText ||
      left.startMessageId !== right.startMessageId ||
      left.isCurrent !== right.isCurrent ||
      left.inWindow !== right.inWindow
    ) {
      return false;
    }
  }
  return true;
}

function sameDigestSheet(a: DigestSheetView, b: DigestSheetView): boolean {
  if (a === b) return true;
  return (
    a.open === b.open &&
    a.loading === b.loading &&
    a.title === b.title &&
    a.count === b.count &&
    a.sourceLabel === b.sourceLabel &&
    a.isLlm === b.isLlm &&
    a.isBusy === b.isBusy &&
    a.hint === b.hint &&
    a.jumpingTopicId === b.jumpingTopicId &&
    sameDigestTopics(a.topics, b.topics)
  );
}

function sameSpans(a: readonly MarkdownSpan[], b: readonly MarkdownSpan[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].type !== b[i].type || a[i].text !== b[i].text) {
      return false;
    }
  }
  return true;
}

function sameMarkdownBlock(a: MarkdownBlock, b: MarkdownBlock): boolean {
  if (a === b) return true;
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "hr":
      return true;
    case "code":
      return b.type === "code" && a.language === b.language && a.code === b.code;
    case "heading":
      return b.type === "heading" && a.level === b.level && sameSpans(a.spans, b.spans);
    case "paragraph":
      return b.type === "paragraph" && sameSpans(a.spans, b.spans);
    case "quote":
      return b.type === "quote" && sameSpans(a.spans, b.spans);
    case "list": {
      if (b.type !== "list" || a.ordered !== b.ordered || a.items.length !== b.items.length) {
        return false;
      }
      for (let i = 0; i < a.items.length; i += 1) {
        if (a.items[i].marker !== b.items[i].marker || !sameSpans(a.items[i].spans, b.items[i].spans)) {
          return false;
        }
      }
      return true;
    }
    case "table": {
      if (b.type !== "table" || a.headers.length !== b.headers.length || a.rows.length !== b.rows.length) {
        return false;
      }
      for (let i = 0; i < a.headers.length; i += 1) {
        if (!sameSpans(a.headers[i], b.headers[i])) return false;
      }
      for (let r = 0; r < a.rows.length; r += 1) {
        if (a.rows[r].length !== b.rows[r].length) return false;
        for (let c = 0; c < a.rows[r].length; c += 1) {
          if (!sameSpans(a.rows[r][c], b.rows[r][c])) return false;
        }
      }
      return true;
    }
    default:
      return false;
  }
}

function sameBanner(a: ConnectionBanner, b: ConnectionBanner): boolean {
  if (a === b) return true;
  return (
    a.status === b.status &&
    a.tone === b.tone &&
    a.label === b.label &&
    a.detail === b.detail &&
    a.canReconnect === b.canReconnect &&
    a.needsCredential === b.needsCredential &&
    a.terminal === b.terminal &&
    a.floating === b.floating
  );
}

function sameRun(a: ChatRunView | null, b: ChatRunView | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.runId === b.runId &&
    a.status === b.status &&
    a.statusLabel === b.statusLabel &&
    a.isRunning === b.isRunning &&
    a.waiting === b.waiting &&
    a.replyMessageId === b.replyMessageId &&
    a.errorMessage === b.errorMessage &&
    a.canStop === b.canStop &&
    a.canConfirmStop === b.canConfirmStop &&
    a.stopping === b.stopping &&
    a.stopHint === b.stopHint
  );
}

function sameButlerCompanion(a: ChatButlerCompanionView, b: ChatButlerCompanionView): boolean {
  if (a === b) return true;
  if (
    a.visible !== b.visible ||
    a.isButlerConversation !== b.isButlerConversation ||
    a.agentIconSrc !== b.agentIconSrc ||
    a.pendingCount !== b.pendingCount ||
    a.unreadCount !== b.unreadCount ||
    a.runningDispatchCount !== b.runningDispatchCount ||
    a.summaryText !== b.summaryText ||
    a.workbenchActionLabel !== b.workbenchActionLabel ||
    a.canOpenWorkbench !== b.canOpenWorkbench ||
    a.hasProactiveFooters !== b.hasProactiveFooters ||
    a.linkedDispatches.length !== b.linkedDispatches.length
  ) {
    return false;
  }
  for (let i = 0; i < a.linkedDispatches.length; i += 1) {
    const left = a.linkedDispatches[i];
    const right = b.linkedDispatches[i];
    if (
      left.dispatchId !== right.dispatchId ||
      left.status !== right.status ||
      left.worktreeStatus !== right.worktreeStatus ||
      left.canCancel !== right.canCancel ||
      left.canInspectWorktree !== right.canInspectWorktree ||
      left.canApplyWorktree !== right.canApplyWorktree ||
      left.busy !== right.busy ||
      left.actionHint !== right.actionHint
    ) {
      return false;
    }
  }
  const aKeys = Object.keys(a.proactiveByMessageId);
  const bKeys = Object.keys(b.proactiveByMessageId);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const left = a.proactiveByMessageId[key];
    const right = b.proactiveByMessageId[key];
    if (
      !right ||
      left.inboxId !== right.inboxId ||
      left.status !== right.status ||
      left.canApprove !== right.canApprove ||
      left.canDismiss !== right.canDismiss ||
      left.canInspectWorktree !== right.canInspectWorktree ||
      left.busy !== right.busy ||
      left.actionHint !== right.actionHint ||
      left.resolutionNote !== right.resolutionNote
    ) {
      return false;
    }
  }
  return true;
}

function sameScheduledSendView(a: ChatScheduledSendView, b: ChatScheduledSendView): boolean {
  if (a === b) return true;
  if (a.composerPlaceholder !== b.composerPlaceholder) return false;
  const ap = a.pill;
  const bp = b.pill;
  if (
    ap.visible !== bp.visible ||
    ap.mode !== bp.mode ||
    ap.tone !== bp.tone ||
    ap.text !== bp.text ||
    ap.showSpinner !== bp.showSpinner ||
    ap.showArrow !== bp.showArrow ||
    ap.showClear !== bp.showClear
  ) {
    return false;
  }
  const ak = a.pickerSheet;
  const bk = b.pickerSheet;
  if (
    ak.open !== bk.open ||
    ak.busy !== bk.busy ||
    ak.customDate !== bk.customDate ||
    ak.customTime !== bk.customTime ||
    ak.customLabel !== bk.customLabel ||
    ak.customError !== bk.customError ||
    ak.submitLabel !== bk.submitLabel ||
    ak.quotaReset.visible !== bk.quotaReset.visible ||
    ak.quotaReset.targetMs !== bk.quotaReset.targetMs ||
    ak.quotaReset.desc !== bk.quotaReset.desc ||
    ak.presets.length !== bk.presets.length
  ) {
    return false;
  }
  for (let i = 0; i < ak.presets.length; i += 1) {
    if (
      ak.presets[i].minutes !== bk.presets[i].minutes ||
      ak.presets[i].timeText !== bk.presets[i].timeText ||
      ak.presets[i].selected !== bk.presets[i].selected
    ) {
      return false;
    }
  }
  const ad = a.detailSheet;
  const bd = b.detailSheet;
  return (
    ad.open === bd.open &&
    ad.taskId === bd.taskId &&
    ad.status === bd.status &&
    ad.statusTone === bd.statusTone &&
    ad.badgeText === bd.badgeText &&
    ad.targetTimeText === bd.targetTimeText &&
    ad.content === bd.content &&
    ad.attachmentSummary === bd.attachmentSummary &&
    ad.errorText === bd.errorText &&
    ad.primaryLabel === bd.primaryLabel &&
    ad.canAct === bd.canAct &&
    ad.busy === bd.busy
  );
}

function sameModelPicker(a: ChatModelPicker, b: ChatModelPicker): boolean {
  if (a === b) return true;
  if (
    a.open !== b.open ||
    a.loading !== b.loading ||
    a.saving !== b.saving ||
    a.error !== b.error ||
    (a.current?.modelId ?? null) !== (b.current?.modelId ?? null) ||
    (a.current?.name ?? null) !== (b.current?.name ?? null) ||
    a.models.length !== b.models.length
  ) {
    return false;
  }
  for (let i = 0; i < a.models.length; i += 1) {
    if (a.models[i].modelId !== b.models[i].modelId || a.models[i].name !== b.models[i].name) {
      return false;
    }
  }
  return true;
}

function sameDecisions(a: readonly ChatDecisionView[], b: readonly ChatDecisionView[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.decisionId !== right.decisionId ||
      left.kind !== right.kind ||
      left.kindLabel !== right.kindLabel ||
      left.summary !== right.summary ||
      left.tool !== right.tool ||
      left.status !== right.status ||
      left.canRespond !== right.canRespond ||
      left.canConfirm !== right.canConfirm ||
      left.submitting !== right.submitting ||
      left.hint !== right.hint
    ) {
      return false;
    }
  }
  return true;
}

function sameMessageAttachments(
  a: readonly ChatMessageAttachmentView[],
  b: readonly ChatMessageAttachmentView[]
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.attachmentId !== right.attachmentId ||
      left.kind !== right.kind ||
      left.isImage !== right.isImage ||
      left.name !== right.name ||
      left.sizeLabel !== right.sizeLabel ||
      left.badgeLabel !== right.badgeLabel ||
      left.mediaUrl !== right.mediaUrl ||
      left.renderUrl !== right.renderUrl ||
      left.loadOnTap !== right.loadOnTap ||
      left.originalStatus !== right.originalStatus ||
      left.loadFailed !== right.loadFailed
    ) {
      return false;
    }
  }
  return true;
}

function sameDraftAttachments(
  a: readonly ChatDraftAttachmentView[],
  b: readonly ChatDraftAttachmentView[]
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.localId !== right.localId ||
      left.name !== right.name ||
      left.sizeLabel !== right.sizeLabel ||
      left.isImage !== right.isImage ||
      left.previewUrl !== right.previewUrl ||
      left.status !== right.status ||
      left.statusLabel !== right.statusLabel
    ) {
      return false;
    }
  }
  return true;
}

function sameAgent(a: ChatMessageView["agent"], b: ChatMessageView["agent"]): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.name === b.name && a.iconKey === b.iconKey && a.iconSrc === b.iconSrc;
}

function diffMessages(
  prev: readonly ChatMessageView[],
  next: readonly ChatMessageView[],
  patch: Record<string, unknown>
): boolean {
  if (prev === next) return false;
  if (prev.length === 0 && next.length === 0) return false;

  if (next.length < prev.length) {
    patch.messages = next;
    return true;
  }

  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i].renderKey !== next[i].renderKey) {
      patch.messages = next;
      return true;
    }
  }

  let changed = false;

  for (let i = 0; i < prev.length; i += 1) {
    const prevMsg = prev[i];
    const nextMsg = next[i];
    if (prevMsg === nextMsg) continue;

    if (prevMsg.id !== nextMsg.id) {
      patch[`messages[${i}].id`] = nextMsg.id;
      changed = true;
    }
    if ((prevMsg.anchorId ?? "") !== (nextMsg.anchorId ?? "")) {
      patch[`messages[${i}].anchorId`] = nextMsg.anchorId ?? "";
      changed = true;
    }
    if (prevMsg.role !== nextMsg.role) {
      patch[`messages[${i}].role`] = nextMsg.role;
      changed = true;
    }
    if (prevMsg.roleLabel !== nextMsg.roleLabel) {
      patch[`messages[${i}].roleLabel`] = nextMsg.roleLabel;
      changed = true;
    }
    if ((prevMsg.running === true) !== (nextMsg.running === true)) {
      patch[`messages[${i}].running`] = nextMsg.running === true;
      changed = true;
    }
    if ((prevMsg.waiting === true) !== (nextMsg.waiting === true)) {
      patch[`messages[${i}].waiting`] = nextMsg.waiting === true;
      changed = true;
    }
    if (prevMsg.truncated !== nextMsg.truncated) {
      patch[`messages[${i}].truncated`] = nextMsg.truncated;
      changed = true;
    }
    if ((prevMsg.collapsed === true) !== (nextMsg.collapsed === true)) {
      patch[`messages[${i}].collapsed`] = nextMsg.collapsed === true;
      changed = true;
    }
    if ((prevMsg.expandable === true) !== (nextMsg.expandable === true)) {
      patch[`messages[${i}].expandable`] = nextMsg.expandable === true;
      changed = true;
    }
    if ((prevMsg.expandLabel ?? "") !== (nextMsg.expandLabel ?? "")) {
      patch[`messages[${i}].expandLabel`] = nextMsg.expandLabel ?? "";
      changed = true;
    }
    if ((prevMsg.clippedByClient === true) !== (nextMsg.clippedByClient === true)) {
      patch[`messages[${i}].clippedByClient`] = nextMsg.clippedByClient === true;
      changed = true;
    }
    if (prevMsg.at !== nextMsg.at) {
      patch[`messages[${i}].at`] = nextMsg.at;
      changed = true;
    }
    if (!sameAgent(prevMsg.agent, nextMsg.agent)) {
      patch[`messages[${i}].agent`] = nextMsg.agent ?? null;
      changed = true;
    }
    if ((prevMsg.hasBubble ?? true) !== (nextMsg.hasBubble ?? true)) {
      patch[`messages[${i}].hasBubble`] = nextMsg.hasBubble ?? true;
      changed = true;
    }
    if (!sameMessageAttachments(prevMsg.attachments, nextMsg.attachments)) {
      patch[`messages[${i}].attachments`] = nextMsg.attachments;
      patch[`messages[${i}].imageAttachments`] = nextMsg.imageAttachments ?? [];
      patch[`messages[${i}].fileAttachments`] = nextMsg.fileAttachments ?? [];
      changed = true;
    }
    if (prevMsg.text !== nextMsg.text) {
      patch[`messages[${i}].text`] = nextMsg.text;
      changed = true;
      const prevBlocks = prevMsg.blocks;
      const nextBlocks = nextMsg.blocks;
      if (prevBlocks !== nextBlocks) {
        if (prevBlocks.length === 0 || nextBlocks.length < prevBlocks.length) {
          patch[`messages[${i}].blocks`] = nextBlocks;
        } else {
          let firstDiff = prevBlocks.length;
          for (let b = 0; b < prevBlocks.length; b += 1) {
            if (!sameMarkdownBlock(prevBlocks[b], nextBlocks[b])) {
              firstDiff = b;
              break;
            }
          }
          if (firstDiff === 0) {
            patch[`messages[${i}].blocks`] = nextBlocks;
          } else {
            for (let b = firstDiff; b < nextBlocks.length; b += 1) {
              patch[`messages[${i}].blocks[${b}]`] = nextBlocks[b];
            }
          }
        }
      }
    }
  }

  for (let i = prev.length; i < next.length; i += 1) {
    patch[`messages[${i}]`] = next[i];
    changed = true;
  }

  return changed;
}

/**
 * Produces a minimal WeChat `setData` patch between two `ChatPageData` snapshots,
 * or `null` when nothing visible changed.
 */
export function diffChatPageData(
  prev: ChatPageData | null,
  next: ChatPageData
): Record<string, unknown> | null {
  if (prev === null) {
    return { ...next };
  }
  const patch: Record<string, unknown> = {};
  let hasChanges = false;

  for (const key of SCALAR_KEYS) {
    if (prev[key] !== next[key]) {
      patch[key] = next[key];
      hasChanges = true;
    }
  }
  if (!sameBanner(prev.banner, next.banner)) {
    patch.banner = next.banner;
    hasChanges = true;
  }
  if (!sameRun(prev.activeRun, next.activeRun)) {
    patch.activeRun = next.activeRun;
    hasChanges = true;
  }
  if (!sameModelPicker(prev.modelPicker, next.modelPicker)) {
    patch.modelPicker = next.modelPicker;
    hasChanges = true;
  }
  if (!sameUsagePill(prev.usagePill, next.usagePill)) {
    patch.usagePill = next.usagePill;
    hasChanges = true;
  }
  if (!sameDigestRail(prev.digestRail, next.digestRail)) {
    patch.digestRail = next.digestRail;
    hasChanges = true;
  }
  if (!sameDigestSheet(prev.digestSheet, next.digestSheet)) {
    patch.digestSheet = next.digestSheet;
    hasChanges = true;
  }
  if (!sameButlerCompanion(prev.butlerCompanion, next.butlerCompanion)) {
    patch.butlerCompanion = next.butlerCompanion;
    hasChanges = true;
  }
  if (!sameScheduledSendView(prev.scheduledSend, next.scheduledSend)) {
    patch.scheduledSend = next.scheduledSend;
    hasChanges = true;
  }
  if (!sameDecisions(prev.decisions, next.decisions)) {
    patch.decisions = next.decisions;
    hasChanges = true;
  }
  if (!sameDraftAttachments(prev.draftAttachments, next.draftAttachments)) {
    patch.draftAttachments = next.draftAttachments;
    hasChanges = true;
  }
  if (diffMessages(prev.messages, next.messages, patch)) {
    hasChanges = true;
  }

  return hasChanges ? patch : null;
}

export function isPureStreamingUpdate(prev: ChatPageData | null, next: ChatPageData): boolean {
  if (prev === null) return false;
  if (prev.activeRun?.isRunning !== true || next.activeRun?.isRunning !== true) return false;
  if (
    prev.activeRun.runId !== next.activeRun.runId ||
    prev.activeRun.waiting !== next.activeRun.waiting ||
    prev.activeRun.stopping !== next.activeRun.stopping ||
    prev.activeRun.canConfirmStop !== next.activeRun.canConfirmStop
  ) {
    return false;
  }
  if (
    prev.draft !== next.draft ||
    prev.canAttach !== next.canAttach ||
    prev.attachmentPickerOpen !== next.attachmentPickerOpen ||
    prev.imageGallery !== next.imageGallery ||
    prev.sendPhase !== next.sendPhase ||
    prev.sendHint !== next.sendHint ||
    prev.usageSheetOpen !== next.usageSheetOpen ||
    prev.highlightedMessageId !== next.highlightedMessageId ||
    prev.loading !== next.loading ||
    prev.error !== next.error ||
    prev.decisions.length !== next.decisions.length ||
    prev.messages.length !== next.messages.length ||
    !sameDraftAttachments(prev.draftAttachments, next.draftAttachments) ||
    !sameBanner(prev.banner, next.banner) ||
    !sameModelPicker(prev.modelPicker, next.modelPicker) ||
    !sameUsagePill(prev.usagePill, next.usagePill) ||
    !sameDigestRail(prev.digestRail, next.digestRail) ||
    !sameDigestSheet(prev.digestSheet, next.digestSheet) ||
    !sameButlerCompanion(prev.butlerCompanion, next.butlerCompanion) ||
    !sameScheduledSendView(prev.scheduledSend, next.scheduledSend)
  ) {
    return false;
  }
  for (let i = 0; i < prev.messages.length; i += 1) {
    if ((prev.messages[i].collapsed === true) !== (next.messages[i].collapsed === true)) {
      return false;
    }
  }
  return true;
}

export interface ChatScrollRequest {
  readonly immediate: boolean;
  readonly force: boolean;
}

export interface ChatDataFlusherOptions {
  readonly applyPatch: (patch: Record<string, unknown>, onCommitted?: () => void) => void;
  readonly onPatchCommitted?: () => void;
  readonly onScrollRequested?: (request: ChatScrollRequest) => void;
  readonly streamIntervalMs?: number;
  readonly now?: () => number;
  readonly scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  readonly scheduleMicrotask?: (fn: () => void) => void;
}

export interface ChatDataFlusher {
  push(data: ChatPageData): void;
  requestScroll(request: ChatScrollRequest): void;
  flushNow(): void;
  pause(): void;
  dispose(): void;
}

export function createChatDataFlusher(options: ChatDataFlusherOptions): ChatDataFlusher {
  const intervalMs = options.streamIntervalMs ?? DEFAULT_STREAM_FLUSH_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const scheduleTimer = options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));
  const scheduleMicrotask =
    options.scheduleMicrotask ??
    ((fn) => {
      void Promise.resolve().then(fn);
    });

  let disposed = false;
  let generation = 0;
  let lastCommitted: ChatPageData | null = null;
  let pending: ChatPageData | null = null;
  let pendingScroll: ChatScrollRequest | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let microtaskScheduled = false;
  let inFlightCommit = false;
  let lastFlushAt = 0;

  function mergeScroll(next: ChatScrollRequest): void {
    if (pendingScroll === null) {
      pendingScroll = next;
      return;
    }
    pendingScroll = {
      immediate: pendingScroll.immediate || next.immediate,
      force: pendingScroll.force || next.force
    };
  }

  function clearPendingTimer(): void {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  }

  function drainScroll(request: ChatScrollRequest | null): void {
    if (disposed || request === null) return;
    options.onScrollRequested?.(request);
  }

  function commit(): void {
    clearPendingTimer();
    microtaskScheduled = false;
    if (disposed) {
      pending = null;
      pendingScroll = null;
      return;
    }
    const next = pending;
    const scroll = pendingScroll;
    pending = null;
    pendingScroll = null;
    if (next === null) {
      drainScroll(scroll);
      return;
    }
    const patch = diffChatPageData(lastCommitted, next);
    lastCommitted = next;
    lastFlushAt = now();
    if (patch !== null) {
      inFlightCommit = true;
      const current = generation;
      options.applyPatch(patch, () => {
        if (disposed || current !== generation) return;
        inFlightCommit = false;
        options.onPatchCommitted?.();
        drainScroll(scroll);
        if (!disposed && pendingScroll !== null && pending === null && timerId === null && !microtaskScheduled) {
          const deferred = pendingScroll;
          pendingScroll = null;
          drainScroll(deferred);
        }
      });
    } else {
      drainScroll(scroll);
    }
  }

  function scheduleSoon(): void {
    if (microtaskScheduled) return;
    microtaskScheduled = true;
    const current = generation;
    scheduleMicrotask(() => {
      if (current !== generation || !microtaskScheduled) return;
      commit();
    });
  }

  function pause(): void {
    // A hidden page keeps its rendered data. Cancel queued work, but diff the next
    // view against the last setData payload so the native input stays untouched.
    generation += 1;
    clearPendingTimer();
    microtaskScheduled = false;
    inFlightCommit = false;
    pending = null;
    pendingScroll = null;
    lastFlushAt = 0;
  }

  return {
    push(data) {
      if (disposed) return;
      pending = data;

      // Initial paint and draft input commit synchronously so opening a page and typing stay instant.
      if (lastCommitted === null || lastCommitted.draft !== data.draft) {
        commit();
        return;
      }

      if (isPureStreamingUpdate(lastCommitted, data)) {
        const elapsed = now() - lastFlushAt;
        if (elapsed >= intervalMs) {
          clearPendingTimer();
          scheduleSoon();
        } else if (timerId === null && !microtaskScheduled) {
          timerId = scheduleTimer(() => {
            timerId = null;
            commit();
          }, Math.max(0, intervalMs - elapsed));
        }
        return;
      }

      // Non-streaming transitions (run finish/stop/fail, new message, decision, model picker)
      // coalesce within the current tick so multi-store updates land in a single setData.
      clearPendingTimer();
      scheduleSoon();
    },

    requestScroll(request) {
      if (disposed) return;
      mergeScroll(request);
      if (!inFlightCommit && pending === null && timerId === null && !microtaskScheduled) {
        const scroll = pendingScroll;
        pendingScroll = null;
        drainScroll(scroll);
      }
    },

    flushNow() {
      commit();
    },

    pause,

    dispose() {
      disposed = true;
      pause();
      lastCommitted = null;
    }
  };
}
