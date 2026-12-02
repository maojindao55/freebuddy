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
import { deactivateDevDesktop } from "../../services/appSession";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { RemoteErrorCode } from "../../protocol/remote.generated";
import { describeErrorCode } from "../../stores/connectionStore";
import { pickHostStatus } from "../../stores/entityFields";

export interface HomePageData extends HomeView {
  /** Last `host.status` read failure, redacted for display. */
  readonly hostStatusError: string | null;
  /** True from confirmation through the revoke HTTP request; the action is single-flight. */
  readonly revokeInFlight: boolean;
  /** Redacted success text; empty unless a revoke succeeded. */
  readonly revokeNotice: string;
  /** Redacted failure text (401/404/network each have their own wording); empty otherwise. */
  readonly revokeError: string;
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
  openPairing(): void;
  openLogin(): void;
  logout(): void;
  /** Confirms, then revokes the selected host and disconnects. Single-flight. */
  revokeHost(): Promise<void>;
  /** Opens the chat page of an active run's conversation. */
  openRunConversation(conversationId: unknown): void;
  approveDecision(decisionId: unknown, kind: unknown): void;
  denyDecision(decisionId: unknown, kind: unknown): void;
  confirmDecision(decisionId: unknown): void;
}

const NOT_ADMIN_REVOKE_MESSAGE = "只有已登录的微信管理员可以撤销主机。";
const NO_HOST_REVOKE_MESSAGE = "尚未选择主机，无法撤销。";
const MISSING_CREDENTIAL_MESSAGE = "登录状态已失效，请重新登录后再撤销主机。";

export function createHomeController(options: HomeControllerOptions): HomeController {
  const { connection, dev, auth, runtime } = options;
  const revokeClient =
    options.revokeClient ??
    createHostRevokeClient({ api: options.api, environment: options.environment });
  let started = false;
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
  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeHost: (() => void) | null = null;
  let unsubscribeAuth: (() => void) | null = null;
  let unsubscribeRuns: (() => void) | null = null;
  let unsubscribeActions: (() => void) | null = null;

  function credentialSource(): "wechat_code" | "dev_operator_token" | "none" {
    const mode = auth.getState().mode;
    if (mode === "dev") {
      return "dev_operator_token";
    }
    return mode === "wechat" ? "wechat_code" : "none";
  }

  function build(): HomePageData {
    const hostState = connection.stores.host.getState();
    const view = buildHomeView({
      connection: connection.stores.connection.getState(),
      host: hostState,
      environmentName: options.environmentName,
      // Exactly which credential is in force; a DEV session is never presented as a WeChat login.
      credentialSource: credentialSource(),
      // The selected target, not the snapshot: revoke acts on what the operator chose.
      selectedHostId: connection.getHostId(),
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
    return {
      ...view,
      hostTone,
      hostSubtitle,
      hostStatusError,
      revokeInFlight,
      revokeNotice,
      revokeError
    };
  }

  function render(): void {
    if (!started) {
      return;
    }
    options.setData(build());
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
      clearHostStatusError();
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

  function handleConnectionChange(): void {
    const status = connection.stores.connection.getState().status;
    const previous = lastStatus;
    lastStatus = status;
    if (status === "online" && previous !== "online") {
      // A count that was stale while the host was disconnected must not be shown as current.
      void loadStatus();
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
      unsubscribeAuth = auth.subscribe(render);
      unsubscribeRuns = connection.stores.runs.subscribe(render);
      unsubscribeActions = connection.actions.subscribe(render);
      render();
      void loadStatus();
    },

    stop() {
      started = false;
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeHost?.();
      unsubscribeHost = null;
      unsubscribeAuth?.();
      unsubscribeAuth = null;
      unsubscribeRuns?.();
      unsubscribeRuns = null;
      unsubscribeActions?.();
      unsubscribeActions = null;
    },

    render,

    reloadStatus() {
      void loadStatus();
      render();
    },

    refresh() {
      void loadStatus().then(() => {
        runtime.stopPullDownRefresh();
      });
      render();
    },

    reconnect() {
      // Explicit operator action only: automatic backoff is the socket layer's job.
      connection.connect("操作员手动重连");
      render();
    },

    openConversations() {
      runtime.navigateTo(ROUTES.conversations);
    },

    openPairing() {
      runtime.navigateTo(ROUTES.pairing);
    },

    openLogin() {
      // Returning to the account page restores the normal session (and its own connection), so the
      // legacy DEV panel can never repoint the locked local desktop target.
      deactivateDevDesktop();
      runtime.reLaunch(ROUTES.login);
    },

    async revokeHost() {
      if (revokeInFlight) {
        return;
      }
      // The narrow action belongs to the unique administrator only; a DEV operator token is not
      // an administrator identity and must not silently borrow the revoke endpoint.
      if (credentialSource() !== "wechat_code") {
        revokeError = NOT_ADMIN_REVOKE_MESSAGE;
        revokeNotice = "";
        render();
        return;
      }
      const hostId = connection.getHostId();
      if (hostId === null) {
        revokeError = NO_HOST_REVOKE_MESSAGE;
        revokeNotice = "";
        render();
        return;
      }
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
        if (auth.getAccessToken() === null) {
          revokeError = MISSING_CREDENTIAL_MESSAGE;
          return;
        }

        // A dangerous, hard-to-reverse action is confirmed every time; a dismissed or failed modal
        // resolves false and sends nothing.
        const confirmed = await runtime.showConfirm({
          title: "紧急撤销主机",
          content: `确认撤销主机「${hostId}」？此操作会立即解除该主机与当前微信管理员的绑定并断开连接，只有重新扫码配对才能恢复。`,
          confirmText: "撤销并断开"
        });
        if (!confirmed) {
          return;
        }

        // Re-check in case the access token entered the refresh window while the modal was open.
        if (auth.needsRefresh()) {
          await auth.refreshNow();
        }
        const token = auth.getAccessToken();
        if (typeof token !== "string" || token.length === 0) {
          revokeError = MISSING_CREDENTIAL_MESSAGE;
          return;
        }

        const outcome = await revokeClient.revoke(token, hostId);
        if (outcome.ok) {
          revokeNotice = `已撤销主机「${hostId}」并断开连接；如需恢复请重新扫码配对。`;
          // The host no longer belongs to this administrator: drop the selection (which clears
          // host-scoped caches) and close the socket so nothing can keep showing it as online.
          // If the operator somehow selected another host while the request was in flight, that
          // newer selection is left untouched.
          if (connection.getHostId() === hostId) {
            connection.setHostId(null);
            connection.close("管理员紧急撤销主机");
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
      runtime.navigateTo(chatRoute(run.conversationId));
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

    logout() {
      void runtime
        .showConfirm({
          title: "退出并清除凭证",
          content: "将断开连接、尽力撤销服务端会话，并清除本机登录状态、主机标识与本地缓存，返回连接页。",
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
