/**
 * Settings page (tab `pages/settings/settings`).
 *
 * Computer management, pairing, appearance preferences and account settings.
 */

import { getPageRuntime, type DatasetEventLike, type InputEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { attachPageTheme, getThemeStore, normalizeThemePreference, type ThemePageData } from "../../services/theme";
import { createPairingClient, listWeChatComputers } from "../../services/pairingClient";
import { createProfileClient } from "../../services/profileClient";
import { EMPTY_USAGE_CARD } from "../../services/usageView";
import { createSettingsController, type SettingsController, type SettingsPageData } from "./controller";

type PageData = SettingsPageData & ThemePageData & {
  readonly profileEditorExpanded: boolean;
};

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
    usage: EMPTY_USAGE_CARD,
    canEditProfile: false,
    profileNickname: "",
    profileAvatarUrl: "",
    profileAvatarStatus: "",
    profileSaving: false,
    profileNotice: "",
    profileError: "",
    profileDirty: false,
    profileEditorExpanded: false
  } as PageData,

  controller: null as SettingsController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad() {
    const session = getAppSession();
    const pairingClient = createPairingClient({ api: session.api, environment: session.environment });
    const profileClient = createProfileClient({ api: session.api, environment: session.environment });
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
      profileClient,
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
  },

  onToggleProfileEditor(_event: DatasetEventLike) {
    this.setData({ profileEditorExpanded: !this.data.profileEditorExpanded });
  },

  async onChooseAvatar(event: { readonly detail?: { readonly avatarUrl?: unknown } }) {
    const tempPath = typeof event?.detail?.avatarUrl === "string" ? event.detail.avatarUrl : "";
    if (!tempPath) return;
    const api = getAppSession().api;
    if (typeof api.readAvatarDataUrl !== "function") {
      this.controller?.setProfileError("当前微信版本暂不支持头像读取");
      return;
    }
    try {
      const dataUrl = await api.readAvatarDataUrl(tempPath);
      this.controller?.setAvatarDraft(dataUrl);
    } catch (error) {
      this.controller?.setProfileError(error instanceof Error ? error.message : "头像读取失败，请更换图片后重试");
    }
  },

  onNicknameInput(event: InputEventLike) {
    this.controller?.setNicknameDraft(typeof event.detail.value === "string" ? event.detail.value : "");
  },

  onNicknameBlur(event: InputEventLike) {
    this.controller?.setNicknameDraft(typeof event.detail.value === "string" ? event.detail.value : "");
  },

  onSaveProfile(_event: DatasetEventLike) {
    void this.controller?.saveProfile();
  }
});
