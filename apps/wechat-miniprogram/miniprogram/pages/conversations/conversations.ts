/**
 * Conversations page (route `pages/conversations/conversations`).
 *
 * Bounded list with cursor pagination. Pull-down refreshes the newest window; reaching the bottom
 * asks for the next page. Both are no-ops while the host is not reachable, and the store drops a
 * page that a newer fetch superseded.
 */

import { getPageRuntime, type DatasetEventLike, type InputEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { setChangedPageData } from "../../services/pagePatch";
import { createPairingClient, listWeChatComputers } from "../../services/pairingClient";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import {
  createConversationsController,
  type ConversationsController,
  type ConversationsPageData
} from "./controller";

// Only the visible rows need to cross the bridge. The toolbar and footers use counts.
function pickConversationsRenderData(data: ConversationsPageData) {
  const {
    items, butlerItems, recentItems, projectGroups: _groups, refreshing: _refreshing,
    refreshEnabled: _refreshEnabled, cursor: _cursor, ...view
  } = data;
  return {
    ...view,
    totalConversationCount: items.length,
    totalButlerCount: butlerItems.length,
    totalRecentCount: recentItems.length
  };
}

type PageData = ReturnType<typeof pickConversationsRenderData> & ThemePageData & { openingConversationId: string };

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
    hostName: "",
    hostOnline: false,
    showButlerGroup: false,
    canCreateButler: false,
    creatingButlerChat: false,
    openingConversationId: "",
    totalConversationCount: 0,
    totalButlerCount: 0,
    visibleButlerItems: [],
    hiddenButlerCount: 0,
    butlerExpanded: false,
    showAllButler: false,
    butlerHasRunning: false,
    butlerHasUnread: false,
    butlerHasPendingDecision: false,
    butlerIconSrc: "/assets/agents/bilibili.png",
    visibleProjectGroups: [],
    hiddenProjectCount: 0,
    showAllProjects: false,
    totalRecentCount: 0,
    visibleRecentItems: [],
    hiddenRecentCount: 0,
    showAllRecent: false,
    totalProjectCount: 0,
    hasContent: false,
    loading: false,
    hasMore: false,
    truncated: false,
    error: null,
    empty: false,
    emptyMessage: "",
    loadMoreEnabled: false,
    canOpenCreate: false,
    createForm: null,
    canSubmitCreate: false,
    canConfirmCreate: false,
    createPending: false,
    createUnknown: false,
    createError: null
  } as PageData,

  controller: null as ConversationsController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad() {
    const session = getAppSession();
    const pairingClient = createPairingClient({ api: session.api, environment: session.environment });
    this.controller = createConversationsController({
      connection: session.connection,
      runtime: getPageRuntime(),
      listComputers: () => listWeChatComputers(session.auth, pairingClient),
      setOpeningConversation: (openingConversationId) => this.setData({ openingConversationId }),
      setData: (data) => setChangedPageData(this, pickConversationsRenderData(data))
    });
  },

  onShow() {
    if (this.data.openingConversationId) this.setData({ openingConversationId: "" });
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = attachPageTheme((patch) => setChangedPageData(this, patch));
    this.controller?.start();
  },

  onHide() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
  },

  onUnload() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
  },

  onPullDownRefresh() {
    this.controller?.refresh();
  },

  onReachBottom() {
    this.controller?.loadMore();
  },

  onOpenConversation(event: DatasetEventLike) {
    const id = event.currentTarget.dataset.id;
    if (typeof id === "string") {
      this.controller?.openConversation(id);
    }
  },

  onOpenHome() {
    this.controller?.openHome();
  },

  onOpenButlerWorkbench() {
    this.controller?.openButlerWorkbench();
  },

  onCreateButlerChat() {
    void this.controller?.createButlerChat();
  },

  onToggleButlerGroup() {
    this.controller?.toggleButlerGroup();
  },

  onToggleShowAllButler() {
    this.controller?.toggleShowAllButler();
  },

  onSelectCreateMode(event: DatasetEventLike) {
    this.controller?.selectCreateMode(event.currentTarget.dataset.mode);
  },

  onLoadMore(_event: DatasetEventLike) {
    this.controller?.loadMore();
  },

  onReconnect() {
    this.controller?.reconnect();
  },

  onOpenCreate() {
    this.controller?.openCreate();
  },

  onOpenCreateInProject(event: DatasetEventLike) {
    const projectId = event.currentTarget.dataset.projectId;
    if (typeof projectId === "string" && projectId.length > 0) {
      this.controller?.openCreate(projectId);
    }
  },

  onCloseCreate() {
    this.controller?.closeCreate();
  },

  onDismissCreateError() {
    this.controller?.dismissCreateError();
  },

  onToggleProject(event: DatasetEventLike) {
    const projectId = event.currentTarget.dataset.projectId;
    if (typeof projectId === "string" && projectId.length > 0) {
      this.controller?.toggleProject(projectId);
    }
  },

  onShowAllInProject(event: DatasetEventLike) {
    const projectId = event.currentTarget.dataset.projectId;
    if (typeof projectId === "string" && projectId.length > 0) {
      this.controller?.showAllInProject(projectId);
    }
  },

  onLoadMoreInProject(event: DatasetEventLike) {
    const projectId = event.currentTarget.dataset.projectId;
    if (typeof projectId === "string" && projectId.length > 0) {
      this.controller?.loadMoreInProject(projectId);
    }
  },

  onToggleShowAllProjects() {
    this.controller?.toggleShowAllProjects();
  },

  onToggleShowAllRecent() {
    this.controller?.toggleShowAllRecent();
  },

  onAgentAvatarError(event: DatasetEventLike) {
    this.controller?.onAgentAvatarError(event.currentTarget.dataset.key);
  },

  onLoadProjects() {
    this.controller?.loadChoices("projects");
  },

  onLoadAgents() {
    this.controller?.loadChoices("agents");
  },

  onSelectProject(event: InputEventLike) {
    this.controller?.selectChoice("projects", event.detail.value);
  },

  onSelectAgent(event: InputEventLike) {
    this.controller?.selectChoice("agents", event.detail.value);
  },

  onCreateTitle(event: InputEventLike) {
    this.controller?.setCreateTitle(event.detail.value);
  },

  onSubmitCreate() {
    this.controller?.submitCreate();
  },

  onConfirmCreate() {
    this.controller?.confirmCreate();
  }
});
