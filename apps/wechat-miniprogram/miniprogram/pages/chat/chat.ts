/**
 * Chat page (route `pages/chat/chat?conversationId=...`).
 *
 * Plain-text transcript. The composer, the stop control and the decision buttons are rendered only
 * when `canSend` is true (App write gate). There is no terminal affordance; every string is rendered
 * through `renderMessageText` as plain text.
 */

import { getPageRuntime, type DatasetEventLike, type InputEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { readConversationId } from "../../services/pageViews";
import { createChatController, type ChatController, type ChatPageData } from "./controller";

Page({
  data: {
    banner: {
      status: "signedOut",
      tone: "neutral",
      label: "",
      detail: "",
      canReconnect: false,
      needsCredential: true,
      terminal: true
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
    modeLabel: "只读",
    activeRun: null,
    decisions: []
  } as ChatPageData,

  controller: null as ChatController | null,

  onLoad(query: Record<string, unknown>) {
    const conversationId = readConversationId(query);
    if (conversationId === null) {
      // A chat page without a valid id has nothing to read; refusing here beats issuing a request
      // the protocol would reject anyway.
      getPageRuntime().showToast({ title: "缺少有效的会话 ID" });
      getPageRuntime().navigateBack(1);
      return;
    }
    const session = getAppSession();
    this.controller = createChatController({
      connection: session.connection,
      isWechatAdmin: () => session.auth.getState().mode === "wechat",
      runtime: getPageRuntime(),
      conversationId,
      setData: (data) => this.setData(data)
    });
  },

  onShow() {
    this.controller?.start();
  },

  onHide() {
    this.controller?.stop();
  },

  onUnload() {
    this.controller?.stop();
  },

  onPullDownRefresh() {
    this.controller?.refresh();
  },

  onLoadOlder(_event: DatasetEventLike) {
    this.controller?.loadOlder();
  },

  onDraftInput(event: InputEventLike) {
    this.controller?.onDraftInput(event);
  },

  onSend() {
    this.controller?.onSend();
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

  onToggleThinking(event: DatasetEventLike) {
    this.controller?.onToggleThinking(event?.currentTarget?.dataset?.key);
  }
});
