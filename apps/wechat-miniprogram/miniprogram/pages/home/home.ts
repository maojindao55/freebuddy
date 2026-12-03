/**
 * Home page (route `pages/home/home`).
 *
 * Single-host overview. Subscribes on `onShow`, unsubscribes on `onHide`/`onUnload`; the App
 * session keeps the socket and the cursors alive across that.
 */

import { getPageRuntime, type DatasetEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { attachPageTheme, getThemeStore, normalizeThemePreference, type ThemePageData } from "../../services/theme";
import { createHomeController, type HomeController, type HomePageData } from "./controller";

type PageData = HomePageData & ThemePageData & {
  readonly showMoreDetails: boolean;
};

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    showMoreDetails: false,
    banner: {
      status: "signedOut",
      tone: "neutral",
      label: "",
      detail: "",
      canReconnect: false,
      needsCredential: true,
      terminal: true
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
    hasPendingDecisions: false,
    canWrite: false,
    credentialNotice: "",
    isDevConnection: false,
    selectedHostId: "",
    canOpenPairing: false,
    canRevokeHost: false,
    revokeHint: "",
    hostStatusError: null,
    revokeInFlight: false,
    revokeNotice: "",
    revokeError: ""
  } as PageData,

  controller: null as HomeController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad() {
    const session = getAppSession();
    this.controller = createHomeController({
      connection: session.connection,
      dev: session.dev,
      auth: session.auth,
      runtime: getPageRuntime(),
      environmentName: session.environment.name,
      api: session.api,
      environment: session.environment,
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

  onSelectTheme(event: DatasetEventLike) {
    const mode = event?.currentTarget?.dataset?.mode;
    getThemeStore().setPreference(normalizeThemePreference(mode));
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

  onOpenPairing(_event: DatasetEventLike) {
    this.controller?.openPairing();
  },

  onOpenLogin(_event: DatasetEventLike) {
    this.controller?.openLogin();
  },

  onLogout(_event: DatasetEventLike) {
    this.controller?.logout();
  },

  onToggleMoreDetails(_event: DatasetEventLike) {
    this.setData({ showMoreDetails: !this.data.showMoreDetails });
  },

  onRevokeHost(_event: DatasetEventLike) {
    void this.controller?.revokeHost();
  },

  onOpenRun(event: DatasetEventLike) {
    this.controller?.openRunConversation(event?.currentTarget?.dataset?.conversationId);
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
  }
});
