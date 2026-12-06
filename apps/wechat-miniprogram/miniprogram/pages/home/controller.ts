/**
 * Home page controller (route `pages/home/home`).
 *
 * Renders the single-host overview: connection state, host status, run/decision/terminal counters
 * and the read-only project/decision/task summaries. It names which credential is in force, so a
 * local DEV connection is never presented as a WeChat administrator login.
 *
 * Lifecycle: `start()` on `onShow`, `stop()` on `onHide` and `onUnload`. Recovery state lives in
 * the App session, so leaving this page never loses a cursor or a connection; only the page's
 * subscriptions and `setData` traffic stop.
 */

import type { AdminConnection } from "../../services/adminConnection";
import type { AuthSession } from "../../services/authSession";
import type { DevConnectController } from "../../services/devConnect";
import type { ResolvedEnvironment } from "../../config/runtimeConfig";
import type { WechatApi } from "../../platform/wechatApi";
import {
  createHostRevokeClient,
  type HostRevokeClient
} from "../../services/hostRevokeClient";
import { ROUTES, buildHomeView, chatRoute, type HomeView } from "../../services/pageViews";
import type { DecisionKind } from "../../services/actionFlow";
import { deactivateDemoSession, deactivateDevDesktop, markManualLoginReturn } from "../../services/appSession";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { RemoteErrorCode } from "../../protocol/remote.generated";
import { describeErrorCode } from "../../stores/connectionStore";
import { pickHostStatus } from "../../stores/entityFields";
import type { OwnedHost, OwnedHostsResponse } from "../../protocol/index";
import type { PairingOutcome } from "../../services/pairingClient";
import { buildUsageCardView, EMPTY_USAGE_CARD, type UsageCardView } from "../../services/usageView";
import type { UsageProviderId } from "../../protocol/remote.generated";
import { isAgentIconKey } from "../../utils/agentAvatar";

export interface HomePageData extends HomeView {
  readonly computers: readonly OwnedHost[];
  readonly currentComputerName: string;
  readonly activeRunCount: number;
  readonly pendingDecisionCount: number;
  readonly projectCount: number;
  readonly agentCount: number;
  readonly terminalCount: number;
  readonly isIdleReady: boolean;
  readonly awaitingPairedHost: boolean;
  /** Last `host.status` read failure, redacted for display. */
  readonly hostStatusError: string | null;
  /** True from confirmation through the revoke HTTP request; the action is single-flight. */
  readonly revokeInFlight: boolean;
  /** Redacted success text; empty unless a revoke succeeded. */
  readonly revokeNotice: string;
  /** Redacted failure text (401/404/network each have their own wording); empty otherwise. */
  readonly revokeError: string;
  readonly usage: UsageCardView;
}

export interface HomeControllerOptions {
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
  /** When set by the Home page UI, preloads the first conversation page so desktop unread state and icons sync immediately. */
  readonly preloadConversations?: boolean;
  /** Set by the Home page UI only; Settings reuses this controller without the usage card. */
  readonly loadUsage?: boolean;
  readonly setData: (data: HomePageData) => void;
}

export interface HomeController {
  start(): void;
  stop(): void;
  render(): void;
  reloadStatus(): void;
  refresh(): void;
  reconnect(): void;
  openConversations(): void;
  openSettings(): void;
  openPairing(): void;
  selectComputer(hostId: unknown): boolean;
  openLogin(): void;
  exitDemo(): void;
  logout(): void;
  /** Confirms and revokes a listed computer, defaulting to the current target. Single-flight. */
  revokeHost(requestedHostId?: string): Promise<void>;
  /** Opens the chat page of an active run's conversation. */
  openRunConversation(conversationId: unknown): void;
  /** Opens the chat page of an unread conversation and marks it read. */
  openUnreadConversation(conversationId: unknown): void;
  /** Opens the chat page of an active task when it is linked to a conversation. */
  openTaskConversation(taskId: unknown): void;
  markAllRead(): void;
  approveDecision(decisionId: unknown, kind: unknown): void;
  denyDecision(decisionId: unknown, kind: unknown): void;
  confirmDecision(decisionId: unknown): void;
  onAgentAvatarError(iconKey: unknown): void;
  toggleUsageProvider(provider: unknown): void;
  refreshUsage(): void;
}

