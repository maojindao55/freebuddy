import type { ResolvedEnvironment } from "../../config/runtimeConfig";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { WechatApi } from "../../platform/wechatApi";
import type { AvatarModerationStatus, OwnedHostsResponse } from "../../protocol/index";
import type { AdminConnection } from "../../services/adminConnection";
import { markManualLoginReturn } from "../../services/appSession";
import type { AuthSession } from "../../services/authSession";
import type { DevConnectController } from "../../services/devConnect";
import { createHostControl, type HostControlView } from "../../services/hostControl";
import type { HostRevokeClient } from "../../services/hostRevokeClient";
import { ROUTES } from "../../services/pageViews";
import type { PairingOutcome } from "../../services/pairingClient";
import {
  fetchProfileWithAuth,
  saveProfileWithAuth,
  type ProfileClient
} from "../../services/profileClient";

export interface SettingsPageData extends HostControlView {
  readonly identityLabel: string;
  readonly accountUid: string;
  readonly identityDetail: string;
  readonly identityTone: "neutral" | "ok" | "warn";
  readonly environmentLabel: string;
  readonly miniProgramVersionLabel: string;
  readonly computerCount: number;
  /** True only when the user is signed out or their WeChat credential expired. */
  readonly needsRelogin: boolean;
  /** True only in develop builds where local dev-desktop or DEV Relay debugging is available. */
  readonly canOpenDevConnect: boolean;
  readonly manageComputersMode: boolean;
  readonly canEditProfile: boolean;
  readonly profileNickname: string;
  readonly profileAvatarUrl: string;
  readonly profileAvatarStatus: AvatarModerationStatus | "";
  readonly profileSaving: boolean;
  readonly profileNotice: string;
  readonly profileError: string;
  readonly profileDirty: boolean;
}

export interface SettingsControllerOptions {
  readonly connection: AdminConnection;
  readonly dev: DevConnectController;
  readonly auth: AuthSession;
  readonly runtime: PageRuntime;
  readonly environmentName: string;
  readonly api: Pick<WechatApi, "request" | "getMiniProgramVersion"> & Partial<Pick<WechatApi, "login">>;
  readonly environment: ResolvedEnvironment;
  /** Test seam; production always builds the client from the environment table. */
  readonly revokeClient?: HostRevokeClient;
  readonly listComputers?: () => Promise<PairingOutcome<OwnedHostsResponse>>;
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
  reloadComputers(): void;
  toggleManageComputers(): void;
  openComputers(): void;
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
  const { envVersion } = options.dev.getState();
  const channel = envVersion === "develop" ? "开发版" : envVersion === "trial" ? "体验版" : "";
  const version = options.api.getMiniProgramVersion?.() ?? "";
  const miniProgramVersionLabel = [/^\d/.test(version) ? `v${version}` : version, channel].filter(Boolean).join(" · ");
  let latestHostView: HostControlView | null = null;
  let started = false;
  let manageComputersMode = false;

  let accountUid = "";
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

  function computeCanEditProfile(hostView: HostControlView): boolean {
    const auth = options.auth.getState();
    return Boolean(
      options.profileClient &&
      !hostView.isDemoConnection &&
      !hostView.isDevConnection &&
      auth.mode === "wechat" &&
      auth.hasCredential
    );
  }

