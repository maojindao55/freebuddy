import {
  createHomeController,
  type HomeControllerOptions,
  type HomePageData
} from "../home/controller";

export interface SettingsPageData extends HomePageData {
  readonly identityLabel: string;
  readonly identityTone: "neutral" | "ok" | "warn";
  readonly environmentLabel: string;
  readonly computerCount: number;
}

export interface SettingsControllerOptions extends Omit<HomeControllerOptions, "setData"> {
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
      const identityLabel = data.isDevConnection
        ? "本地开发连接"
        : auth.mode === "wechat"
          ? (auth.hasCredential ? "微信已登录" : "微信登录已过期")
          : "未登录";
      options.setData({
        ...data,
        identityLabel,
        identityTone: data.isDevConnection || auth.accessExpired ? "warn" : auth.hasCredential ? "ok" : "neutral",
        environmentLabel: formatEnvironmentLabel(data.environment),
        computerCount: data.computers.length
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
    logout: () => home.logout(),
    async deleteComputer(hostId) {
      if (typeof hostId === "string" && hostId.length > 0) {
        await home.revokeHost(hostId);
      }
    }
  };
}
