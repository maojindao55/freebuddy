import { getPageRuntime, type DatasetEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { setChangedPageData } from "../../services/pagePatch";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import { createHomeController, pickHomeRenderData, type HomeController, type HomeRenderData } from "./controller";
import { createPairingClient, listWeChatComputers } from "../../services/pairingClient";
import { EMPTY_USAGE_CARD } from "../../services/usageView";
import { EMPTY_HOME_BRIEF_CARD } from "../../services/briefView";
import { EMPTY_HOME_BUTLER_CARD } from "../../services/butlerView";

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

type PageData = HomeRenderData & ThemePageData & {
  readonly showComputers: boolean;
  readonly headerInsets: ReturnType<typeof readHeaderInsets>;
};

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    showComputers: false,
    headerInsets: { top: 0, height: 44, right: 104 },
    computers: [],
    computersLoading: false,
    computersError: "",
    currentComputerName: "",
    activeRunCount: 0,
    pendingDecisionCount: 0,
    projectCount: 0,
    agentCount: 0,
    isIdleReady: false,
    awaitingPairedHost: false,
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
    hasHost: false,
    hostTitle: "",
    hostTone: "neutral",
    remoteEnabled: false,
    pendingDecisions: [],
    activeTasks: [],
    activeRuns: [],
    unreadConversations: [],
    recentConversations: [],
    conversationsLoading: false,
    conversationsError: null,
    showConversationGuide: false,
    usageUnavailableText: "",
    hasPendingDecisions: false,
    canWrite: false,
    isDemoConnection: false,
    selectedHostId: "",
    canOpenPairing: false,
    showInstallGuide: false,
    hostStatusError: null,
    usage: EMPTY_USAGE_CARD,
    brief: EMPTY_HOME_BRIEF_CARD,
    butler: EMPTY_HOME_BUTLER_CARD
  } as PageData,

  controller: null as HomeController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad() {
    this.setData({ headerInsets: readHeaderInsets() });
    const session = getAppSession();
    const pairingClient = createPairingClient({ api: session.api, environment: session.environment });
    this.controller = createHomeController({
      connection: session.connection,
      dev: session.dev,
      auth: session.auth,
      runtime: getPageRuntime(),
      environmentName: session.environment.name,
      api: session.api,
      environment: session.environment,
      listComputers: () => listWeChatComputers(session.auth, pairingClient),
      preloadConversations: true,
      loadUsage: true,
      loadBrief: true,
      loadButler: true,
      setData: (data) => setChangedPageData(this, pickHomeRenderData(data))
    });
  },

  onShow() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = attachPageTheme((patch) => setChangedPageData(this, patch));
    this.controller?.start();
  },

  onHide() {
    if (this.data.showComputers) {
      this.setData({ showComputers: false });
    }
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

  onReconnect(_event: DatasetEventLike) {
    this.controller?.reconnect();
  },

  onOpenConversations(_event: DatasetEventLike) {
    this.controller?.openConversations();
  },

  onOpenSettings(_event: DatasetEventLike) {
    this.controller?.openSettings();
  },

  onOpenComputers(_event: DatasetEventLike) {
    this.controller?.openComputers();
  },

  onOpenPairing(_event: DatasetEventLike) {
    this.controller?.openPairing();
  },

  onToggleComputers() {
    if (this.data.showInstallGuide) {
      this.controller?.openPairing();
      return;
    }
    this.setData({ showComputers: !this.data.showComputers });
  },

  onCloseComputers() {
    this.setData({ showComputers: false });
  },

  onComputerSheetTap() {},

  onResize() {
    this.setData({ headerInsets: readHeaderInsets() });
  },

  onSelectComputer(event: DatasetEventLike) {
    if (this.controller?.selectComputer(event.currentTarget?.dataset?.id)) {
      this.setData({ showComputers: false });
    }
  },

  onOpenRun(event: DatasetEventLike) {
    this.controller?.openRunConversation(event?.currentTarget?.dataset?.conversationId);
  },

  onOpenUnread(event: DatasetEventLike) {
    this.controller?.openUnreadConversation(event?.currentTarget?.dataset?.conversationId);
  },

  onOpenRecent(event: DatasetEventLike) {
    this.controller?.openRecentConversation(event?.currentTarget?.dataset?.conversationId);
  },

  onRetryConversations() {
    this.controller?.refresh();
  },

  onOpenTask(event: DatasetEventLike) {
    this.controller?.openTaskConversation(event?.currentTarget?.dataset?.taskId);
  },

  onOpenDecision(event: DatasetEventLike) {
    this.controller?.openDecisionConversation(event?.currentTarget?.dataset?.id);
  },

  onMarkAllRead() {
    this.controller?.markAllRead();
  },

  onApproveDecision(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.approveDecision(dataset.id, dataset.kind);
  },

  onDenyDecision(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.denyDecision(dataset.id, dataset.kind);
  },

  onConfirmDecision(event: DatasetEventLike) {
    this.controller?.confirmDecision(event?.currentTarget?.dataset?.id);
  },

  onAgentAvatarError(event: DatasetEventLike) {
    this.controller?.onAgentAvatarError(event?.currentTarget?.dataset?.key);
  },

  onToggleUsage(event: DatasetEventLike) {
    this.controller?.toggleUsageProvider(event?.currentTarget?.dataset?.provider);
  },

  onRefreshUsage() {
    this.controller?.refreshUsage();
  },

  onOpenBrief(event: DatasetEventLike) {
    this.controller?.openBrief(event?.currentTarget?.dataset?.date);
  },

  onOpenButler(event: DatasetEventLike) {
    this.controller?.openButler(event?.currentTarget?.dataset?.tab);
  },

  onOpenButlerChat() {
    this.controller?.openButlerChat();
  },

  onExitDemo(_event: DatasetEventLike) {
    this.controller?.exitDemo();
  }
});
