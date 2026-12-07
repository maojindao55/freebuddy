/**
 * Chat page (route `pages/chat/chat?conversationId=...`).
 *
 * Plain-text transcript. The composer, the stop control and the decision buttons are rendered only
 * when `canSend` is true (App write gate). There is no terminal affordance; every string is rendered
 * through `renderMessageText` as plain text.
 */

import {
  getPageRuntime,
  type DatasetEventLike,
  type InputEventLike,
  type ScrollToBottomOptions
} from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { readConversationId, ROUTES } from "../../services/pageViews";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import { createChatDataFlusher, type ChatDataFlusher } from "./chatPatch";
import { createChatController, EMPTY_MODEL_PICKER, type ChatController, type ChatPageData } from "./controller";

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
    headerInsets: { top: 0, height: 44, right: 104 }
  } as ChatPageData & ThemePageData & { headerInsets: ReturnType<typeof readHeaderInsets> },

  controller: null as ChatController | null,
  flusher: null as ChatDataFlusher | null,
  unsubscribeTheme: null as (() => void) | null,
  autoFollow: true,
  lastScrollTop: 0,
  lastAutoScrollAt: 0,
  lastBottomCheckAt: 0,
  viewportHeight: 667,
  pendingOlderAnchor: null as { anchorId: string; beforeTop: number } | null,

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
        this.setData(patch, () => {
          this.restoreOlderAnchorIfNeeded();
          onCommitted?.();
        });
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
      isWechatAdmin: () => session.auth.getState().mode === "wechat",
      isDemo: () => session.auth.getState().mode === "demo",
      runtime: chatRuntime,
      conversationId,
      setData: (data) => this.flusher?.push(data)
    });
  },

  onShow() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = attachPageTheme((patch) => this.setData(patch));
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
  },

  onBack() {
    const runtime = getPageRuntime();
    if (getCurrentPages().length > 1) runtime.navigateBack(1);
    else runtime.reLaunch(ROUTES.conversations);
  },

  onHide() {
    this.pendingOlderAnchor = null;
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
    this.flusher?.reset();
  },

  onUnload() {
    this.pendingOlderAnchor = null;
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

  onLoadOlder(_event: DatasetEventLike) {
    this.captureOlderAnchor();
    this.controller?.loadOlder();
  },

  onToggleMessageExpand(event: DatasetEventLike) {
    this.controller?.onToggleMessageExpand(event?.currentTarget?.dataset?.id);
  },

  onDraftInput(event: InputEventLike) {
    this.controller?.onDraftInput(event);
  },

  onSend() {
    this.controller?.onSend();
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
  }
});
