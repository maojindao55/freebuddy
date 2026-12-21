/**
 * Pairing page (route `pages/pairing/pairing`).
 *
 * Thin adapter: the admission rules, secret lifetime and claim state live in `./controller`.
 * This file only owns the two text inputs (the secret field is `password` and is emptied as soon
 * as the controller has accepted it) and forwards events.
 */

import { getPageRuntime, type DatasetEventLike, type InputEventLike } from "../../platform/pageRuntime";
import {
  activateDemoSession,
  deactivateDemoSession,
  getAppSession,
  isDemoSessionActive
} from "../../services/appSession";
import { createProfileClient } from "../../services/profileClient";
import { ROUTES } from "../../services/pageViews";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import { createPairingController, type PairingController, type PairingPageData } from "./controller";

type PageData = PairingPageData & ThemePageData & {
  readonly pairingIdField: string;
  readonly secretField: string;
  readonly manualExpanded: boolean;
};

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    stage: "idle",
    title: "",
    message: "",
    tone: "neutral",
    pairingId: "",
    hasCandidate: false,
    checkingComputer: false,
    computerName: "",
    hostId: "",
    hostDisplayName: "",
    hasClaimedHost: false,
    canScan: false,
    canSubmit: false,
    canClaim: false,
    canRetry: false,
    canEnterHost: false,
    hasCredential: false,
    credentialMessage: "",
    relayBaseUrl: "",
    expiryHint: "",
    secretHint: "",
    claimLabel: "",
    showReset: false,
    hasPendingScan: false,
    desktopLoginCheck: "",
    desktopLoginDone: false,
    loginInFlight: false,
    loginError: "",
    profileEnabled: false,
    profileLoaded: false,
    profileNickname: "",
    profileAvatarUrl: "",
    profileAvatarStatus: "",
    profileSaving: false,
    profileError: "",
    showProfileOnboarding: false,
    pairingIdField: "",
    secretField: "",
    manualExpanded: false
  } as PageData,

  controller: null as PairingController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad(query?: Record<string, unknown>) {
    const rawQuery = typeof query?.q === "string" && query.q.length > 0 ? query.q : null;
    if (rawQuery !== null && isDemoSessionActive()) {
      deactivateDemoSession();
    }
    const session = getAppSession();
    this.controller = createPairingController({
      api: session.api,
      environment: session.environment,
      auth: session.auth,
      connection: session.connection,
      runtime: getPageRuntime(),
      profileClient: createProfileClient({ api: session.api, environment: session.environment }),
      setData: (data) => {
        if (data.stage === "error" && data.message.includes("手动输入")) {
          this.setData({ ...data, manualExpanded: true });
          return;
        }
        this.setData(data);
      }
    });
    if (rawQuery !== null) {
      let decoded = rawQuery;
      try {
        decoded = decodeURIComponent(rawQuery);
      } catch {
        // Keep rawQuery if malformed percent encoding; submitPayload will reject cleanly.
      }
      this.controller.submitPayload(decoded);
    }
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
    // Do not leave a typed secret sitting in page data after the page is hidden.
    this.setData({ secretField: "" });
  },

  onUnload() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.dispose();
    this.controller = null;
    this.setData({ secretField: "", pairingIdField: "" });
  },

  onScan(_event: DatasetEventLike) {
    void this.controller?.scan();
  },

  onToggleManual(_event: DatasetEventLike) {
    this.setData({ manualExpanded: !this.data.manualExpanded });
  },

  onPairingIdInput(event: InputEventLike) {
    this.setData({ pairingIdField: typeof event.detail.value === "string" ? event.detail.value : "" });
  },

  onSecretInput(event: InputEventLike) {
    this.setData({ secretField: typeof event.detail.value === "string" ? event.detail.value : "" });
  },

  onSubmitManual(_event: DatasetEventLike) {
    const accepted = this.controller?.submitManual(this.data.pairingIdField, this.data.secretField) === true;
    if (accepted) {
      // The controller now owns the value in a closure; the page keeps no copy.
      this.setData({ secretField: "" });
    }
  },

  onClaim(_event: DatasetEventLike) {
    void this.controller?.claim();
  },

  onRetry() {
    void this.controller?.retry();
  },

  onConfirmDesktopLogin() {
    void this.controller?.confirmDesktopLogin();
  },

  onLeaveDesktopLogin() {
    if (this.controller?.reset()) {
      getPageRuntime().reLaunch(this.data.hasCredential ? ROUTES.settings : ROUTES.login);
    }
  },

  onSkipDesktopProfile() {
    this.controller?.skipProfileOnboarding();
  },

  onLogin() {
    void this.controller?.loginAndContinue();
  },

  async onChooseAvatar(event: { readonly detail?: { readonly avatarUrl?: unknown } }) {
    const tempPath = typeof event?.detail?.avatarUrl === "string" ? event.detail.avatarUrl : "";
    if (!tempPath) return;
    const api = getAppSession().api;
    if (typeof api.readAvatarDataUrl !== "function") {
      this.controller?.setProfileDraft({ error: "当前微信版本暂不支持头像读取" });
      return;
    }
    try {
      const dataUrl = await api.readAvatarDataUrl(tempPath);
      this.controller?.setProfileDraft({ avatarDataUrl: dataUrl });
    } catch (error) {
      this.controller?.setProfileDraft({
        error: error instanceof Error ? error.message : "头像读取失败，请更换图片后重试"
      });
    }
  },

  onNicknameInput(event: InputEventLike) {
    this.controller?.setProfileDraft({
      nickname: typeof event.detail.value === "string" ? event.detail.value : ""
    });
  },

  onNicknameBlur(event: InputEventLike) {
    this.controller?.setProfileDraft({
      nickname: typeof event.detail.value === "string" ? event.detail.value : ""
    });
  },

  onSaveProfileAndEnter(event?: { readonly detail?: { readonly value?: { readonly nickname?: unknown } } }) {
    const submittedNickname =
      typeof event?.detail?.value?.nickname === "string" ? event.detail.value.nickname : undefined;
    void this.controller?.saveProfileAndEnter(submittedNickname);
  },

  onStartDemo() {
    activateDemoSession();
    getPageRuntime().reLaunch(ROUTES.home);
  },

  onEnterHost(_event: DatasetEventLike) {
    this.controller?.enterHost();
  },

  onReset(_event: DatasetEventLike) {
    if (this.controller?.reset()) {
      this.setData({ pairingIdField: "", secretField: "" });
    }
  }
});
