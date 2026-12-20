/**
 * Connect page controller (route `pages/index/index`).
 *
 * Two credential paths meet on this page, and the page keeps them visibly distinct:
 *
 * - **WeChat administrator login** (the production path): `wx.login` -> `/v1/auth/wechat`, driven
 *   entirely by `services/authSession.ts`. The page only starts it, renders the resulting state and
 *   forwards the operator to the read-only console on success.
 * - **local DEV direct connect** (fallback): rendered only when `services/devConnect.ts` says the
 *   build/environment allows it, so a release build has no visible entry and no reachable path.
 *
 * What the page must never do, and does not: read a credential itself, keep a token in page data,
 * accept an endpoint from input, or claim a DEV connection is a WeChat identity. The token field is
 * emptied as soon as it is committed, and the socket URL is rendered read-only.
 */

import type { AdminConnection } from "../../services/adminConnection";
import type { AuthSession } from "../../services/authSession";
import type { DevConnectController } from "../../services/devConnect";
import {
  activateDemoSession,
  activateDevDesktop,
  deactivateDemoSession,
  deactivateDevDesktop,
  isDemoSessionActive,
  isDevDesktopActive
} from "../../services/appSession";
import { DEV_DESKTOP_NOTICE, parseDevDesktopLanQrPayload } from "../../config/devDesktop";
import { buildConnectionBanner, ROUTES, type ConnectionBanner } from "../../services/pageViews";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { ScanCodeResult } from "../../platform/wechatApi";
import { describeWeChatLogin, type LoginTone } from "../../services/loginView";
import { maskSecret } from "../../utils/view";
import type { OwnedHost, OwnedHostsResponse } from "../../protocol/index";
import type { PairingOutcome } from "../../services/pairingClient";

export interface LoginPageData {
  readonly title: string;
  readonly message: string;
  readonly wechatActionLabel: string;
  readonly wechatActionEnabled: boolean;
  readonly wechatTone: LoginTone;
  /** A stored WeChat session can be rotated without a full re-login. */
  readonly canRefreshSession: boolean;
  /** True while a credential (DEV or WeChat) is usable. */
  readonly hasCredential: boolean;
  readonly credentialMode: string;
  readonly credentialModeLabel: string;
  readonly environment: string;
  readonly environmentLabel: string;
  readonly selectedHostId: string;
  readonly hasHostId: boolean;
  readonly banner: ConnectionBanner;
  readonly bannerDetail: string;
  readonly devVisible: boolean;
  readonly devAvailable: boolean;
  readonly devArmed: boolean;
  readonly devBlockMessage: string;
  readonly devHostId: string;
  readonly devHasHostId: boolean;
  readonly devHasToken: boolean;
  /** Fixed placeholder while a DEV token is held; empty string when none. Never the value. */
  readonly devTokenMask: string;
  readonly devNotice: string;
  readonly devSocketUrl: string;
  /** The DEV gate is open, so a token may be entered and stored in memory. */
  readonly canSaveToken: boolean;
  readonly canConnect: boolean;
  readonly canSignOut: boolean;
  readonly canEnterConsole: boolean;
  /** Pairing needs the WeChat-issued administrator credential; a DEV token cannot claim. */
  readonly canPair: boolean;
  readonly findingComputers: boolean;
  readonly computersError: string;
  readonly computers: readonly OwnedHost[];
  /** Reminds the operator to clear the token field after typing. */
  readonly tokenFieldHint: string;
  /** Develop-only shortcut to the fixed local `npm run dev` desktop. Never true in trial/release. */
  readonly devDesktopVisible: boolean;
  readonly devDesktopActive: boolean;
  readonly devDesktopConnecting: boolean;
  readonly devDesktopScanning: boolean;
  readonly devDesktopError: string;
  /** Must be rendered with the shortcut: DEV token, not a WeChat administrator identity. */
  readonly devDesktopNotice: string;
}

export const TOKEN_FIELD_HINT = "输入后立即写入内存，输入框会清空，页面不保留原值。";

export interface LoginControllerOptions {
  readonly connection: AdminConnection;
  readonly dev: DevConnectController;
  readonly auth: AuthSession;
  readonly runtime: PageRuntime;
  readonly environmentName: string;
  /** Derived from `wx.getAccountInfoSync().miniProgram.envVersion`, never from UI state. */
  readonly devDesktopVisible: boolean;
  /** Session generation: an async login that lands after a switch must not dial the old socket. */
  readonly getEpoch?: () => number;
  /** Opens WeChat QR scanner for develop-only LAN shortcut. */
  readonly scanCode?: () => Promise<ScanCodeResult>;
  readonly listComputers?: () => Promise<PairingOutcome<OwnedHostsResponse>>;
  /** When false, start() lists computers without auto-entering home or auto-opening pairing. */
  readonly autoConnect?: boolean;
  readonly setData: (data: LoginPageData) => void;
}

