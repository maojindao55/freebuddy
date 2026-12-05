/**
 * Home page (tab `pages/home/home`).
 *
 * Focused host cockpit: online health, primary counters, pending approvals, active runs/tasks.
 * Host switching, theme & security live on `pages/settings/settings`.
 */

import { getPageRuntime, type DatasetEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import { createHomeController, type HomeController, type HomePageData } from "./controller";
import { createPairingClient, listWeChatComputers } from "../../services/pairingClient";
import { EMPTY_USAGE_CARD } from "../../services/usageView";

type PageData = HomePageData & ThemePageData & {
  readonly showComputers: boolean;
};

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    showComputers: false,
    computers: [],
    currentComputerName: "",
    activeRunCount: 0,
    pendingDecisionCount: 0,
    projectCount: 0,
    agentCount: 0,
    terminalCount: 0,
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
    environment: "",
    hasHost: false,
    hostTitle: "",
    hostSubtitle: "",
    hostTone: "neutral",
    remoteEnabled: false,
    metrics: [],
    projects: [],
    pendingDecisions: [],
    activeTasks: [],
    activeRuns: [],
    unreadConversations: [],
    hasPendingDecisions: false,
    canWrite: false,
    credentialNotice: "",
    isDevConnection: false,
    isDemoConnection: false,
    selectedHostId: "",
    canOpenPairing: false,
    canRevokeHost: false,
    hostStatusError: null,
    revokeInFlight: false,
    revokeNotice: "",
    revokeError: "",
    usage: EMPTY_USAGE_CARD
  } as PageData,

  controller: null as HomeController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad() {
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
      setData: (data) => this.setData(data)
    });
  },

  onShow() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = attachPageTheme((patch) => this.setData(patch));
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

  onReconnect(_event: DatasetEventLike) {
    this.controller?.reconnect();
  },

  onOpenConversations(_event: DatasetEventLike) {
    this.controller?.openConversations();
  },

  onOpenSettings(_event: DatasetEventLike) {
    this.controller?.openSettings();
  },

  onOpenPairing(_event: DatasetEventLike) {
    this.controller?.openPairing();
  },

  onToggleComputers() {
    this.setData({ showComputers: !this.data.showComputers });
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

  onOpenTask(event: DatasetEventLike) {
    this.controller?.openTaskConversation(event?.currentTarget?.dataset?.taskId);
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

  onExitDemo(_event: DatasetEventLike) {
    this.controller?.exitDemo();
  }
});
