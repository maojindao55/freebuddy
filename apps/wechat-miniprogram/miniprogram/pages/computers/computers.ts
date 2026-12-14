/**
 * Computers management page (`pages/computers/computers`).
 *
 * Dedicated secondary page pushed via `navigateTo`, so it displays WeChat's native back button.
 */

import { getPageRuntime, type DatasetEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import { createPairingClient, listWeChatComputers } from "../../services/pairingClient";
import { createComputersController, type ComputersController, type ComputersPageData } from "./controller";

type PageData = ComputersPageData & ThemePageData;

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    computerCount: 0,
    manageComputersMode: false,
    computers: [],
    currentComputerName: "",
    computersLoading: false,
    computersError: "",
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
    isDevConnection: false,
    isDemoConnection: false,
    selectedHostId: "",
    canOpenPairing: false,
    canRevokeHost: false,
    hostStatusError: null,
    revokeInFlight: false,
    revokeNotice: "",
    revokeError: ""
  } as PageData,

  controller: null as ComputersController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad() {
    const session = getAppSession();
    const pairingClient = createPairingClient({ api: session.api, environment: session.environment });
    this.controller = createComputersController({
      connection: session.connection,
      dev: session.dev,
      auth: session.auth,
      runtime: getPageRuntime(),
      environmentName: session.environment.name,
      api: session.api,
      environment: session.environment,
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

  onReloadComputers(_event: DatasetEventLike) {
    this.controller?.reloadComputers();
  },

  onToggleManageComputers(_event: DatasetEventLike) {
    this.controller?.toggleManageComputers();
  },

  onSelectComputer(event: DatasetEventLike) {
    this.controller?.selectComputer(event.currentTarget?.dataset?.id);
  },

  onDeleteComputer(event: DatasetEventLike) {
    void this.controller?.deleteComputer(event.currentTarget?.dataset?.id);
  },

  onComputerLongPress(event: DatasetEventLike) {
    void this.controller?.deleteComputer(event.currentTarget?.dataset?.id);
  },

  onOpenPairing(_event: DatasetEventLike) {
    this.controller?.openPairing();
  }
});
