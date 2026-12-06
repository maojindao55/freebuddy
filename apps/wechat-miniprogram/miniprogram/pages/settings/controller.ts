import {
  createHomeController,
  type HomeControllerOptions,
  type HomePageData
} from "../home/controller";
import type { WechatApi } from "../../platform/wechatApi";
import { markManualLoginReturn } from "../../services/appSession";
import { ROUTES } from "../../services/pageViews";
import {
  fetchProfileWithAuth,
  saveProfileWithAuth,
  type ProfileClient
} from "../../services/profileClient";
import type { AvatarModerationStatus } from "../../protocol/index";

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
  readonly canEditProfile: boolean;
  readonly profileNickname: string;
  readonly profileAvatarUrl: string;
  readonly profileAvatarStatus: AvatarModerationStatus | "";
  readonly profileSaving: boolean;
  readonly profileNotice: string;
  readonly profileError: string;
  readonly profileDirty: boolean;
}

export interface SettingsControllerOptions extends Omit<HomeControllerOptions, "setData" | "api"> {
  readonly api: HomeControllerOptions["api"] & Partial<Pick<WechatApi, "login">>;
  readonly devDesktopVisible?: boolean;
  readonly profileClient?: ProfileClient;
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
  setNicknameDraft(value: unknown): void;
  setAvatarDraft(dataUrl: string): void;
  setProfileError(message: string): void;
  saveProfile(): Promise<void>;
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
  let latestHomeData: HomePageData | null = null;
  let started = false;
  let savedNickname = "";
  let savedAvatarUrl = "";
  let profileNickname = "";
  let profileAvatarUrl = "";
  let profileAvatarStatus: AvatarModerationStatus | "" = "";
  let profileSaving = false;
  let profileNotice = "";
  let profileError = "";
  let profileDirty = false;
  let profileLoaded = false;
  let profileLoadInFlight: Promise<void> | null = null;

  function computeCanEditProfile(data: HomePageData): boolean {
    const auth = options.auth.getState();
    return Boolean(
      options.profileClient &&
      !data.isDemoConnection &&
      !data.isDevConnection &&
      auth.mode === "wechat" &&
      auth.hasCredential
    );
  }

  function resetProfileState(): void {
    savedNickname = "";
    savedAvatarUrl = "";
    profileNickname = "";
    profileAvatarUrl = "";
    profileAvatarStatus = "";
    profileSaving = false;
    profileNotice = "";
    profileError = "";
    profileDirty = false;
    profileLoaded = false;
  }