  function resetProfileState(): void {
    accountUid = "";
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
    if (!started || !latestHostView) return;
    const hostView = latestHostView;
    const auth = options.auth.getState();
    const canEditProfile = computeCanEditProfile(hostView);
    if (!canEditProfile && !hostView.isDemoConnection && !hostView.isDevConnection && !auth.hasCredential) {
      resetProfileState();
    }
    const canManageComputers = hostView.computers.length > 0 || hostView.canRevokeHost;
    if (manageComputersMode && !canManageComputers) {
      manageComputersMode = false;
    }

    const identityLabel = hostView.isDemoConnection
      ? "体验演示模式"
      : hostView.isDevConnection
        ? "本地开发连接"
        : auth.mode === "wechat"
          ? (auth.hasCredential ? (savedNickname || "微信已登录") : "微信登录已过期")
          : "未登录";
    const wechatDetail = !canManageComputers
      ? "已登录 FreeBuddy · 尚未绑定电脑"
      : savedNickname ? "微信已登录 · 已授权管理名下电脑" : "已授权管理名下电脑 · 仅本人可控制";
    const identityDetail = hostView.isDemoConnection
      ? "本地示例电脑数据 · 随时可退出并连接真实电脑"
      : hostView.isDevConnection
        ? "开发直连模式 · 仅用于本机联调"
        : auth.mode === "wechat"
          ? (auth.hasCredential ? wechatDetail : "登录凭证已过期，请前往重新登录")
          : "登录后可扫码绑定并管理电脑";
    const needsRelogin = !hostView.isDemoConnection && !hostView.isDevConnection && (!auth.hasCredential || auth.accessExpired);
    const canOpenDevConnect =
      options.devDesktopVisible === true || options.dev.getState().visible;

    options.setData({
      ...hostView,
      identityLabel,
      accountUid: canEditProfile ? accountUid : "",
      identityDetail,
      identityTone: hostView.isDemoConnection
        ? "ok"
        : hostView.isDevConnection || auth.accessExpired
          ? "warn"
          : auth.hasCredential
            ? "ok"
            : "neutral",
      environmentLabel: hostView.isDemoConnection ? "演示沙箱" : formatEnvironmentLabel(hostView.environment),
      miniProgramVersionLabel,
      computerCount: hostView.computers.length,
      needsRelogin,
      canOpenDevConnect,
      manageComputersMode,
      canEditProfile,
      profileNickname,
      profileAvatarUrl,
      profileAvatarStatus,
      profileSaving,
      profileNotice,
      profileError,
      profileDirty
    });
    options.runtime.setTabBarBadge?.(0, options.connection.stores.host.getState().pendingDecisions.length);
  }

  async function loadProfile(force: boolean): Promise<void> {
    if (!options.profileClient || !latestHostView || !computeCanEditProfile(latestHostView)) return;
    if (!force && (profileLoaded || profileLoadInFlight)) return;
    if (profileLoadInFlight) return profileLoadInFlight;
    const client = options.profileClient;
    const req = (async () => {
      const outcome = await fetchProfileWithAuth(options.auth, client);
      if (!started) return;
      if (outcome.ok && !profileDirty && latestHostView && computeCanEditProfile(latestHostView)) {
        accountUid = outcome.uid ?? "";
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

  const hostControl = createHostControl({
    connection: options.connection,
    dev: options.dev,
    auth: options.auth,
    runtime: options.runtime,
    environmentName: options.environmentName,
    api: options.api,
    environment: options.environment,
    ...(options.revokeClient ? { revokeClient: options.revokeClient } : {}),
    ...(options.listComputers ? { listComputers: options.listComputers } : {}),
    onChange() {
      latestHostView = hostControl.buildView();
      emit();
      if (started && computeCanEditProfile(latestHostView) && !profileLoaded) {
        void loadProfile(false);
      }
    }
  });

  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      manageComputersMode = false;
      hostControl.start();
    },

    stop() {
      started = false;
      manageComputersMode = false;
      hostControl.stop();
    },

    render() {
      if (!started) {
        return;
      }
      latestHostView = hostControl.buildView();
      emit();
    },

    refresh() {
      const hostView = latestHostView ?? hostControl.buildView();
      const extraTasks: Promise<unknown>[] = computeCanEditProfile(hostView) ? [loadProfile(true)] : [];
      hostControl.refresh(extraTasks);
    },

    reconnect: () => hostControl.reconnect(),

    reloadComputers: () => hostControl.reloadComputers(),

    toggleManageComputers() {
      const hostView = latestHostView ?? hostControl.buildView();
      const canManage = hostView.computers.length > 0 || hostView.canRevokeHost;
      const next = canManage ? !manageComputersMode : false;
      if (next === manageComputersMode) return;
      manageComputersMode = next;
      emit();
    },

    openComputers() {
      options.runtime.navigateTo(ROUTES.computers);
    },

    openPairing: () => hostControl.openPairing(),

    selectComputer(hostId) {
      if (manageComputersMode) return false;
      return hostControl.selectComputer(hostId);
    },

    openLogin: () => hostControl.openLogin(),

    openDevConnect() {
      markManualLoginReturn();
      options.runtime.navigateTo(`${ROUTES.login}?dev=1`);
    },

    logout: () => hostControl.logout(),

    async deleteComputer(hostId) {
      if (typeof hostId === "string" && hostId.length > 0) {
        await hostControl.revokeHost(hostId);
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
      const hostView = latestHostView ?? hostControl.buildView();
      if (profileSaving || !options.profileClient || !computeCanEditProfile(hostView)) {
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
        profileNotice = profileAvatarStatus === "pending"
          ? "资料已保存，头像正在等待微信审核"
          : "资料已保存，将同步到电脑端个人中心";
      } finally {
        profileSaving = false;
        emit();
      }
    }
  };
}
