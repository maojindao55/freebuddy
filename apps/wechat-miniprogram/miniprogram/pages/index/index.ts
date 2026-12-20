/**
 * Connect page (route `pages/index/index`).
 *
 * Thin adapter: it owns the WeChat input events and forwards everything else to
 * `./controller`. The token field is `password`-masked, is never re-read after being committed,
 * and is explicitly emptied on `onHide`/`onUnload` so the value does not linger in page data.
 *
 * Guests can try the demo directly. Connecting to a personal computer requires confirmation
 * before the app-scoped auth session starts a WeChat login.
 */

import { getPageRuntime, type DatasetEventLike, type InputEventLike } from "../../platform/pageRuntime";
import { consumeManualLoginReturn, getAppSession, getSessionEpoch } from "../../services/appSession";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import { createPairingClient, listWeChatComputers } from "../../services/pairingClient";
import { createLoginController, type LoginController, type LoginPageData } from "./controller";

type PageData = LoginPageData & ThemePageData & {
  readonly tokenField: string;
  readonly hostIdInput: string;
  readonly showDeveloperTools: boolean;
  /** Opened from Settings -> 开发者调试连接: jump straight to dev tools without duplicating computers. */
  readonly devToolsOnly: boolean;
  /** Non-secret flag only: the token itself never enters Page.data / the view layer. */
  readonly devDesktopHasToken: boolean;
  readonly devDesktopInputVisible: boolean;
  readonly showDevDesktopHint: boolean;
  readonly showDevDesktopLan: boolean;
  readonly devDesktopLanHost: string;
};

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    tokenField: "",
    hostIdInput: "",
    showDeveloperTools: false,
    devToolsOnly: false,
    devDesktopHasToken: false,
    devDesktopInputVisible: true,
    showDevDesktopHint: false,
    showDevDesktopLan: false,
    devDesktopLanHost: "",
    title: "",
    message: "",
    wechatActionLabel: "",
    wechatActionEnabled: false,
    wechatTone: "neutral",
    canRefreshSession: false,
    hasCredential: false,
    credentialMode: "none",
    credentialModeLabel: "未登录",
    environment: "",
    environmentLabel: "",
    selectedHostId: "",
    hasHostId: false,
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
    bannerDetail: "",
    devVisible: false,
    devDesktopVisible: false,
    devDesktopActive: false,
    devDesktopConnecting: false,
    devDesktopScanning: false,
    devDesktopError: "",
    devDesktopNotice: "",
    devAvailable: false,
    devArmed: false,
    devBlockMessage: "",
    devHostId: "",
    devHasHostId: false,
    devHasToken: false,
    devTokenMask: "",
    devNotice: "",
    devSocketUrl: "",
    canSaveToken: false,
    canConnect: false,
    canSignOut: false,
    canEnterConsole: false,
    canPair: false,
    findingComputers: false,
    computersError: "",
    computers: [],
    tokenFieldHint: ""
  } as PageData,

  controller: null as LoginController | null,
  unsubscribeTheme: null as (() => void) | null,
  /** Logic-layer only. Never in `data`: a password input's raw value must not reach the view layer. */
  devDesktopTokenRaw: "",

  onLoad(query?: Record<string, unknown>) {
    const session = getAppSession();
    const pairingClient = createPairingClient({ api: session.api, environment: session.environment });
    const runtime = getPageRuntime();
    const devToolsOnly = query?.dev === "1";
    const manualReturn = consumeManualLoginReturn() || devToolsOnly;
    if (devToolsOnly) {
      runtime.setNavigationBarTitle?.("开发者连接");
      this.setData({ showDeveloperTools: true, devToolsOnly: true });
    } else if (manualReturn) {
      runtime.setNavigationBarTitle?.("登录账号");
    }
    let hadCredential = false;
    this.controller = createLoginController({
      connection: session.connection,
      dev: session.dev,
      auth: session.auth,
      runtime,
      environmentName: session.environment.name,
      devDesktopVisible: session.api.getEnvVersion() === "develop",
      getEpoch: getSessionEpoch,
      scanCode: () => session.api.scanCode(),
      listComputers: devToolsOnly ? undefined : () => listWeChatComputers(session.auth, pairingClient),
      autoConnect: !manualReturn,
      setData: (data) => {
        if (hadCredential && !data.hasCredential) {
          hadCredential = false;
          this.setData({ ...data, hostIdInput: "", tokenField: "" });
          return;
        }
        hadCredential = data.hasCredential;
        this.setData(data);
      }
    });
  },

  onShow() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = attachPageTheme((patch) => this.setData(patch));
    this.setData({ devDesktopInputVisible: true });
    const hostId = getAppSession().connection.getHostId();
    if (hostId && !this.data.hostIdInput) {
      this.setData({ hostIdInput: hostId });
    }
    this.controller?.start();
  },

  onHide() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
    // Never leave a typed credential in page data once the page is not visible.
    this.devDesktopTokenRaw = "";
    this.setData({ tokenField: "", devDesktopHasToken: false, devDesktopInputVisible: false });
  },

  onUnload() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.dispose();
    this.devDesktopTokenRaw = "";
    this.setData({ tokenField: "", devDesktopHasToken: false, devDesktopInputVisible: false });
  },

  onFindComputers() {
    this.controller?.findComputers();
  },

  onSelectComputer(event: DatasetEventLike) {
    this.controller?.selectComputer(event.currentTarget?.dataset?.id);
  },

  onToggleArm(_event: DatasetEventLike) {
    this.controller?.toggleArm();
  },

  onToggleDeveloperTools() {
    this.setData({ showDeveloperTools: !this.data.showDeveloperTools });
  },

  onHostIdInput(event: InputEventLike) {
    const value = typeof event.detail.value === "string" ? event.detail.value : "";
    this.setData({ hostIdInput: value });
    this.controller?.setHostId(value);
  },

  onTokenInput(event: InputEventLike) {
    this.setData({ tokenField: typeof event.detail.value === "string" ? event.detail.value : "" });
  },

  onSaveToken(_event: DatasetEventLike) {
    this.controller?.commitToken(this.data.tokenField);
    // Clear the field: the controller already moved the value into memory.
    this.setData({ tokenField: "" });
  },

  onConnect(_event: DatasetEventLike) {
    this.controller?.connect();
  },

  onEnterConsole(_event: DatasetEventLike) {
    this.controller?.openHome();
  },

  onOpenPairing(_event: DatasetEventLike) {
    this.controller?.openPairing();
  },

  onSignOut(_event: DatasetEventLike) {
    this.controller?.signOut();
  },

  onWechatLogin(_event: DatasetEventLike) {
    this.controller?.wechatLogin();
  },

  onConnectComputer() {
    void this.controller?.requestComputerConnection();
  },

  onStartDemo(_event: DatasetEventLike) {
    this.controller?.startDemo();
  },

  onRefreshSession(_event: DatasetEventLike) {
    this.controller?.refreshSession();
  },

  onDevDesktopTokenInput(event: InputEventLike) {
    const value = typeof event.detail.value === "string" ? event.detail.value : "";
    // Keep the raw token on the page instance, never in `data`. `setData` would copy it into the
    // view layer where diagnostics and page snapshots can read it. Only a boolean is published.
    this.devDesktopTokenRaw = value;
    this.setData({ devDesktopHasToken: value.trim().length > 0, devDesktopError: "" });
  },

  onDevDesktopTokenBlur(event: InputEventLike) {
    if (!this.data.devDesktopInputVisible) {
      return;
    }
    const value = typeof event.detail.value === "string" ? event.detail.value : "";
    if (value.length > 0) {
      this.devDesktopTokenRaw = value;
      this.setData({ devDesktopHasToken: value.trim().length > 0, devDesktopError: "" });
    }
  },

  onToggleDevDesktopHint(_event: DatasetEventLike) {
    this.setData({ showDevDesktopHint: !this.data.showDevDesktopHint });
  },

  onToggleDevDesktopLan(_event: DatasetEventLike) {
    this.setData({ showDevDesktopLan: !this.data.showDevDesktopLan });
  },

  onDevDesktopLanHostInput(event: InputEventLike) {
    const value = typeof event.detail.value === "string" ? event.detail.value : "";
    this.setData({ devDesktopLanHost: value });
  },

  onScanDevDesktopLan(_event: DatasetEventLike) {
    this.controller?.scanDevDesktopLan();
  },

  onConnectDevDesktop(_event: DatasetEventLike) {
    // Clear the logic-layer copy first: the controller moves the value into a memory-only session.
    const token = this.devDesktopTokenRaw.trim();
    const lanHost = this.data.showDevDesktopLan ? this.data.devDesktopLanHost : "";
    this.devDesktopTokenRaw = "";
    this.setData({ devDesktopHasToken: false, devDesktopInputVisible: false }, () => {
      this.setData({ devDesktopInputVisible: true });
    });
    this.controller?.connectDevDesktop(token, lanHost);
  }
});