  function emit(): void {
    if (!latestHomeData) return;
    const data = latestHomeData;
    const auth = options.auth.getState();
    const canEditProfile = computeCanEditProfile(data);
    if (!canEditProfile && !data.isDemoConnection && !data.isDevConnection && !auth.hasCredential) {
      resetProfileState();
    }
    const identityLabel = data.isDemoConnection
      ? "体验演示模式"
      : data.isDevConnection
        ? "本地开发连接"
        : auth.mode === "wechat"
          ? (auth.hasCredential ? (savedNickname || "微信已登录") : "微信登录已过期")
          : "未登录";
    const identityDetail = data.isDemoConnection
      ? "本地示例电脑数据 · 随时可退出并连接真实电脑"
      : data.isDevConnection
        ? "开发直连模式 · 仅用于本机联调"
        : auth.mode === "wechat"
          ? (auth.hasCredential
              ? (savedNickname ? "微信已登录 · 已授权管理名下电脑" : "已授权管理名下电脑 · 仅本人可控制")
              : "登录凭证已过期，请前往重新登录")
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
      canOpenDevConnect,
      canEditProfile,
      profileNickname,
      profileAvatarUrl,
      profileAvatarStatus,
      profileSaving,
      profileNotice,
      profileError,
      profileDirty
    });
  }

  async function loadProfile(force: boolean): Promise<void> {
    if (!options.profileClient || !latestHomeData || !computeCanEditProfile(latestHomeData)) return;
    if (!force && (profileLoaded || profileLoadInFlight)) return;
    if (profileLoadInFlight) return profileLoadInFlight;
    const client = options.profileClient;
    const req = (async () => {
      const outcome = await fetchProfileWithAuth(options.auth, client);
      if (!started) return;
      if (outcome.ok && !profileDirty) {
        savedNickname = outcome.value.profile?.nickname ?? "";
        savedAvatarUrl = outcome.value.profile?.avatarDataUrl ?? "";
        profileNickname = savedNickname;
        profileAvatarUrl = savedAvatarUrl;
        profileAvatarStatus = outcome.value.profile?.avatarStatus ?? "";
        profileLoaded = true;
      }
    })().finally(() => {
      if (profileLoadInFlight === req) profileLoadInFlight = null;
      if (started) emit();
    });
    profileLoadInFlight = req;
    return req;
  }

  const home = createHomeController({
    ...options,
    setData(data) {
      latestHomeData = data;
      emit();
      if (started && computeCanEditProfile(data) && !profileLoaded) {
        void loadProfile(false);
      }
    }
  });

  return {
    start() {
      started = true;
      home.start();
      if (latestHomeData && computeCanEditProfile(latestHomeData)) {
        void loadProfile(false);
      }
    },
    stop() {
      started = false;
      home.stop();
    },
    render: () => home.render(),
    refresh() {
      home.refresh();
      if (latestHomeData && computeCanEditProfile(latestHomeData)) {
        void loadProfile(true);
      }
    },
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
    },
    setNicknameDraft(value) {
      if (profileSaving) return;
      const next = typeof value === "string" ? value : "";
      profileNickname = next;
      profileNotice = "";
      profileError = "";
      profileDirty = profileNickname.trim() !== savedNickname || profileAvatarUrl !== savedAvatarUrl;
      emit();
    },
    setAvatarDraft(dataUrl) {
      if (profileSaving || typeof dataUrl !== "string" || dataUrl.length === 0) return;
      profileAvatarUrl = dataUrl;
      profileAvatarStatus = "";
      profileNotice = "";
      profileError = "";
      profileDirty = profileNickname.trim() !== savedNickname || profileAvatarUrl !== savedAvatarUrl;
      emit();
    },
    setProfileError(message) {
      profileError = message;
      profileNotice = "";
      emit();
    },
    async saveProfile() {
      if (profileSaving || !options.profileClient || !latestHomeData || !computeCanEditProfile(latestHomeData)) {
        return;
      }
      const trimmedNick = profileNickname.trim();
      const nickChanged = trimmedNick !== savedNickname;
      const avatarChanged = profileAvatarUrl !== savedAvatarUrl;
      if (!nickChanged && !avatarChanged) {
        profileDirty = false;
        emit();
        return;
      }
      profileSaving = true;
      profileNotice = "";
      profileError = "";
      emit();
      try {
        const outcome = await saveProfileWithAuth(
          options.auth,
          typeof options.api?.login === "function" ? { login: options.api.login.bind(options.api) } : undefined,
          options.profileClient,
          {
            ...(nickChanged ? { nickname: trimmedNick } : {}),
            ...(avatarChanged
              ? profileAvatarUrl
                ? { avatarDataUrl: profileAvatarUrl }
                : { clearAvatar: true }
              : {})
          }
        );
        if (!outcome.ok) {
          profileError = outcome.failure.message;
          return;
        }
        savedNickname = outcome.value.profile?.nickname ?? "";
        savedAvatarUrl = outcome.value.profile?.avatarDataUrl ?? "";
        profileNickname = savedNickname;
        profileAvatarUrl = savedAvatarUrl;
        profileAvatarStatus = outcome.value.profile?.avatarStatus ?? "";
        profileDirty = false;
        profileLoaded = true;
        profileNotice = profileAvatarStatus === "pending" ? "资料已保存，头像正在等待微信审核" : "资料已保存，将同步展示到已配对电脑";
      } finally {
        profileSaving = false;
        emit();
      }
    }
  };
}
