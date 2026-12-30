/**
 * Chat page (route `pages/chat/chat?conversationId=...`).
 *
 * Plain-text transcript. Writes require `canSend` even when the disabled input is retained across
 * a reconnect. There is no terminal affordance; every string is rendered
 * through `renderMessageText` as plain text.
 */

import {
  getPageRuntime,
  type DatasetEventLike,
  type InputEventLike,
  type ScrollToBottomOptions
} from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { setChangedPageData } from "../../services/pagePatch";
import { readConversationId, readMessageId, ROUTES } from "../../services/pageViews";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import { createChatDataFlusher, type ChatDataFlusher } from "./chatPatch";
import {
  createChatController,
  EMPTY_CHAT_BUTLER_COMPANION,
  EMPTY_CHAT_SCHEDULED_SEND,
  EMPTY_DIGEST_RAIL,
  EMPTY_DIGEST_SHEET,
  EMPTY_MODEL_PICKER,
  type ChatController,
  type ChatPageData
} from "./controller";

interface TouchPointLike {
  readonly clientX?: number;
  readonly clientY?: number;
}

interface TouchEventLike {
  readonly touches?: readonly TouchPointLike[];
  readonly changedTouches?: readonly TouchPointLike[];
}

function readTouchPoint(event: TouchEventLike | undefined): { clientX: number; clientY: number } | null {
  const point = event?.touches?.[0] ?? event?.changedTouches?.[0];
  if (!point || typeof point.clientX !== "number" || typeof point.clientY !== "number") {
    return null;
  }
  return { clientX: point.clientX, clientY: point.clientY };
}

function readViewportHeight(): number {
  const window = wx.getWindowInfo?.() ?? wx.getSystemInfoSync();
  return window.windowHeight || 667;
}

