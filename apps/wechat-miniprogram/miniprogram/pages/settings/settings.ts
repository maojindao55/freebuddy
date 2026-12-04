/**
 * Settings page (tab `pages/settings/settings`).
 *
 * Computer management, pairing, appearance preferences and account settings.
 */

import { getPageRuntime, type DatasetEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { attachPageTheme, getThemeStore, normalizeThemePreference, type ThemePageData } from "../../services/theme";
import { createPairingClient, listWeChatComputers } from "../../services/pairingClient";
import { EMPTY_USAGE_CARD } from "../../services/usageView";
import { createSettingsController, type SettingsController, type SettingsPageData } from "./controller";

type PageData = SettingsPageData & ThemePageData;

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    identityLabel: "未登录",
    identityDetail: "",
    identityTone: "neutral",
    environmentLabel: "",
    computerCount: 0,
    needsRelogin: false,
    canOpenDevConnect: false,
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

  controller: null as SettingsController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad() {
    const session = getAppSession();
    const pairingClient = createPairingClient({ api: session.api, environment: session.environment });
    this.controller = createSettingsController({
      connection: session.connection,
      dev: session.dev,
      auth: session.auth,
      runtime: getPageRuntime(),
      environmentName: session.environment.name,
      api: session.api,
      environment: session.environment,
      devDesktopVisible: session.api.getEnvVersion() === "develop",
      listComputers: () => listWeChatComputers(session.auth, pairingClient),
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

  onSelectComputer(event: DatasetEventLike) {
    this.controller?.selectComputer(event.currentTarget?.dataset?.id);
  },

  onOpenPairing(_event: DatasetEventLike) {
    this.controller?.openPairing();
  },

  onSelectTheme(event: DatasetEventLike) {
    const mode = event?.currentTarget?.dataset?.mode;
    getThemeStore().setPreference(normalizeThemePreference(mode));
  },

  onOpenLogin(_event: DatasetEventLike) {
    this.controller?.openLogin();
  },

  onOpenDevConnect(_event: DatasetEventLike) {
    this.controller?.openDevConnect();
  },

  onComputerLongPress(event: DatasetEventLike) {
    void this.controller?.deleteComputer(event.currentTarget?.dataset?.id);
  },

  onLogout(_event: DatasetEventLike) {
    this.controller?.logout();
  }
});
