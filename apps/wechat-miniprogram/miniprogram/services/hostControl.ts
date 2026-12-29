/**
 * Shared host & computer control service for Home and Settings pages.
 *
 * Owns only the host-level state and actions needed to monitor the active host,
 * switch between paired computers, revoke a computer binding, and log out:
 * - subscribes strictly to `connection`, `host`, and `auth` stores (never chats/runs/usage);
 * - tracks computer list loading/errors and awaits `listComputers` on pull-down refresh;
 * - clears stale revoke feedback on navigation, refresh, and host switches;
 * - enforces single-flight host revocation with confirmation and token refresh.
 */

import type { ResolvedEnvironment } from "../config/runtimeConfig";
import type { PageRuntime } from "../platform/pageRuntime";
import type { WechatApi } from "../platform/wechatApi";
import type { OwnedHost, OwnedHostsResponse } from "../protocol/index";
import type { RemoteErrorCode } from "../protocol/remote.generated";
import { describeErrorCode } from "../stores/connectionStore";
import { pickHostStatus } from "../stores/entityFields";
import { previewText, type Tone } from "../utils/view";
import type { AdminConnection } from "./adminConnection";
import { deactivateDemoSession, deactivateDevDesktop, markManualLoginReturn } from "./appSession";
import type { AuthSession } from "./authSession";
import type { DevConnectController } from "./devConnect";
import { createHostRevokeClient, type HostRevokeClient } from "./hostRevokeClient";
import { ROUTES, buildConnectionBanner, type ConnectionBanner } from "./pageViews";
import { subscribeConnectionStatus } from "./pageSubscriptions";
import type { PairingOutcome } from "./pairingClient";

export type CredentialSource = "wechat_code" | "dev_operator_token" | "demo" | "none";

export interface HostControlView {
  readonly banner: ConnectionBanner;
  readonly environment: string;
  readonly hasHost: boolean;
  readonly hostTitle: string;
  readonly hostSubtitle: string;
  readonly hostTone: Tone;
  readonly isDevConnection: boolean;
  readonly isDemoConnection: boolean;
  readonly selectedHostId: string;
  readonly canOpenPairing: boolean;
  readonly canRevokeHost: boolean;
  readonly computers: readonly OwnedHost[];
  readonly currentComputerName: string;
  readonly computersLoading: boolean;
  readonly computersError: string;
  readonly awaitingPairedHost: boolean;
  readonly hostStatusError: string | null;
  readonly revokeInFlight: boolean;
  readonly revokeNotice: string;
  readonly revokeError: string;
}

export interface HostControlOptions {
  readonly connection: AdminConnection;
  readonly dev: DevConnectController;
  readonly auth: AuthSession;
  readonly runtime: PageRuntime;
  readonly environmentName: string;
  readonly api: Pick<WechatApi, "request">;
  readonly environment: ResolvedEnvironment;
  /** Test seam; production always builds the client from the environment table. */
  readonly revokeClient?: HostRevokeClient;
  readonly listComputers?: () => Promise<PairingOutcome<OwnedHostsResponse>>;
  readonly onChange: () => void;
  readonly onOnline?: () => void;
  readonly onHostChange?: (info: {
    readonly hostId: string | null;
    readonly hasOnlineSnapshot: boolean;
    readonly recoveredFromOffline: boolean;
  }) => void;
  readonly onHostSwitched?: (hostId: string) => void;
}

export interface HostControl {
  start(): void;
  stop(): void;
  isStarted(): boolean;
  credentialSource(): CredentialSource;
  buildView(): HostControlView;
  hasLoadedComputers(): boolean;
  loadStatus(confirmation?: boolean): Promise<void>;
  loadComputers(): Promise<void>;
  reloadStatus(): void;
  reloadComputers(): void;
  refresh(extraTasks?: readonly Promise<unknown>[]): void;
  reconnect(): void;
  openPairing(): void;
  openLogin(): void;
  selectComputer(hostId: unknown): boolean;
  revokeHost(requestedHostId?: string): Promise<void>;
  clearRevokeFeedback(): void;
  exitDemo(): void;
  logout(): void;
}