export interface LoginController {
  start(): void;
  stop(): void;
  dispose(): void;
  render(): void;
  toggleArm(): void;
  setHostId(raw: string): void;
  commitToken(raw: string): void;
  connect(): void;
  signOut(): void;
  openHome(): void;
  /** Opens the W4 pairing flow. Only meaningful with a WeChat administrator credential. */
  openPairing(): void;
  findComputers(): void;
  selectComputer(hostId: unknown): void;
  requestComputerConnection(): Promise<void>;
  /** Starts a WeChat administrator login. Single-flight inside the auth session. */
  wechatLogin(): void;
  /** Enters the public in-memory Demo Sandbox so anyone can try the app without a desktop host. */
  startDemo(): void;
  /** Rotates the stored session in place; only offered when a stored pair exists. */
  refreshSession(): void;
  /**
   * Develop-only fixed-target connect: paste the startup token, switch to an isolated in-memory
   * app-owned session (one socket) and go straight to home. No arming, no host id, no save step.
   */
  connectDevDesktop(rawToken: string, lanHost?: string): void;
  /** Develop-only: scans terminal `--lan` QR and connects directly without Page.data token copies. */
  scanDevDesktopLan(): void;
}

function formatCredentialMode(mode: string): string {
  switch (mode) {
    case "wechat":
      return "微信管理员";
    case "dev":
      return "本地 DEV（非微信登录）";
    case "demo":
      return "体验演示模式";
    default:
      return "未登录";
  }
}

function formatEnvironmentName(name: string): string {
  switch (name) {
    case "local":
      return "本机 local";
    case "dev":
      return "联调 dev";
    case "prod":
      return "正式 prod";
    default:
      return name;
  }
}