function readHeaderInsets() {
  const window = wx.getWindowInfo?.() ?? wx.getSystemInfoSync();
  const capsule = wx.getMenuButtonBoundingClientRect?.();
  const top = window.statusBarHeight || 0;
  if (!capsule || capsule.height <= 0 || capsule.top < top || capsule.left <= 0 || capsule.left >= window.windowWidth) {
    return { top, height: 44, right: 104 };
  }
  return {
    top,
    height: Math.max(44, capsule.height + 2 * (capsule.top - top)),
    right: window.windowWidth - capsule.left + 8
  };
}

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    banner: {
      status: "signedOut",
      tone: "neutral",
      label: "",
      detail: "",
      canReconnect: false,
      needsCredential: true,
      terminal: true,
      floating: false
    },
    conversationId: "",
    title: "",
    subtitle: "",
    messages: [],
    loading: false,
    hasMore: false,
    loadedOlder: false,
    truncated: false,
    error: null,
    empty: false,
    emptyMessage: "",
    loadOlderEnabled: false,
    readonlyNotice: "",
    canSend: false,
    showComposer: false,
    canAttach: false,
    draftAttachments: [],
    attachmentPickerOpen: false,
    imageGallery: null,
    galleryZoomed: false,
    draft: "",
    sendPhase: null,
    sendHint: "",
    canSubmit: false,
    canPickModel: false,
    modelPicker: EMPTY_MODEL_PICKER,
    modeLabel: "",
    activeRun: null,
    decisions: [],
    usagePill: null,
    usageSheetOpen: false,
    digestRail: EMPTY_DIGEST_RAIL,
    digestSheet: EMPTY_DIGEST_SHEET,
    butlerCompanion: EMPTY_CHAT_BUTLER_COMPANION,
    scheduledSend: EMPTY_CHAT_SCHEDULED_SEND,
    highlightedMessageId: "",
    composerFocused: false,
    composerMultiline: false,
    composerScrollable: false,
    headerInsets: { top: 0, height: 44, right: 104 }
  } as ChatPageData & ThemePageData & {
    galleryZoomed: boolean;
    composerFocused: boolean;
    composerMultiline: boolean;
    composerScrollable: boolean;
    headerInsets: ReturnType<typeof readHeaderInsets>;
  },

  controller: null as ChatController | null,
  flusher: null as ChatDataFlusher | null,
  unsubscribeTheme: null as (() => void) | null,
  autoFollow: true,
  lastScrollTop: 0,
  lastAutoScrollAt: 0,
  lastBottomCheckAt: 0,
  lastActiveCheckAt: 0,
  viewportHeight: 667,
  pendingOlderAnchor: null as { anchorId: string; beforeTop: number } | null,
  pendingJumpAnchorId: null as string | null,
  jumpPatchPending: false,
  topicAnchors: [] as Array<{ topicIndex: number; docTop: number }>,
  lastAnchorMeasureKey: "",
  railTouch: {
    mode: "idle" as "idle" | "pending" | "scrub" | "cancelled",
    startX: 0,
    startY: 0,
    railRect: null as { right: number; top: number; height: number } | null,
    holdTimer: null as ReturnType<typeof setTimeout> | null,
    lastScrubIndex: null as number | null
  },

  captureOlderAnchor() {
    if (!this.data.loadOlderEnabled || !this.data.messages.length) {
      this.pendingOlderAnchor = null;
      return;
    }
    const anchorId = this.data.messages[0]?.anchorId;
    if (!anchorId || typeof wx === "undefined" || typeof wx.createSelectorQuery !== "function") {
      this.pendingOlderAnchor = null;
      return;
    }
    wx.createSelectorQuery()
      .in(this)
      .select(`#msg-${anchorId}`)
      .boundingClientRect((rect) => {
        if (rect && typeof rect.top === "number") {
          this.pendingOlderAnchor = { anchorId, beforeTop: rect.top };
        }
      })
      .exec();
  },

  restoreOlderAnchorIfNeeded() {
    const anchor = this.pendingOlderAnchor;
    if (!anchor) return;
    const firstAnchorId = this.data.messages[0]?.anchorId;
    if (firstAnchorId === anchor.anchorId) {
      if (!this.data.loading) {
        this.pendingOlderAnchor = null;
      }
      return;
    }
    this.pendingOlderAnchor = null;
    if (typeof wx === "undefined" || typeof wx.createSelectorQuery !== "function") {
      return;
    }
    const query = wx.createSelectorQuery().in(this);
    query.select(`#msg-${anchor.anchorId}`).boundingClientRect();
    query.selectViewport().scrollOffset();
    query.exec((results) => {
      const rect = Array.isArray(results) ? (results[0] as { top?: number } | null) : null;
      const viewport = Array.isArray(results) ? (results[1] as { scrollTop?: number } | null) : null;
      if (
        rect &&
        viewport &&
        typeof rect.top === "number" &&
        typeof viewport.scrollTop === "number"
      ) {
        const scrollTop = Math.max(0, Math.round(viewport.scrollTop + (rect.top - anchor.beforeTop)));
        this.autoFollow = false;
        this.lastAutoScrollAt = Date.now();
        wx.pageScrollTo?.({ scrollTop, duration: 0, fail: () => undefined });
      }
    });
  },

  scrollToPendingJumpAnchorIfNeeded() {
    const anchorId = this.pendingJumpAnchorId;
    if (!anchorId) return;
    this.pendingJumpAnchorId = null;
    if (typeof wx === "undefined" || typeof wx.createSelectorQuery !== "function") {
      return;
    }
    const headerOffset = this.data.headerInsets.top + this.data.headerInsets.height + 12;
    const query = wx.createSelectorQuery().in(this);
    query.select(`#msg-${anchorId}`).boundingClientRect();
    query.selectViewport().scrollOffset();
    query.exec((results) => {
      const rect = Array.isArray(results) ? (results[0] as { top?: number } | null) : null;
      const viewport = Array.isArray(results) ? (results[1] as { scrollTop?: number } | null) : null;
      if (
        rect &&
        viewport &&
        typeof rect.top === "number" &&
        typeof viewport.scrollTop === "number"
      ) {
        const scrollTop = Math.max(0, Math.round(viewport.scrollTop + rect.top - headerOffset));
        this.autoFollow = false;
        this.lastAutoScrollAt = Date.now();
        wx.pageScrollTo?.({ scrollTop, duration: 220, fail: () => undefined });
      }
    });
  },

  requestJumpToAnchor(anchorId: string) {
    this.autoFollow = false;
    this.pendingJumpAnchorId = anchorId;
    this.flusher?.flushNow();
    if (!this.jumpPatchPending && this.pendingJumpAnchorId === anchorId) {
      this.scrollToPendingJumpAnchorIfNeeded();
    }
  },

  scheduleTopicAnchorMeasure() {
    if (!this.data.digestRail.visible || typeof wx === "undefined" || typeof wx.createSelectorQuery !== "function") {
      this.topicAnchors = [];
      this.lastAnchorMeasureKey = "";
      return;
    }
    const msgs = this.data.messages;
    const topics = this.data.digestSheet.topics;
    const expandedCount = msgs.reduce((acc, item) => acc + (item.expandable && !item.collapsed ? 1 : 0), 0);
    const sig = `${msgs.length}:${msgs[0]?.id ?? ""}:${msgs[msgs.length - 1]?.id ?? ""}:${topics.length}:${expandedCount}`;
    if (sig === this.lastAnchorMeasureKey) return;
    this.lastAnchorMeasureKey = sig;

    const anchorByMessageId = new Map<string, string>();
    for (const msg of msgs) {
      if (msg.anchorId) {
        anchorByMessageId.set(msg.id, msg.anchorId);
      }
    }
    const targets: Array<{ topicIndex: number; anchorId: string }> = [];
    for (const topic of topics) {
      const anchorId = anchorByMessageId.get(topic.startMessageId);
      if (anchorId) {
        targets.push({ topicIndex: topic.index, anchorId });
      }
    }
    if (targets.length === 0) {
      this.topicAnchors = [];
      return;
    }

    const query = wx.createSelectorQuery().in(this);
    for (const target of targets) {
      query.select(`#msg-${target.anchorId}`).boundingClientRect();
    }
    query.selectViewport().scrollOffset();
    query.exec((results) => {
      if (!Array.isArray(results) || results.length !== targets.length + 1) return;
      const viewport = results[targets.length] as { scrollTop?: number } | null;
      const scrollTop = typeof viewport?.scrollTop === "number" ? viewport.scrollTop : 0;
      const anchors: Array<{ topicIndex: number; docTop: number }> = [];
      for (let i = 0; i < targets.length; i += 1) {
        const rect = results[i] as { top?: number } | null;
        if (rect && typeof rect.top === "number") {
          anchors.push({ topicIndex: targets[i].topicIndex, docTop: rect.top + scrollTop });
        }
      }
      this.topicAnchors = anchors;
    });
  },

  clearRailHoldTimer() {
    if (this.railTouch.holdTimer !== null) {
      clearTimeout(this.railTouch.holdTimer);
      this.railTouch.holdTimer = null;
    }
  },

  topicIndexFromY(clientY: number): number {
    const total = this.data.digestRail.totalTopics;
    const rect = this.railTouch.railRect;
    if (total <= 1 || !rect || rect.height <= 0) {
      return Math.max(0, total - 1);
    }
    const ratio = Math.max(0, Math.min(0.9999, (clientY - rect.top) / rect.height));
    return Math.min(total - 1, Math.floor(ratio * total));
  },

  onLoad(query: Record<string, unknown>) {
    this.viewportHeight = readViewportHeight();
    this.setData({ headerInsets: readHeaderInsets() });
    const conversationId = readConversationId(query);
    if (conversationId === null) {
      // A chat page without a valid id has nothing to read; refusing here beats issuing a request
      // the protocol would reject anyway.
      getPageRuntime().showToast({ title: "缺少有效的会话 ID" });
      this.onBack();
      return;
    }
    const baseRuntime = getPageRuntime();
    this.flusher = createChatDataFlusher({
      applyPatch: (patch, onCommitted) => {
        const nextPatch =
          patch.draft === "" && (this.data.composerMultiline || this.data.composerScrollable)
            ? { ...patch, composerMultiline: false, composerScrollable: false }
            : patch;
        this.jumpPatchPending = true;
        this.setData(nextPatch, onCommitted);
      },
      onPatchCommitted: () => {
        this.jumpPatchPending = false;
        this.restoreOlderAnchorIfNeeded();
        this.scrollToPendingJumpAnchorIfNeeded();
        this.scheduleTopicAnchorMeasure();
      },
      onScrollRequested: (request) => {
        if (!request.force && !this.autoFollow) {
          return;
        }
        if (request.force) {
          this.autoFollow = true;
        }
        this.lastAutoScrollAt = Date.now();
        baseRuntime.scrollToBottom?.({ immediate: request.immediate, force: request.force });
      }
    });
    const chatRuntime = {
      ...baseRuntime,
      scrollToBottom: (options?: ScrollToBottomOptions) => {
        this.flusher?.requestScroll({
          immediate: options?.immediate === true,
          force: options?.force === true
        });
      }
    };
    const session = getAppSession();
    this.controller = createChatController({
      connection: session.connection,
      initialMessageId: readMessageId(query),
      api: session.api,
      isWechatAdmin: () => session.auth.getState().mode === "wechat",
      isDemo: () => session.auth.getState().mode === "demo",
      runtime: chatRuntime,
      conversationId,
      setData: (data) => this.flusher?.push(data),
      onScrollToAnchor: (anchorId) => this.requestJumpToAnchor(anchorId)
    });
  },

  onShow() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = attachPageTheme((patch) => setChangedPageData(this, patch));
    this.controller?.start();
  },

  onResize() {
    this.viewportHeight = readViewportHeight();
    this.setData({ headerInsets: readHeaderInsets() });
  },

  onPageScroll(event: { scrollTop?: number }) {
    const scrollTop = typeof event?.scrollTop === "number" ? event.scrollTop : 0;
    const now = Date.now();
    if (scrollTop < this.lastScrollTop - 24 && now - this.lastAutoScrollAt > 200) {
      this.autoFollow = false;
    } else if (!this.autoFollow && scrollTop > this.lastScrollTop && now - this.lastBottomCheckAt >= 150) {
      this.lastBottomCheckAt = now;
      if (typeof wx !== "undefined" && typeof wx.createSelectorQuery === "function") {
        wx.createSelectorQuery()
          .in(this)
          .select(".chat-page")
          .boundingClientRect((rect) => {
            if (rect && typeof rect.bottom === "number" && rect.bottom <= this.viewportHeight + 80) {
              this.autoFollow = true;
            }
          })
          .exec();
      }
    }
    this.lastScrollTop = scrollTop;
    if (this.topicAnchors.length > 0 && now - this.lastActiveCheckAt >= 180 && now - this.lastAutoScrollAt > 350) {
      this.lastActiveCheckAt = now;
      const probeY = scrollTop + this.data.headerInsets.top + this.data.headerInsets.height + 120;
      let bestIndex = this.topicAnchors[0].topicIndex;
      for (const anchor of this.topicAnchors) {
        if (anchor.docTop <= probeY) {
          bestIndex = anchor.topicIndex;
        } else {
          break;
        }
      }
      this.controller?.setActiveTopicIndex(bestIndex);
    }
  },

  onBack() {
    const runtime = getPageRuntime();
    if (getCurrentPages().length > 1) runtime.navigateBack(1);
    else runtime.reLaunch(ROUTES.conversations);
  },

  onHide() {
    this.clearRailHoldTimer();
    this.railTouch.mode = "idle";
    this.railTouch.lastScrubIndex = null;
    this.pendingOlderAnchor = null;
    this.pendingJumpAnchorId = null;
    this.jumpPatchPending = false;
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
    this.flusher?.pause();
  },

  onUnload() {
    this.clearRailHoldTimer();
    this.railTouch.mode = "idle";
    this.railTouch.lastScrubIndex = null;
    this.pendingOlderAnchor = null;
    this.pendingJumpAnchorId = null;
    this.jumpPatchPending = false;
    this.lastAnchorMeasureKey = "";
    this.topicAnchors = [];
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
    this.flusher?.dispose();
    this.flusher = null;
  },

  onPullDownRefresh() {
    this.pendingOlderAnchor = null;
    this.controller?.refresh();
  },

  onRetryMessages() {
    this.controller?.retryMessages();
  },

  onLoadOlder(_event: DatasetEventLike) {
    this.captureOlderAnchor();
    this.controller?.loadOlder();
  },

  onToggleMessageExpand(event: DatasetEventLike) {
    this.controller?.onToggleMessageExpand(event?.currentTarget?.dataset?.id);
  },

  onComposerFocus() {
    if (!this.data.composerFocused) {
      this.setData({ composerFocused: true });
    }
  },

  onComposerBlur() {
    if (this.data.composerFocused) {
      this.setData({ composerFocused: false });
    }
  },

  onComposerLineChange(event: { readonly detail?: { readonly lineCount?: number; readonly heightRpx?: number } }) {
    const rawLines = event?.detail?.lineCount;
    const rawHeightRpx = event?.detail?.heightRpx;
    const lineCount = typeof rawLines === "number" && Number.isFinite(rawLines) ? rawLines : 1;
    const heightRpx = typeof rawHeightRpx === "number" && Number.isFinite(rawHeightRpx) ? rawHeightRpx : 0;
    const nextMultiline = lineCount > 1;
    const nextScrollable = lineCount >= 5 || heightRpx >= 220;
    if (
      nextMultiline !== this.data.composerMultiline ||
      nextScrollable !== this.data.composerScrollable
    ) {
      this.setData({
        composerMultiline: nextMultiline,
        composerScrollable: nextScrollable
      });
    }
  },

  onDraftInput(event: InputEventLike) {
    this.controller?.onDraftInput(event);
  },

  onSend(event?: InputEventLike) {
    this.controller?.onSend(event);
  },

  onOpenAttachPicker() {
    this.controller?.onOpenAttachPicker();
  },

  onCloseAttachPicker() {
    this.controller?.onCloseAttachPicker();
  },

  onPickImageAttachment() {
    this.controller?.onPickImageAttachment();
  },

  onPickFileAttachment() {
    this.controller?.onPickFileAttachment();
  },

  onRemoveDraftAttachment(event: DatasetEventLike) {
    this.controller?.onRemoveDraftAttachment(event?.currentTarget?.dataset?.id);
  },

  onRetryDraftAttachment(event: DatasetEventLike) {
    this.controller?.onRetryDraftAttachment(event?.currentTarget?.dataset?.id);
  },

  onPreviewMessageImage(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.onPreviewMessageImage(dataset.id, dataset.key, dataset.kind === "original");
  },

  onGalleryChange(event: { detail: { current: number } }) {
    const { current } = event.detail;
    if (!Number.isInteger(current) || current === this.data.imageGallery?.current) return;
    if (this.data.galleryZoomed) this.setData({ galleryZoomed: false });
    this.controller?.onGalleryChange(current);
  },

  onGalleryScale(event: DatasetEventLike & { detail: { scale: number } }) {
    const gallery = this.data.imageGallery;
    if (!gallery || gallery.items[gallery.current].attachmentId !== event.currentTarget.dataset.id) return;
    const galleryZoomed = event.detail.scale > 1.01;
    if (galleryZoomed !== this.data.galleryZoomed) this.setData({ galleryZoomed });
  },

  onGalleryTouchMove() {
    // Keep gestures inside the viewer instead of scrolling the conversation behind it.
  },

  onDownloadGalleryOriginal(event: DatasetEventLike) {
    this.controller?.onDownloadGalleryOriginal(event.currentTarget.dataset.id);
  },

  onCloseImageGallery() {
    if (this.data.galleryZoomed) this.setData({ galleryZoomed: false });
    this.controller?.onCloseImageGallery();
  },

  onGalleryImageError(event: DatasetEventLike) {
    this.controller?.onGalleryImageError(event.currentTarget.dataset.id);
  },

  onMessageImageError(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.onMessageImageError(dataset.id, dataset.key);
  },

  onOpenMessageAttachment(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.onOpenMessageAttachment(dataset.id, dataset.key);
  },

  onForwardMessageAttachment(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.onForwardMessageAttachment(dataset.id, dataset.key);
  },

  onOpenModelPicker() {
    this.controller?.onOpenModelPicker();
  },

  onCloseModelPicker() {
    this.controller?.onCloseModelPicker();
  },

  onSelectModel(event: DatasetEventLike) {
    this.controller?.onSelectModel(event?.currentTarget?.dataset?.id);
  },

  onStopRun(_event: DatasetEventLike) {
    this.controller?.onStopRun();
  },

  onConfirmStop(_event: DatasetEventLike) {
    this.controller?.onConfirmStop();
  },

  onApproveDecision(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.onApproveDecision(dataset.id, dataset.kind);
  },

  onDenyDecision(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.onDenyDecision(dataset.id, dataset.kind);
  },

  onConfirmDecision(event: DatasetEventLike) {
    this.controller?.onConfirmDecision(event?.currentTarget?.dataset?.id);
  },

  onAgentAvatarError(event: DatasetEventLike) {
    this.controller?.onAgentAvatarError(event?.currentTarget?.dataset?.key);
  },

  onOpenUsage() {
    this.controller?.onOpenUsage();
  },

  onRefreshUsage() {
    this.controller?.onRefreshUsage();
  },

  onCloseUsage() {
    this.controller?.onCloseUsage();
  },

  onOpenDigest() {
    this.controller?.onOpenDigest();
  },

  onCloseDigest() {
    this.controller?.onCloseDigest();
  },

  onSelectDigestTopic(event: DatasetEventLike) {
    this.controller?.onSelectDigestTopic(event?.currentTarget?.dataset?.id);
  },

  onDigestRailTouchStart(event: TouchEventLike) {
    this.clearRailHoldTimer();
    const point = readTouchPoint(event);
    if (!point || !this.data.digestRail.visible) {
      this.railTouch.mode = "idle";
      return;
    }
    this.railTouch.mode = "pending";
    this.railTouch.startX = point.clientX;
    this.railTouch.startY = point.clientY;
    this.railTouch.lastScrubIndex = null;

    if (typeof wx !== "undefined" && typeof wx.createSelectorQuery === "function") {
      wx.createSelectorQuery()
        .in(this)
        .select(".digest-rail")
        .boundingClientRect((rect) => {
          if (rect && typeof rect.top === "number" && typeof rect.height === "number" && typeof rect.right === "number") {
            this.railTouch.railRect = { right: rect.right, top: rect.top, height: rect.height };
          }
        })
        .exec();
    }

    this.railTouch.holdTimer = setTimeout(() => {
      this.railTouch.holdTimer = null;
      if (this.railTouch.mode !== "pending") return;
      this.railTouch.mode = "scrub";
      const idx = this.topicIndexFromY(this.railTouch.startY);
      this.railTouch.lastScrubIndex = idx;
      this.controller?.onScrubDigest(idx);
    }, 140);
  },

  onDigestRailTouchMove(event: TouchEventLike) {
    const point = readTouchPoint(event);
    if (!point) return;

    if (this.railTouch.mode === "pending") {
      const dx = point.clientX - this.railTouch.startX;
      const dy = point.clientY - this.railTouch.startY;
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy)) {
        this.clearRailHoldTimer();
        this.railTouch.mode = "cancelled";
        return;
      }
      if (Math.abs(dy) > 10) {
        this.clearRailHoldTimer();
        this.railTouch.mode = "scrub";
      } else {
        return;
      }
    }

    if (this.railTouch.mode !== "scrub") return;

    const cancelRight = (this.railTouch.railRect?.right ?? this.railTouch.startX) + 72;
    if (point.clientX > cancelRight) {
      if (this.railTouch.lastScrubIndex !== null) {
        this.railTouch.lastScrubIndex = null;
        this.controller?.onScrubDigest(null);
      }
      return;
    }

    const idx = this.topicIndexFromY(point.clientY);
    if (idx !== this.railTouch.lastScrubIndex) {
      this.railTouch.lastScrubIndex = idx;
      this.controller?.onScrubDigest(idx);
    }
  },

  onDigestRailTouchEnd() {
    this.clearRailHoldTimer();
    const mode = this.railTouch.mode;
    const commitIndex = this.railTouch.lastScrubIndex;
    this.railTouch.mode = "idle";
    this.railTouch.lastScrubIndex = null;
    if (mode === "pending") {
      this.controller?.onOpenDigest();
    } else if (mode === "scrub") {
      this.controller?.onCommitScrubDigest(commitIndex);
    }
  },

  onDigestRailTouchCancel() {
    this.clearRailHoldTimer();
    const wasScrub = this.railTouch.mode === "scrub";
    this.railTouch.mode = "idle";
    this.railTouch.lastScrubIndex = null;
    if (wasScrub) {
      this.controller?.onScrubDigest(null);
    }
  },

  onOpenButlerWorkbench() {
    this.controller?.onOpenButlerWorkbench();
  },

  onApproveButlerInbox(event: DatasetEventLike) {
    this.controller?.onApproveButlerInbox(event?.currentTarget?.dataset?.id);
  },

  onDismissButlerInbox(event: DatasetEventLike) {
    this.controller?.onDismissButlerInbox(event?.currentTarget?.dataset?.id);
  },

  onOpenButlerTarget(event: DatasetEventLike) {
    this.controller?.onOpenButlerTarget(event?.currentTarget?.dataset?.id);
  },

  onInspectButlerWorktree(event: DatasetEventLike) {
    this.controller?.onInspectButlerWorktree(event?.currentTarget?.dataset?.id);
  },

  onCancelButlerDispatch(event: DatasetEventLike) {
    this.controller?.onCancelButlerDispatch(event?.currentTarget?.dataset?.id);
  },

  onApplyButlerWorktree(event: DatasetEventLike) {
    this.controller?.onApplyButlerWorktree(event?.currentTarget?.dataset?.id);
  },

  onTapSchedulePill() {
    this.controller?.onTapSchedulePill();
  },

  onClearArmedSchedule() {
    this.controller?.onClearArmedSchedule();
  },

  onCloseSchedulePicker() {
    this.controller?.onCloseSchedulePicker();
  },

  onSelectSchedulePreset(event: DatasetEventLike) {
    this.controller?.onSelectSchedulePreset(event?.currentTarget?.dataset?.id);
  },

  onSelectScheduleQuotaReset() {
    this.controller?.onSelectScheduleQuotaReset();
  },

  onScheduleDateChange(event: InputEventLike) {
    this.controller?.onScheduleDateChange(event);
  },

  onScheduleTimeChange(event: InputEventLike) {
    this.controller?.onScheduleTimeChange(event);
  },

  onConfirmCustomSchedule() {
    this.controller?.onConfirmCustomSchedule();
  },

  onCloseScheduleDetail() {
    this.controller?.onCloseScheduleDetail();
  },

  onSendScheduledNow() {
    this.controller?.onSendScheduledNow();
  },

  onEditScheduledSend() {
    this.controller?.onEditScheduledSend();
  },

  onCancelScheduledSend() {
    this.controller?.onCancelScheduledSend();
  }
});