const NOT_ADMIN_REVOKE_MESSAGE = "请先使用微信登录，再删除电脑。";
const NO_HOST_REVOKE_MESSAGE = "尚未选择电脑，无法删除。";
const MISSING_CREDENTIAL_MESSAGE = "登录状态已失效，请重新登录后再删除电脑。";
const LIST_COMPUTERS_ERROR_FALLBACK = "无法读取电脑列表，请重试。";
const LIST_COMPUTERS_NETWORK_ERROR = "网络不可用，暂时无法读取电脑列表，请稍后重试。";

export function createHostControl(options: HostControlOptions): HostControl {
  const { connection, dev, auth, runtime, onChange } = options;
  const revokeClient =
    options.revokeClient ??
    createHostRevokeClient({ api: options.api, environment: options.environment });

  let started = false;
  let computers: readonly OwnedHost[] = [];
  let computersLoaded = false;
  let computersLoading = false;
  let computersError = "";
  let computerListEpoch = 0;

  let hostStatusError: string | null = null;
  let hostStatusErrorCode: RemoteErrorCode | null = null;
  /** Target the verdict was measured against; a switch makes it describe another host. */
  let hostStatusErrorHostId: string | null = null;
  /**
   * Host-store revision observed when the `host.status` response behind `hostStatusError` arrived.
   * Only a snapshot accepted *after* this point is genuinely newer than the verdict; a snapshot
   * that already existed when the answer was observed must not count as a recovery.
   */
  let hostStatusErrorRevision = -1;
  /**
   * Set once the single follow-up read for a `host_offline` that raced with an online snapshot has
   * been issued. It is cleared only with the error itself, so one contradiction can never turn
   * into an automatic confirmation loop.
   */
  let offlineConfirmationIssued = false;

  let revokeInFlight = false;
  let revokeNotice = "";
  let revokeError = "";
  let lastStatus: string | null = null;
  let statusReadInFlight = false;
  let computersRefreshedForOnlineHostId: string | null = null;

  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeHost: (() => void) | null = null;
  let unsubscribeAuth: (() => void) | null = null;

  function credentialSource(): CredentialSource {
    const mode = auth.getState().mode;
    if (mode === "demo") {
      return "demo";
    }
    if (mode === "dev") {
      return "dev_operator_token";
    }
    return mode === "wechat" ? "wechat_code" : "none";
  }

  function clearHostStatusError(): void {
    hostStatusError = null;
    hostStatusErrorCode = null;
    hostStatusErrorHostId = null;
    hostStatusErrorRevision = -1;
    offlineConfirmationIssued = false;
  }

  function clearRevokeFeedbackState(): boolean {
    if (!revokeNotice && !revokeError) {
      return false;
    }
    revokeNotice = "";
    revokeError = "";
    return true;
  }

  /**
   * True when an accepted online snapshot for the page's current target host landed after
   * `revisionAtStart`. This proves the facts conflict, not which one is newer: a snapshot can
   * arrive after a read started yet before the desktop really goes offline. The caller therefore
   * keeps the offline verdict and confirms it once instead of trusting either side.
   */
  function onlineSnapshotSuperseded(hostId: string, revisionAtStart: number): boolean {
    const state = connection.stores.host.getState();
    return (
      state.revision > revisionAtStart &&
      state.baseSeq !== null &&
      state.host !== null &&
      state.host.hostId === hostId &&
      state.host.online === true
    );
  }

  async function loadComputers(): Promise<void> {
    if (credentialSource() !== "wechat_code" || !options.listComputers) {
      computersLoading = false;
      computersError = "";
      return;
    }
    const epoch = ++computerListEpoch;
    computersLoading = true;
    computersError = "";
    onChange();
    let result: PairingOutcome<OwnedHostsResponse>;
    try {
      result = await options.listComputers();
    } catch {
      result = {
        ok: false,
        failure: {
          kind: "network",
          code: null,
          message: LIST_COMPUTERS_NETWORK_ERROR,
          retryable: true,
          statusCode: null
        }
      };
    }
    if (!started || epoch !== computerListEpoch || credentialSource() !== "wechat_code") {
      if (epoch === computerListEpoch) {
        computersLoading = false;
      }
      return;
    }
    computersLoading = false;
    if (result.ok) {
      computers = result.value.hosts;
      computersLoaded = true;
      computersError = "";
    } else {
      computersLoaded = false;
      computersError = result.failure.message || LIST_COMPUTERS_ERROR_FALLBACK;
    }
    onChange();
  }

  /**
   * Reads `host.status` once and, for the one ambiguous case, confirms the verdict once more.
   *
   * `confirmation` marks the single follow-up read. It exists because a snapshot can land after a
   * read started yet before the desktop actually disconnected, so an online snapshot and a later
   * `host_offline` are indistinguishable by ordering alone. The first verdict is kept and one
   * newer read asks the Relay which one is current; a second `host_offline` ends the exchange.
   */
  async function loadStatus(confirmation = false): Promise<void> {
    // A confirmation queued just before a hide/unload must not read for a dead page.
    if (!started || statusReadInFlight) {
      return;
    }
    const hostId = connection.getHostId();
    if (hostId === null || connection.stores.connection.getState().status !== "online") {
      return;
    }
    statusReadInFlight = true;
    const revisionAtStart = connection.stores.host.getState().revision;
    let needsOfflineConfirmation = false;
    try {
      const result = await connection.state.loadHostStatus();
      // A host switch or page unmount while this read was in flight makes the verdict describe
      // another target/page; it must neither be recorded nor start a follow-up read.
      if (!started || connection.getHostId() !== hostId) {
        return;
      }
      // The revision observed now, with the answer in hand. The request-start revision above only
      // answers "did a snapshot land mid-read" (the conflict); it must not be remembered as the
      // verdict's baseline, or a snapshot that already existed when the verdict was recorded
      // would later look like a genuine recovery.
      const revisionAtResponse = connection.stores.host.getState().revision;
      const hasOfflineVerdict = hostStatusErrorCode === "host_offline" && hostStatusErrorHostId === hostId;
      if (result.ok) {
        // Only usable, same-host online status can supersede known offline evidence.
        const status = pickHostStatus(result.value);
        if (!hasOfflineVerdict || (status?.hostId === hostId && status.online)) {
          clearHostStatusError();
        }
      } else if (result.error.code === "host_offline") {
        // Keep the relay's offline verdict even when a newer online snapshot already landed:
        // until a fresh read answers, we cannot tell which proof is the stale one. The single
        // follow-up is what resolves it; a second offline result is kept as final.
        if (onlineSnapshotSuperseded(hostId, revisionAtStart)) {
          if (confirmation) {
            offlineConfirmationIssued = true;
          } else if (!offlineConfirmationIssued) {
            offlineConfirmationIssued = true;
            needsOfflineConfirmation = true;
          }
        }
        hostStatusError = describeErrorCode(result.error.code) || result.error.message;
        hostStatusErrorCode = result.error.code;
        hostStatusErrorHostId = hostId;
        hostStatusErrorRevision = revisionAtResponse;
      } else if (hasOfflineVerdict) {
        // A timeout (or any other non-offline failure) says nothing about whether the host is
        // online. It must not replace a verdict we already hold and let the stale online snapshot
        // paint the card green again. The known offline verdict stays until a same-host read
        // explicitly succeeds or a genuinely later online snapshot is accepted.
      } else {
        // A non-offline failure with no offline evidence yet is genuine and is shown as-is.
        hostStatusError = describeErrorCode(result.error.code) || result.error.message;
        hostStatusErrorCode = result.error.code;
        hostStatusErrorHostId = hostId;
        hostStatusErrorRevision = revisionAtResponse;
      }
    } finally {
      statusReadInFlight = false;
    }
    if (needsOfflineConfirmation) {
      // Publish the kept offline verdict first, then ask once more. The follow-up is the only
      // automatic read; a second `host_offline` is kept without another.
      onChange();
      await loadStatus(true);
      return;
    }
    onChange();
  }

  function handleConnectionChange(): void {
    const status = connection.stores.connection.getState().status;
    const previous = lastStatus;
    lastStatus = status;
    if (status === "online" && previous !== "online") {
      // A count that was stale while the host was disconnected must not be shown as current.
      void loadStatus();
      options.onOnline?.();
    }
    onChange();
  }

  function handleHostChange(): void {
    const hostId = connection.getHostId();
    if (computersRefreshedForOnlineHostId !== null && hostId !== computersRefreshedForOnlineHostId) {
      computersRefreshedForOnlineHostId = null;
    }
    let recoveredFromOffline = false;
    if (
      hostStatusErrorCode !== null &&
      hostStatusErrorHostId !== null &&
      hostId !== hostStatusErrorHostId
    ) {
      // The target changed while the verdict was on screen: it no longer describes this page.
      clearHostStatusError();
    } else if (
      hostStatusErrorCode === "host_offline" &&
      hostId !== null &&
      onlineSnapshotSuperseded(hostId, hostStatusErrorRevision)
    ) {
      recoveredFromOffline = true;
      clearHostStatusError();
    }
    const hostState = connection.stores.host.getState();
    const hasOnlineSnapshot =
      hostId !== null &&
      hostState.baseSeq !== null &&
      hostState.host !== null &&
      hostState.host.hostId === hostId &&
      hostState.host.online === true;

    options.onHostChange?.({ hostId, hasOnlineSnapshot, recoveredFromOffline });

    if (
      hasOnlineSnapshot &&
      (recoveredFromOffline ||
        (computersRefreshedForOnlineHostId !== hostId &&
          computers.some((item) => item.hostId === hostId && !item.online)))
    ) {
      computersRefreshedForOnlineHostId = hostId;
      void loadComputers();
    }
    onChange();
  }

  function handleAuthChange(): void {
    if (credentialSource() !== "wechat_code") {
      computerListEpoch += 1;
      computers = [];
      computersLoaded = false;
      computersLoading = false;
      computersError = "";
      computersRefreshedForOnlineHostId = null;
    }
    onChange();
  }

  function buildView(): HostControlView {
    const selectedHostId = connection.getHostId();
    const source = credentialSource();
    const hostState = connection.stores.host.getState();
    const status = hostState.host;
    const hasHost = status !== null;

    let hostTone: Tone = hasHost ? (status.online ? "ok" : "warn") : "neutral";
    let hostSubtitle = hasHost
      ? `${status.online ? "在线" : "离线"} · 应用 ${status.appVersion} · 协议 v${status.protocolVersion}`
      : "连接成功后由主机快照填充";
    if (hostStatusErrorCode === "host_offline" && status !== null && status.online) {
      // A verdict belongs to the target it was measured against.
      if (hostStatusErrorHostId === selectedHostId) {
        hostTone = "warn";
        hostSubtitle = `离线 · 应用 ${status.appVersion} · 协议 v${status.protocolVersion}`;
      }
    }

    const awaitingPairedHost =
      !hasHost &&
      selectedHostId !== null &&
      connection.isAwaitingPairedHost?.(selectedHostId) === true;
    if (awaitingPairedHost) {
      hostSubtitle = "配对已成功，正在等待电脑上线…";
    }
    const visibleHostStatusError =
      awaitingPairedHost && hostStatusErrorCode === "host_offline" ? null : hostStatusError;

    const liveHostName =
      source === "wechat_code" &&
      status !== null &&
      selectedHostId !== null &&
      status.hostId === selectedHostId &&
      typeof status.displayName === "string"
        ? status.displayName.trim()
        : "";
    const visibleComputers =
      source === "wechat_code"
        ? liveHostName
          ? computers.map((item) =>
              item.hostId === selectedHostId ? { ...item, displayName: liveHostName } : item
            )
          : computers
        : [];
    const currentComputerName =
      source === "wechat_code"
        ? visibleComputers.find((item) => item.hostId === selectedHostId)?.displayName ?? liveHostName
        : "";

    return {
      banner: buildConnectionBanner(connection.stores.connection.getState()),
      environment: options.environmentName,
      hasHost,
      hostTitle: hasHost ? previewText(status.displayName ?? status.hostId, 80) : "尚未获取主机状态",
      hostSubtitle,
      hostTone,
      isDevConnection: source === "dev_operator_token",
      isDemoConnection: source === "demo",
      selectedHostId: selectedHostId ?? "",
      canOpenPairing: source === "wechat_code",
      canRevokeHost: source === "wechat_code" && selectedHostId !== null,
      computers: visibleComputers,
      currentComputerName,
      computersLoading: source === "wechat_code" && computersLoading,
      computersError: source === "wechat_code" ? computersError : "",
      awaitingPairedHost,
      hostStatusError: visibleHostStatusError,
      revokeInFlight,
      revokeNotice,
      revokeError
    };
  }

  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      revokeNotice = "";
      revokeError = "";
      lastStatus = connection.stores.connection.getState().status;
      unsubscribeConnection = subscribeConnectionStatus(connection.stores.connection, handleConnectionChange);
      unsubscribeHost = connection.stores.host.subscribe(handleHostChange);
      unsubscribeAuth = auth.subscribe(handleAuthChange);
      // The list read emits synchronously. Don't show an unconfirmed empty list first.
      if (credentialSource() !== "wechat_code" || !options.listComputers) onChange();
      void loadComputers();
      void loadStatus();
    },

    stop() {
      started = false;
      computerListEpoch += 1;
      computersLoading = false;
      revokeNotice = "";
      revokeError = "";
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeHost?.();
      unsubscribeHost = null;
      unsubscribeAuth?.();
      unsubscribeAuth = null;
    },

    isStarted: () => started,
    hasLoadedComputers: () => computersLoaded,
    credentialSource,
    buildView,
    loadStatus,
    loadComputers,

    reloadStatus() {
      void loadStatus();
      onChange();
    },

    reloadComputers() {
      const cleared = clearRevokeFeedbackState();
      const willEmit = credentialSource() === "wechat_code" && options.listComputers !== undefined;
      void loadComputers();
      if (!willEmit && cleared) {
        onChange();
      }
    },

    refresh(extraTasks: readonly Promise<unknown>[] = []) {
      revokeNotice = "";
      revokeError = "";
      const hostId = connection.getHostId();
      const willEmitInLoadComputers =
        credentialSource() === "wechat_code" && options.listComputers !== undefined;
      const tasks: Promise<unknown>[] = [loadStatus(), loadComputers(), ...extraTasks];
      if (
        hostId !== null &&
        connection.stores.connection.getState().status === "online" &&
        !connection.resume.state(hostId).materialized
      ) {
        tasks.push(connection.state.requestSnapshot("手动刷新恢复快照"));
      }
      void Promise.all(tasks).then(() => {
        runtime.stopPullDownRefresh();
      });
      if (!willEmitInLoadComputers) {
        onChange();
      }
    },

    reconnect() {
      // Explicit operator action only: automatic backoff is the socket layer's job.
      connection.connect("操作员手动重连");
      if (connection.stores.connection.getState().status === "online") {
        void loadStatus();
        void loadComputers();
        options.onOnline?.();
      }
      onChange();
    },

    openPairing() {
      runtime.navigateTo(ROUTES.pairing);
    },

    openLogin() {
      // Push the connect/settings page on top of the current tab so WeChat's native back button
      // returns directly to the previous page without dropping the active session.
      markManualLoginReturn();
      runtime.navigateTo(ROUTES.login);
    },

    selectComputer(hostId) {
      if (credentialSource() !== "wechat_code") return false;
      const computer = computers.find((item) => item.hostId === hostId);
      if (!computer) return false;
      const cleared = clearRevokeFeedbackState();
      if (connection.getHostId() !== computer.hostId) {
        connection.setHostId(computer.hostId);
        connection.connect("切换电脑");
        void loadStatus();
        options.onHostSwitched?.(computer.hostId);
        onChange();
      } else if (cleared) {
        onChange();
      }
      return true;
    },

    async revokeHost(requestedHostId) {
      if (revokeInFlight) {
        return;
      }
      // The revoke endpoint must use a WeChat session, including after a token refresh.
      if (credentialSource() !== "wechat_code") {
        revokeError = NOT_ADMIN_REVOKE_MESSAGE;
        revokeNotice = "";
        onChange();
        return;
      }
      const selectedHostId = connection.getHostId();
      const hostId = requestedHostId ?? selectedHostId;
      if (hostId === null) {
        revokeError = NO_HOST_REVOKE_MESSAGE;
        revokeNotice = "";
        onChange();
        return;
      }
      const computer = computers.find((item) => item.hostId === hostId);
      if (!computer && hostId !== selectedHostId) {
        revokeError = "电脑已不在列表中，请刷新后再试。";
        revokeNotice = "";
        onChange();
        return;
      }
      const hostStatus = connection.stores.host.getState().host;
      const snapshotName = hostStatus?.hostId === hostId ? hostStatus.displayName : undefined;
      const displayName = computer?.displayName ?? snapshotName ?? hostId;
      if (auth.getAccessToken() === null && !auth.needsRefresh()) {
        revokeError = MISSING_CREDENTIAL_MESSAGE;
        revokeNotice = "";
        onChange();
        return;
      }

      // Claim the single-flight slot *before* awaiting refresh or modal: two taps that both reach
      // the confirmation must still produce exactly one request.
      revokeInFlight = true;
      revokeNotice = "";
      revokeError = "";
      onChange();
      try {
        if (auth.needsRefresh()) {
          await auth.refreshNow();
        }
        if (credentialSource() !== "wechat_code" || auth.getAccessToken() === null) {
          revokeError = MISSING_CREDENTIAL_MESSAGE;
          return;
        }

        // A dangerous, hard-to-reverse action is confirmed every time; a dismissed or failed modal
        // resolves false and sends nothing.
        const confirmed = await runtime.showConfirm({
          title: "删除电脑",
          content: `确认删除「${displayName}」？删除后将解除绑定并断开这台电脑的远程连接，只有重新扫码配对才能恢复。`,
          confirmText: "删除"
        });
        if (!confirmed) {
          return;
        }

        // Re-check in case the access token entered the refresh window while the modal was open.
        if (auth.needsRefresh()) {
          await auth.refreshNow();
        }
        const token = auth.getAccessToken();
        if (credentialSource() !== "wechat_code" || token === null) {
          revokeError = MISSING_CREDENTIAL_MESSAGE;
          return;
        }

        const outcome = await revokeClient.revoke(token, hostId);
        if (outcome.ok) {
          // A list request started before the revoke could still include this computer.
          computerListEpoch += 1;
          computersLoading = false;
          computersError = "";
          computers = computers.filter((item) => item.hostId !== hostId);
          connection.brief.clearHostCache(hostId);
          connection.butler.clearHostCache(hostId);
          connection.yearReviews.clearHostCache(hostId);
          revokeNotice = `已删除「${displayName}」。请重新扫码配对以恢复连接。`;
          if (connection.getHostId() === hostId) {
            connection.setHostId(null);
            connection.close("已删除当前电脑");
          }
        } else {
          revokeError = outcome.failure.message;
        }
      } finally {
        revokeInFlight = false;
        onChange();
      }
    },

    clearRevokeFeedback() {
      if (clearRevokeFeedbackState()) {
        onChange();
      }
    },

    exitDemo() {
      deactivateDemoSession();
      runtime.reLaunch(ROUTES.login);
    },

    logout() {
      if (auth.getState().mode === "demo") {
        void runtime
          .showConfirm({
            title: "退出演示模式",
            content: "将退出本地示例电脑演示，返回登录页以连接你的真实电脑。",
            confirmText: "退出"
          })
          .then((confirmed) => {
            if (!confirmed) {
              return;
            }
            deactivateDemoSession();
            runtime.reLaunch(ROUTES.login);
          });
        return;
      }
      void runtime
        .showConfirm({
          title: "确认退出",
          content: "将断开连接，清除这台手机上的登录状态、电脑选择和缓存，然后返回连接页。",
          confirmText: "退出"
        })
        .then((confirmed) => {
          if (!confirmed) {
            return;
          }
          // Best-effort server revocation first (a network failure must not block the local
          // cleanup), then the isolation pass, then back to the connect page.
          void auth.logout().then(() => {
            dev.signOut();
            // Reversible: drop the isolated dev-desktop context and restore the normal session.
            // Its persisted WeChat token/host/cursor were never touched by the switch.
            deactivateDevDesktop();
            runtime.reLaunch(ROUTES.login);
          });
        });
    }
  };
}