export function createLoginController(options: LoginControllerOptions): LoginController {
  const { connection, dev, auth, runtime } = options;
  let started = false;
  let disposed = false;
  let viewEpoch = 0;
  let scanEpoch = 0;
  let devDesktopConnecting = false;
  let devDesktopScanning = false;
  let devDesktopError = "";
  let findingComputers = false;
  let computersError = "";
  let computers: readonly OwnedHost[] = [];
  let openedPairing = false;
  let autoConnect = options.autoConnect !== false;
  let unsubscribeDev: (() => void) | null = null;
  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeAuth: (() => void) | null = null;

  function build(): LoginPageData {
    const login = describeWeChatLogin(auth.getState());
    const connectionState = connection.stores.connection.getState();
    const devState = dev.getState();
    const authState = auth.getState();
    const hasCredential = connection.hasCredential();
    const selectedHostId = connection.getHostId() ?? (devState.hasHostId ? devState.hostId : null);
    const hasHostId = selectedHostId !== null && selectedHostId.length > 0;
    return {
      title: login.title,
      message: login.message,
      wechatActionLabel: login.actionLabel,
      wechatActionEnabled: login.actionEnabled,
      wechatTone: login.tone,
      canRefreshSession: login.canRefresh,
      hasCredential,
      credentialMode: authState.mode,
      credentialModeLabel: formatCredentialMode(authState.mode),
      environment: options.environmentName,
      environmentLabel: formatEnvironmentName(options.environmentName),
      selectedHostId: selectedHostId ?? "",
      hasHostId,
      banner: buildConnectionBanner(connectionState),
      bannerDetail: devState.blockMessage,
      devVisible: devState.visible,
      devAvailable: devState.available,
      devArmed: devState.armed,
      devBlockMessage: devState.blockMessage,
      devHostId: devState.hostId,
      devHasHostId: devState.hasHostId,
      devHasToken: devState.hasToken,
      devTokenMask: devState.hasToken ? maskSecret() : "",
      devNotice: devState.notice,
      devSocketUrl: devState.socketUrl,
      canSaveToken: devState.available,
      canConnect: devState.available && devState.hasHostId && devState.hasToken,
      canSignOut: hasCredential,
      canEnterConsole: hasCredential && hasHostId,
      canPair: authState.mode === "wechat" && authState.hasCredential,
      findingComputers,
      computersError,
      computers,
      tokenFieldHint: TOKEN_FIELD_HINT,
      devDesktopVisible: options.devDesktopVisible,
      devDesktopActive: isDevDesktopActive(),
      devDesktopConnecting,
      devDesktopScanning,
      devDesktopError,
      devDesktopNotice: DEV_DESKTOP_NOTICE
    };
  }

  function render(): void {
    // A torn-down page must never be written to: a late frame would otherwise resurrect it.
    if (!started || disposed) {
      return;
    }
    options.setData(build());
  }

  function selectComputer(hostId: unknown): void {
    const computer = computers.find((item) => item.hostId === hostId);
    if (!computer || auth.getState().mode !== "wechat" || !auth.hasCredential()) return;
    connection.setHostId(computer.hostId);
    connection.connect("打开已连接的电脑");
    runtime.reLaunch(ROUTES.home);
  }

  function findComputers(): void {
    if (!started || disposed || findingComputers || auth.getState().mode !== "wechat" || !options.listComputers) return;
    findingComputers = true;
    computersError = "";
    computers = [];
    render();
    const epoch = viewEpoch;
    const sessionEpoch = options.getEpoch?.();
    void options.listComputers().then((result) => {
      if (!started || disposed || epoch !== viewEpoch || sessionEpoch !== options.getEpoch?.()) return;
      findingComputers = false;
      if (auth.getState().mode !== "wechat") {
        render();
        return;
      }
      if (!result.ok) {
        computersError = "无法读取已连接的电脑，请重试。";
        render();
        return;
      }
      computers = result.value.hosts;
      if (autoConnect) {
        const previous = computers.find((item) => item.hostId === connection.getHostId());
        const target = previous ?? (computers.length === 1 ? computers[0] : null);
        if (target) {
          selectComputer(target.hostId);
          return;
        }
        connection.setHostId(null);
        if (computers.length === 0 && !openedPairing) {
          openedPairing = true;
          runtime.navigateTo(ROUTES.pairing);
        }
      }
      render();
    });
  }

  function runDevDesktopConnect(
    rawToken: string,
    lanHost: string | undefined,
    isRequested: () => boolean,
    connectingToast: string
  ): void {
    devDesktopError = "";
    devDesktopConnecting = true;
    render();
    void activateDevDesktop(rawToken, isRequested, { lanHost }).then(result => {
      if (!isRequested()) return;
      devDesktopConnecting = false;
      if (!result.ok) {
        const reason = result.reason ?? "无法连接本机开发版";
        devDesktopError = reason;
        runtime.showToast({ title: reason });
        render();
        return;
      }
      runtime.showToast({ title: connectingToast, icon: "none" });
      runtime.reLaunch(ROUTES.home);
    }).catch(() => {
      if (!isRequested()) return;
      devDesktopConnecting = false;
      devDesktopError = "无法连接本机开发版";
      runtime.showToast({ title: "无法连接本机开发版" });
      render();
    });
  }

  return {
    start() {
      if (started || disposed) {
        return;
      }
      started = true;
      unsubscribeDev = dev.subscribe(render);
      unsubscribeConnection = connection.stores.connection.subscribe(render);
      unsubscribeAuth = auth.subscribe(render);
      render();
      if (!openedPairing && (auth.hasCredential() || auth.needsRefresh())) findComputers();
    },

    stop() {
      started = false;
      viewEpoch += 1;
      findingComputers = false;
      if (!devDesktopScanning) {
        devDesktopConnecting = false;
        devDesktopError = "";
      }
      unsubscribeDev?.();
      unsubscribeDev = null;
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeAuth?.();
      unsubscribeAuth = null;
    },

    dispose() {
      disposed = true;
      scanEpoch += 1;
      devDesktopScanning = false;
      devDesktopConnecting = false;
      devDesktopError = "";
      started = false;
      viewEpoch += 1;
      unsubscribeDev?.();
      unsubscribeDev = null;
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeAuth?.();
      unsubscribeAuth = null;
    },

    render,

    toggleArm() {
      if (dev.getState().armed) {
        dev.disarm();
      } else {
        dev.arm();
      }
      render();
    },

    setHostId(raw) {
      const result = dev.setHostId(raw);
      if (!result.accepted && result.reason !== undefined) {
        runtime.showToast({ title: result.reason });
      }
      render();
    },

    commitToken(raw) {
      const result = dev.setToken(raw);
      if (!result.accepted && result.reason !== undefined) {
        runtime.showToast({ title: result.reason });
      }
      // The page never keeps the value: the field is cleared and only the mask is rendered.
      render();
    },

    connect() {
      const result = dev.connect();
      if (!result.connected) {
        runtime.showToast({ title: result.reason ?? "无法连接" });
      } else {
        runtime.showToast({ title: "已发起 DEV 连接" });
      }
      render();
    },

    signOut() {
      void runtime
        .showConfirm({
          title: "退出并清除凭证",
          content: "将断开连接并清除本机的登录状态（DEV 令牌、微信会话、主机标识与本地缓存）。",
          confirmText: "退出"
        })
        .then((confirmed) => {
          if (!confirmed) {
            return;
          }
          viewEpoch += 1;
          scanEpoch += 1;
          devDesktopScanning = false;
          devDesktopConnecting = false;
          devDesktopError = "";
          // Best-effort server revocation first, then unconditional local isolation. The DEV
          // controller's sign-out runs through the connection, which clears the credential store
          // (WeChat session included), the host target, the caches and the persisted cursors, so
          // the two paths cannot disagree about what survived.
          void auth.logout().then(() => {
            computers = [];
            computersError = "";
            openedPairing = false;
            autoConnect = true;
            dev.signOut();
            if (isDemoSessionActive()) {
              deactivateDemoSession();
              runtime.reLaunch(ROUTES.login);
              return;
            }
            if (isDevDesktopActive()) {
              deactivateDevDesktop();
              runtime.reLaunch(ROUTES.login);
              return;
            }
            render();
          });
        });
    },

    openHome() {
      runtime.switchTab(ROUTES.home);
    },

    openPairing() {
      // The QR carries a one-time secret; it is never accepted on this page, only on the pairing
      // page whose controller keeps it out of page data.
      runtime.navigateTo(ROUTES.pairing);
    },

    findComputers,
    selectComputer,

    async requestComputerConnection() {
      if (!started || disposed || !describeWeChatLogin(auth.getState()).actionEnabled) return;
      const epoch = viewEpoch;
      const sessionEpoch = options.getEpoch?.();
      const confirmed = await runtime.showConfirm({
        title: "连接电脑",
        content: "需要用当前微信账号登录，才能查看已绑定的电脑或扫码配对新电脑。",
        confirmText: "继续连接"
      });
      if (!confirmed || disposed || epoch !== viewEpoch || sessionEpoch !== options.getEpoch?.()) return;
      this.wechatLogin();
    },

    wechatLogin() {
      // Single-flight inside the auth session, so a double tap cannot spend two login codes.
      const epoch = options.getEpoch?.() ?? 0;
      void auth.loginWithWeChat().then((outcome) => {
        if (options.getEpoch !== undefined && options.getEpoch() !== epoch) {
          // The operator switched to the local desktop while this login was in flight.
          return;
        }
        if (outcome.ok) {
          if (options.listComputers) {
            autoConnect = true;
            openedPairing = false;
            if (connection.getSnapshot().status !== "signedOut") connection.close("已获取新微信凭证");
            findComputers();
            return;
          }
          runtime.showToast({ title: "微信登录成功", icon: "success" });
          // Clear any sticky `forbidden` or prior DEV socket so the fresh WeChat credential dials cleanly.
          if (connection.getSnapshot().status !== "signedOut") {
            connection.close("已获取新微信凭证");
          }
          connection.connect("微信管理员登录");
        } else {
          // The message is already redacted by the auth session; the view renders it too.
          runtime.showToast({ title: outcome.message });
        }
        render();
      });
    },

    startDemo() {
      activateDemoSession();
      runtime.reLaunch(ROUTES.home);
    },

    refreshSession() {
      const epoch = options.getEpoch?.() ?? 0;
      void auth.refreshNow().then((refreshed) => {
        if (options.getEpoch !== undefined && options.getEpoch() !== epoch) {
          return;
        }
        if (refreshed) {
          runtime.showToast({ title: "登录状态已刷新", icon: "success" });
          const status = connection.getSnapshot().status;
          if (status === "forbidden") {
            connection.close("凭证已刷新");
          }
          if (status !== "online") {
            connection.connect("刷新登录状态");
          }
        } else {
          const error = auth.getState().lastError;
          runtime.showToast({ title: error || "刷新失败，请重新登录" });
        }
        render();
      });
    },

    connectDevDesktop(rawToken, lanHost) {
      if (disposed || !started || devDesktopConnecting || devDesktopScanning) return;
      const epoch = viewEpoch;
      runDevDesktopConnect(rawToken, lanHost, () => !disposed && started && epoch === viewEpoch, "正在连接本机开发版");
    },

    scanDevDesktopLan() {
      if (disposed || !started || !options.devDesktopVisible || devDesktopConnecting || devDesktopScanning || !options.scanCode) {
        return;
      }
      const myScanEpoch = ++scanEpoch;
      devDesktopScanning = true;
      devDesktopError = "";
      render();
      void options.scanCode().then(
        (result) => {
          devDesktopScanning = false;
          if (disposed || myScanEpoch !== scanEpoch) {
            return;
          }
          const parsed = parseDevDesktopLanQrPayload(result?.result);
          if (!parsed.ok) {
            devDesktopError = parsed.reason;
            runtime.showToast({ title: parsed.reason });
            render();
            return;
          }
          runDevDesktopConnect(
            parsed.token,
            parsed.ip,
            () => !disposed && myScanEpoch === scanEpoch,
            "正在连接局域网开发版"
          );
        },
        () => {
          if (disposed || myScanEpoch !== scanEpoch) {
            return;
          }
          devDesktopScanning = false;
          render();
        }
      );
    }
  };
}