const NOT_ADMIN_REVOKE_MESSAGE = "请先使用微信登录，再删除电脑。";
const NO_HOST_REVOKE_MESSAGE = "尚未选择电脑，无法删除。";
const MISSING_CREDENTIAL_MESSAGE = "登录状态已失效，请重新登录后再删除电脑。";

export function createHomeController(options: HomeControllerOptions): HomeController {
  const { connection, dev, auth, runtime } = options;
  const revokeClient =
    options.revokeClient ??
    createHostRevokeClient({ api: options.api, environment: options.environment });
  let started = false;
  let computers: readonly OwnedHost[] = [];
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
  let lastSelectedHostId: string | null = connection.getHostId();
  let statusReadInFlight = false;
  let conversationsLoadInFlight = false;
  let conversationsSyncFailedHostId: string | null = null;
  let resyncConversationsAfterInFlight = false;
  let computersRefreshedForOnlineHostId: string | null = null;
  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeHost: (() => void) | null = null;
  let unsubscribeConversations: (() => void) | null = null;
  let unsubscribeMessages: (() => void) | null = null;
  let unsubscribeAuth: (() => void) | null = null;
  let unsubscribeRuns: (() => void) | null = null;
  let unsubscribeActions: (() => void) | null = null;
  let unsubscribeUsage: (() => void) | null = null;
  const failedAgentIcons = new Set<string>();
  const expandedUsageProviders = new Set<UsageProviderId>();

  function credentialSource(): "wechat_code" | "dev_operator_token" | "demo" | "none" {
    const mode = auth.getState().mode;
    if (mode === "demo") {
      return "demo";
    }
    if (mode === "dev") {
      return "dev_operator_token";
    }
    return mode === "wechat" ? "wechat_code" : "none";
  }

  function build(): HomePageData {
    const selectedHostId = connection.getHostId();
    if (selectedHostId !== lastSelectedHostId) {
      lastSelectedHostId = selectedHostId;
      failedAgentIcons.clear();
      expandedUsageProviders.clear();
    }
    const hostState = connection.stores.host.getState();
    const view = buildHomeView({
      connection: connection.stores.connection.getState(),
      host: hostState,
      conversations: connection.stores.conversations.getState(),
      runs: connection.stores.runs.getState(),
      messages: connection.stores.messages.getState(),
      failedAgentIcons,
      environmentName: options.environmentName,
      // Exactly which credential is in force; a DEV session is never presented as a WeChat login.
      credentialSource: credentialSource(),
      // The selected target, not the snapshot: revoke acts on what the operator chose.
      selectedHostId,
      canWrite: connection.canWrite(),
      decisionState: (decisionId) => connection.actions.decisionState(decisionId)
    });
    // A stale snapshot can still say `online` while the latest read says the host just went
    // offline. This Home-only overlay keeps that verdict visible without writing the store or
    // changing the protocol; it disappears as soon as the error is cleared.
    const status = hostState.host;
    let hostTone = view.hostTone;
    let hostSubtitle = view.hostSubtitle;
    if (hostStatusErrorCode === "host_offline" && status !== null && status.online) {
      // A verdict belongs to the target it was measured against.
      if (hostStatusErrorHostId === connection.getHostId()) {
        hostTone = "warn";
        hostSubtitle = `离线 · 应用 ${status.appVersion} · 协议 v${status.protocolVersion}`;
      }
    }
    const awaitingPairedHost =
      !view.hasHost &&
      selectedHostId !== null &&
      connection.isAwaitingPairedHost?.(selectedHostId) === true;
    if (awaitingPairedHost) {
      hostSubtitle = "配对已成功，正在等待电脑上线…";
    }
    const visibleHostStatusError =
      awaitingPairedHost && hostStatusErrorCode === "host_offline" ? null : hostStatusError;
    const source = credentialSource();
    const liveHostName =
      source === "wechat_code" &&
      status !== null &&
      status.hostId === view.selectedHostId &&
      typeof status.displayName === "string"
        ? status.displayName.trim()
        : "";
    const visibleComputers =
      source === "wechat_code"
        ? liveHostName
          ? computers.map((item) =>
              item.hostId === view.selectedHostId ? { ...item, displayName: liveHostName } : item
            )
          : computers
        : [];
    const currentComputerName =
      source === "wechat_code"
        ? visibleComputers.find((item) => item.hostId === view.selectedHostId)?.displayName ?? liveHostName
        : "";
    return {
      ...view,
      computers: visibleComputers,
      currentComputerName,
      activeRunCount: status?.activeRunCount ?? 0,
      pendingDecisionCount: status?.pendingDecisionCount ?? 0,
      projectCount: hostState.projects.length,
      agentCount: hostState.agents.length,
      terminalCount: status?.activeTerminalCount ?? 0,
      isIdleReady:
        view.hasHost &&
        !view.hasPendingDecisions &&
        view.activeRuns.length === 0 &&
        view.unreadConversations.length === 0 &&
        view.activeTasks.length === 0,
      awaitingPairedHost,
      hostTone,
      hostSubtitle,
      hostStatusError: visibleHostStatusError,
      revokeInFlight,
      revokeNotice,
      revokeError,
      usage: options.loadUsage && view.hasHost
        ? buildUsageCardView(connection.usage.getState(), expandedUsageProviders, undefined, failedAgentIcons)
        : EMPTY_USAGE_CARD
    };
  }

  function loadUsage(force = false): Promise<void> {
    return options.loadUsage ? connection.usage.refresh({ force }) : Promise.resolve();
  }

  async function loadComputers(): Promise<void> {
    if (credentialSource() !== "wechat_code" || !options.listComputers) return;
    const epoch = ++computerListEpoch;
    const result = await options.listComputers();
    if (!started || epoch !== computerListEpoch || credentialSource() !== "wechat_code") return;
    if (result.ok) computers = result.value.hosts;
    render();
  }

  function render(): void {
    if (!started) {
      return;
    }
    const data = build();
    options.setData(data);
    runtime.setTabBarBadge?.(0, data.pendingDecisions.length);
  }

  function clearHostStatusError(): void {
    hostStatusError = null;
    hostStatusErrorCode = null;
    hostStatusErrorHostId = null;
    hostStatusErrorRevision = -1;
    offlineConfirmationIssued = false;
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

  function handleHostChange(): void {
    const hostId = connection.getHostId();
    if (conversationsSyncFailedHostId !== null && hostId !== conversationsSyncFailedHostId) {
      conversationsSyncFailedHostId = null;
      resyncConversationsAfterInFlight = false;
    }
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
    if (hasOnlineSnapshot && (recoveredFromOffline || conversationsSyncFailedHostId === hostId)) {
      conversationsSyncFailedHostId = null;
      if (conversationsLoadInFlight) {
        resyncConversationsAfterInFlight = true;
      } else {
        void syncConversationsIfEnabled();
      }
    }
    if (
      hasOnlineSnapshot &&
      (recoveredFromOffline ||
        (computersRefreshedForOnlineHostId !== hostId &&
          computers.some((item) => item.hostId === hostId && !item.online)))
    ) {
      computersRefreshedForOnlineHostId = hostId;
      void loadComputers();
    }
    render();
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
      render();
      await loadStatus(true);
      return;
    }
    render();
  }

  async function syncConversationsIfEnabled(): Promise<void> {
    if (!options.preloadConversations || !started || conversationsLoadInFlight) {
      return;
    }
    const hostId = connection.getHostId();
    if (hostId === null || connection.stores.connection.getState().status !== "online") {
      return;
    }
    conversationsLoadInFlight = true;
    try {
      const outcome = await connection.state.loadConversations(true);
      if (outcome.ok) {
        if (conversationsSyncFailedHostId === hostId) {
          conversationsSyncFailedHostId = null;
        }
      } else if (outcome.reason === "rpc_error" && connection.getHostId() === hostId) {
        conversationsSyncFailedHostId = hostId;
      }
    } finally {
      conversationsLoadInFlight = false;
    }
    render();
    if (resyncConversationsAfterInFlight) {
      resyncConversationsAfterInFlight = false;
      void syncConversationsIfEnabled();
    }
  }

  function handleConnectionChange(): void {
    const status = connection.stores.connection.getState().status;
    const previous = lastStatus;
    lastStatus = status;
    if (status === "online" && previous !== "online") {
      // A count that was stale while the host was disconnected must not be shown as current.
      void loadStatus();
      void syncConversationsIfEnabled();
      void loadUsage();
    }
    render();
  }

  function respond(decisionId: unknown, kind: unknown, allow: boolean): void {
    const decisionKind: DecisionKind | null =
      kind === "permission" || kind === "authentication" ? kind : null;
    const target = build().pendingDecisions.find((item) => item.id === decisionId);
    if (!started || decisionKind === null || target === undefined || !target.canRespond || target.kind !== decisionKind) {
      return;
    }
    void connection.actions.respondDecision(target.id, decisionKind, allow).then((outcome) => {
      if (!outcome.started && outcome.reason !== undefined) {
        runtime.showToast({ title: outcome.reason, icon: "none" });
      }
      render();
    });
  }

  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      lastStatus = connection.stores.connection.getState().status;
      unsubscribeConnection = connection.stores.connection.subscribe(handleConnectionChange);
      unsubscribeHost = connection.stores.host.subscribe(handleHostChange);
      unsubscribeConversations = connection.stores.conversations.subscribe(render);
      unsubscribeMessages = connection.stores.messages.subscribe(render);
      unsubscribeAuth = auth.subscribe(render);
      unsubscribeRuns = connection.stores.runs.subscribe(render);
      unsubscribeActions = connection.actions.subscribe(render);
      if (options.loadUsage) unsubscribeUsage = connection.usage.subscribe(render);
      render();
      void loadStatus();
      void loadComputers();
      void syncConversationsIfEnabled();
      void loadUsage();
    },

    stop() {
      started = false;
      computerListEpoch += 1;
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeHost?.();
      unsubscribeHost = null;
      unsubscribeConversations?.();
      unsubscribeConversations = null;
      unsubscribeMessages?.();
      unsubscribeMessages = null;
      unsubscribeAuth?.();
      unsubscribeAuth = null;
      unsubscribeRuns?.();
      unsubscribeRuns = null;
      unsubscribeActions?.();
      unsubscribeActions = null;
      unsubscribeUsage?.();
      unsubscribeUsage = null;
    },

    render,

    reloadStatus() {
      void loadStatus();
      render();
    },

    refresh() {
      const hostId = connection.getHostId();
      const tasks: Promise<unknown>[] = [loadStatus(), syncConversationsIfEnabled(), loadUsage(true)];
      if (
        hostId !== null &&
        connection.stores.connection.getState().status === "online" &&
        !connection.resume.state(hostId).materialized
      ) {
        tasks.push(connection.state.requestSnapshot("手动刷新恢复快照"));
      }
      void loadComputers();
      void Promise.all(tasks).then(() => {
        runtime.stopPullDownRefresh();
      });
      render();
    },

    reconnect() {
      // Explicit operator action only: automatic backoff is the socket layer's job.
      connection.connect("操作员手动重连");
      if (connection.stores.connection.getState().status === "online") {
        void loadStatus();
        void loadComputers();
        void syncConversationsIfEnabled();
        void loadUsage(true);
      }
      render();
    },

    openConversations() {
      runtime.switchTab(ROUTES.conversations);
    },

    openSettings() {
      runtime.switchTab(ROUTES.settings);
    },

    openPairing() {
      runtime.navigateTo(ROUTES.pairing);
    },

    selectComputer(hostId) {
      if (credentialSource() !== "wechat_code") return false;
      const computer = computers.find((item) => item.hostId === hostId);
      if (!computer) return false;
      if (connection.getHostId() !== computer.hostId) {
        connection.setHostId(computer.hostId);
        connection.connect("切换电脑");
        void loadStatus();
        void syncConversationsIfEnabled();
        void loadUsage(true);
      }
      return true;
    },

    openLogin() {
      // Push the connect/settings page on top of the current tab so WeChat's native back button
      // returns directly to the previous page without dropping the active session.
      markManualLoginReturn();
      runtime.navigateTo(ROUTES.login);
    },

    async revokeHost(requestedHostId) {
      if (revokeInFlight) {
        return;
      }
      // The revoke endpoint must use a WeChat session, including after a token refresh.
      if (credentialSource() !== "wechat_code") {
        revokeError = NOT_ADMIN_REVOKE_MESSAGE;
        revokeNotice = "";
        render();
        return;
      }
      const selectedHostId = connection.getHostId();
      const hostId = requestedHostId ?? selectedHostId;
      if (hostId === null) {
        revokeError = NO_HOST_REVOKE_MESSAGE;
        revokeNotice = "";
        render();
        return;
      }
      const computer = computers.find((item) => item.hostId === hostId);
      if (!computer && hostId !== selectedHostId) {
        revokeError = "电脑已不在列表中，请刷新后再试。";
        revokeNotice = "";
        render();
        return;
      }
      const hostStatus = connection.stores.host.getState().host;
      const snapshotName = hostStatus?.hostId === hostId ? hostStatus.displayName : undefined;
      const displayName = computer?.displayName ?? snapshotName ?? hostId;
      if (auth.getAccessToken() === null && !auth.needsRefresh()) {
        revokeError = MISSING_CREDENTIAL_MESSAGE;
        revokeNotice = "";
        render();
        return;
      }

      // Claim the single-flight slot *before* awaiting refresh or modal: two taps that both reach
      // the confirmation must still produce exactly one request.
      revokeInFlight = true;
      revokeNotice = "";
      revokeError = "";
      render();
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
          computers = computers.filter((item) => item.hostId !== hostId);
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
        render();
      }
    },

    openRunConversation(conversationId) {
      // Only a run the host reported can be opened; the route is built from its encoded id.
      const run = build().activeRuns.find((item) => item.conversationId === conversationId);
      if (run === undefined) {
        return;
      }
      connection.markConversationRead(run.conversationId);
      runtime.navigateTo(chatRoute(run.conversationId));
    },

    openUnreadConversation(conversationId) {
      const unread = build().unreadConversations.find((item) => item.conversationId === conversationId);
      if (unread === undefined) {
        return;
      }
      connection.markConversationRead(unread.conversationId);
      runtime.navigateTo(chatRoute(unread.conversationId));
    },

    openTaskConversation(taskId) {
      const task = build().activeTasks.find((item) => item.id === taskId);
      if (task === undefined || task.conversationId === null) {
        return;
      }
      connection.markConversationRead(task.conversationId);
      runtime.navigateTo(chatRoute(task.conversationId));
    },

    markAllRead() {
      if (!started) return;
      const { unreadConversations } = build();
      if (unreadConversations.length === 0) return;
      connection.markConversationsRead(unreadConversations.map((item) => item.conversationId));
      runtime.showToast({ title: "已全部标为已读", icon: "success" });
    },

    approveDecision(decisionId, kind) {
      respond(decisionId, kind, true);
    },

    denyDecision(decisionId, kind) {
      respond(decisionId, kind, false);
    },

    confirmDecision(decisionId) {
      const target = build().pendingDecisions.find((item) => item.id === decisionId);
      if (!started || target === undefined || !target.canConfirm) {
        return;
      }
      void connection.actions.confirmDecision(target.id).then((outcome) => {
        runtime.showToast({ title: outcome.message, icon: "none" });
        render();
      });
    },

    onAgentAvatarError(iconKey) {
      if (isAgentIconKey(iconKey) && !failedAgentIcons.has(iconKey)) {
        failedAgentIcons.add(iconKey);
        render();
      }
    },

    toggleUsageProvider(provider) {
      if (provider !== "codex" && provider !== "antigravity") return;
      if (expandedUsageProviders.has(provider)) {
        expandedUsageProviders.delete(provider);
        render();
        return;
      }
      const target = build().usage.providers.find((item) => item.provider === provider);
      if (!target?.expandable) return;
      expandedUsageProviders.add(provider);
      render();
    },

    refreshUsage() {
      void loadUsage(true);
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
