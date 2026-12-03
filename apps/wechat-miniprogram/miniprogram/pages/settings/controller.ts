import {
  createHomeController,
  type HomeControllerOptions,
  type HomePageData
} from "../home/controller";
import { markManualLoginReturn } from "../../services/appSession";
import { ROUTES } from "../../services/pageViews";

export interface SettingsPageData extends HomePageData {
  readonly identityLabel: string;
  readonly identityDetail: string;
  readonly identityTone: "neutral" | "ok" | "warn";
  readonly environmentLabel: string;
  readonly computerCount: number;
  /** True only when the user is signed out or their WeChat credential expired. */
  readonly needsRelogin: boolean;
  /** True only in develop builds where local dev-desktop or DEV Relay debugging is available. */
  readonly canOpenDevConnect: boolean;
}

export interface SettingsControllerOptions extends Omit<HomeControllerOptions, "setData"> {
  readonly devDesktopVisible?: boolean;
  readonly setData: (data: SettingsPageData) => void;
}

export interface SettingsController {
  start(): void;
  stop(): void;
  render(): void;
  refresh(): void;
  reconnect(): void;
  openPairing(): void;
  selectComputer(hostId: unknown): boolean;
  openLogin(): void;
  openDevConnect(): void;
  logout(): void;
  deleteComputer(hostId: unknown): Promise<void>;
}

function formatEnvironmentLabel(name: string): string {
  switch (name) {
    case "local":
      return "本机环境";
    case "dev":
      return "联调环境";
    case "prod":
      return "正式环境";
    default:
      return name;
  }
}

export function createSettingsController(options: SettingsControllerOptions): SettingsController {
  const home = createHomeController({
    ...options,
    setData(data) {
      const auth = options.auth.getState();
      const identityLabel = data.isDemoConnection
        ? "体验演示模式"
        : data.isDevConnection
          ? "本地开发连接"
          : auth.mode === "wechat"
            ? (auth.hasCredential ? "微信已登录" : "微信登录已过期")
            : "未登录";
      const identityDetail = data.isDemoConnection
        ? "本地示例电脑数据 · 随时可退出并连接真实电脑"
        : data.isDevConnection
          ? "开发直连模式 · 仅用于本机联调"
          : auth.mode === "wechat"
            ? (auth.hasCredential ? "已授权管理名下电脑 · 仅本人可控制" : "登录凭证已过期，请前往重新登录")
            : "登录后可扫码绑定并管理电脑";
      const needsRelogin = !data.isDemoConnection && !data.isDevConnection && (!auth.hasCredential || auth.accessExpired);
      const canOpenDevConnect =
        options.devDesktopVisible === true || options.dev.getState().visible;
      options.setData({
        ...data,
        identityLabel,
        identityDetail,
        identityTone: data.isDemoConnection
          ? "ok"
          : data.isDevConnection || auth.accessExpired
            ? "warn"
            : auth.hasCredential
              ? "ok"
              : "neutral",
        environmentLabel: data.isDemoConnection ? "演示沙箱" : formatEnvironmentLabel(data.environment),
        computerCount: data.computers.length,
        needsRelogin,
        canOpenDevConnect
      });
    }
  });

  return {
    start: () => home.start(),
    stop: () => home.stop(),
    render: () => home.render(),
    refresh: () => home.refresh(),
    reconnect: () => home.reconnect(),
    openPairing: () => home.openPairing(),
    selectComputer: (hostId) => home.selectComputer(hostId),
    openLogin: () => home.openLogin(),
    openDevConnect() {
      markManualLoginReturn();
      options.runtime.navigateTo(`${ROUTES.login}?dev=1`);
    },
    logout: () => home.logout(),
    async deleteComputer(hostId) {
      if (typeof hostId === "string" && hostId.length > 0) {
        await home.revokeHost(hostId);
      }
    }
  };
}
