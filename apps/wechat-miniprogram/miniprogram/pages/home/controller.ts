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
import type { HostRevokeClient } from "../../services/hostRevokeClient";
import { createHostControl } from "../../services/hostControl";
import { ROUTES, briefRoute, buildHomeView, chatRoute, type HomeView } from "../../services/pageViews";
import type { DecisionKind } from "../../services/actionFlow";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { OwnedHost, OwnedHostsResponse } from "../../protocol/index";
import type { PairingOutcome } from "../../services/pairingClient";
import { buildUsageCardView, EMPTY_USAGE_CARD, type UsageCardView } from "../../services/usageView";
import {
  buildHomeBriefCardView,
  EMPTY_HOME_BRIEF_CARD,
  localDateKeyFromMs,
  type HomeBriefCardView
} from "../../services/briefView";
import type { UsageProviderId } from "../../protocol/remote.generated";
import { isAgentIconKey } from "../../utils/agentAvatar";

export interface HomePageData extends HomeView {
  readonly computers: readonly OwnedHost[];
  readonly currentComputerName: string;
  readonly computersLoading: boolean;
  readonly computersError: string;
  readonly activeRunCount: number;
  readonly pendingDecisionCount: number;
  readonly projectCount: number;
  readonly agentCount: number;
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
  readonly brief: HomeBriefCardView;
}

export type HomeRenderData = Omit<
  HomePageData,
  | "environment"
  | "metrics"
  | "projects"
  | "credentialNotice"
  | "isDevConnection"
  | "canRevokeHost"
  | "computersLoading"
  | "computersError"
  | "revokeInFlight"
  | "revokeNotice"
  | "revokeError"
>;

export function pickHomeRenderData(data: HomePageData): HomeRenderData {
  return {
    banner: data.banner,
    hasHost: data.hasHost,
    hostTitle: data.hostTitle,
    hostSubtitle: data.hostSubtitle,
    hostTone: data.hostTone,
    remoteEnabled: data.remoteEnabled,
    pendingDecisions: data.pendingDecisions,
    activeTasks: data.activeTasks,
    activeRuns: data.activeRuns,
    unreadConversations: data.unreadConversations,
    hasPendingDecisions: data.hasPendingDecisions,
    canWrite: data.canWrite,
    isDemoConnection: data.isDemoConnection,
    selectedHostId: data.selectedHostId,
    canOpenPairing: data.canOpenPairing,
    computers: data.computers,
    currentComputerName: data.currentComputerName,
    activeRunCount: data.activeRunCount,
    pendingDecisionCount: data.pendingDecisionCount,
    projectCount: data.projectCount,
    agentCount: data.agentCount,
    isIdleReady: data.isIdleReady,
    awaitingPairedHost: data.awaitingPairedHost,
    hostStatusError: data.hostStatusError,
    usage: data.usage,
    brief: data.brief
  };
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
  /** Set by the Home page UI only; Settings reuses this controller without the brief card. */
  readonly loadBrief?: boolean;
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
  openComputers(): void;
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
  /** Opens the chat page of a pending decision's conversation. */
  openDecisionConversation(decisionId: unknown): void;
  focusActiveRuns(): void;
  focusPendingDecisions(): void;
  markAllRead(): void;
  approveDecision(decisionId: unknown, kind: unknown): void;
  denyDecision(decisionId: unknown, kind: unknown): void;
  confirmDecision(decisionId: unknown): void;
  onAgentAvatarError(iconKey: unknown): void;
  toggleUsageProvider(provider: unknown): void;
  refreshUsage(): void;
  openBrief(localDate?: unknown): void;
  openBriefItem(conversationId: unknown, messageId?: unknown): void;
}

export function createHomeController(options: HomeControllerOptions): HomeController {
  const { connection, runtime } = options;
  let started = false;
  let lastSelectedHostId: string | null = connection.getHostId();
  let conversationsLoadInFlight = false;
  let conversationsSyncFailedHostId: string | null = null;
  let resyncConversationsAfterInFlight = false;
  let unsubscribeConversations: (() => void) | null = null;
  let unsubscribeMessages: (() => void) | null = null;
  let unsubscribeRuns: (() => void) | null = null;
  let unsubscribeActions: (() => void) | null = null;
  let unsubscribeUsage: (() => void) | null = null;
  let unsubscribeBrief: (() => void) | null = null;
  const failedAgentIcons = new Set<string>();
  const expandedUsageProviders = new Set<UsageProviderId>();

  function loadUsage(force = false): Promise<void> {
    return options.loadUsage ? connection.usage.refresh({ force }) : Promise.resolve();
  }

  async function loadBrief(force = false): Promise<void> {
    if (!options.loadBrief) {
      return;
    }
    await connection.brief.refreshList({ force });
    if (!started) {
      return;
    }
    const latest = connection.brief.getState().list[0];
    if (latest) {
      await connection.brief.refreshDetail(latest.localDate, { force });
    }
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

  const hostControl = createHostControl({
    ...options,
    onChange: render,
    onOnline() {
      void syncConversationsIfEnabled();
      void loadUsage();
      void loadBrief();
    },
    onHostChange({ hostId, hasOnlineSnapshot, recoveredFromOffline }) {
      if (conversationsSyncFailedHostId !== null && hostId !== conversationsSyncFailedHostId) {
        conversationsSyncFailedHostId = null;
        resyncConversationsAfterInFlight = false;
      }
      if (hasOnlineSnapshot && (recoveredFromOffline || conversationsSyncFailedHostId === hostId)) {
        conversationsSyncFailedHostId = null;
        if (conversationsLoadInFlight) {
          resyncConversationsAfterInFlight = true;
        } else {
          void syncConversationsIfEnabled();
        }
      }
    },
    onHostSwitched() {
      void syncConversationsIfEnabled();
      void loadUsage(true);
      void loadBrief(true);
    }
  });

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
      credentialSource: hostControl.credentialSource(),
      // The selected target, not the snapshot: revoke acts on what the operator chose.
      selectedHostId,
      canWrite: connection.canWrite(),
      decisionState: (decisionId) => connection.actions.decisionState(decisionId)
    });
    const hostView = hostControl.buildView();
    const status = hostState.host;
    return {
      ...view,
      computers: hostView.computers,
      currentComputerName: hostView.currentComputerName,
      computersLoading: hostView.computersLoading,
      computersError: hostView.computersError,
      activeRunCount: status?.activeRunCount ?? 0,
      pendingDecisionCount: status?.pendingDecisionCount ?? 0,
      projectCount: hostState.projects.length,
      agentCount: hostState.agents.length,
      isIdleReady:
        view.hasHost &&
        hostView.hostTone === "ok" &&
        hostView.hostStatusError === null &&
        !view.hasPendingDecisions &&
        view.activeRuns.length === 0 &&
        view.unreadConversations.length === 0 &&
        view.activeTasks.length === 0,
      awaitingPairedHost: hostView.awaitingPairedHost,
      hostTone: hostView.hostTone,
      hostSubtitle: hostView.hostSubtitle,
      hostStatusError: hostView.hostStatusError,
      revokeInFlight: hostView.revokeInFlight,
      revokeNotice: hostView.revokeNotice,
      revokeError: hostView.revokeError,
      usage: options.loadUsage && view.hasHost
        ? buildUsageCardView(connection.usage.getState(), expandedUsageProviders, undefined, failedAgentIcons)
        : EMPTY_USAGE_CARD,
      brief: options.loadBrief && view.hasHost
        ? buildHomeBriefCardView(connection.brief.getState(), {
            hasHost: view.hasHost,
            canWrite: view.canWrite,
            isOnline: connection.stores.connection.getState().status === "online",
            todayDate: localDateKeyFromMs()
          })
        : EMPTY_HOME_BRIEF_CARD
    };
  }

  function render(): void {
    if (!started) {
      return;
    }
    const data = build();
    options.setData(data);
    runtime.setTabBarBadge?.(0, data.pendingDecisions.length);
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
      unsubscribeConversations = connection.stores.conversations.subscribe(render);
      unsubscribeMessages = connection.stores.messages.subscribe(render);
      unsubscribeRuns = connection.stores.runs.subscribe(render);
      unsubscribeActions = connection.actions.subscribe(render);
      if (options.loadUsage) unsubscribeUsage = connection.usage.subscribe(render);
      if (options.loadBrief) unsubscribeBrief = connection.brief.subscribe(render);
      hostControl.start();
      void syncConversationsIfEnabled();
      void loadUsage();
      void loadBrief();
    },

    stop() {
      started = false;
      hostControl.stop();
      unsubscribeConversations?.();
      unsubscribeConversations = null;
      unsubscribeMessages?.();
      unsubscribeMessages = null;
      unsubscribeRuns?.();
      unsubscribeRuns = null;
      unsubscribeActions?.();
      unsubscribeActions = null;
      unsubscribeUsage?.();
      unsubscribeUsage = null;
      unsubscribeBrief?.();
      unsubscribeBrief = null;
    },

    render,

    reloadStatus: () => hostControl.reloadStatus(),

    refresh() {
      hostControl.refresh([syncConversationsIfEnabled(), loadUsage(true), loadBrief(true)]);
    },

    reconnect: () => hostControl.reconnect(),

    openConversations() {
      runtime.switchTab(ROUTES.conversations);
    },

    openSettings() {
      runtime.switchTab(ROUTES.settings);
    },

    openComputers() {
      runtime.navigateTo(ROUTES.computers);
    },

    openPairing: () => hostControl.openPairing(),

    selectComputer: (hostId) => hostControl.selectComputer(hostId),

    openLogin: () => hostControl.openLogin(),

    revokeHost: (requestedHostId) => hostControl.revokeHost(requestedHostId),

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

    openDecisionConversation(decisionId) {
      const decision = build().pendingDecisions.find((item) => item.id === decisionId);
      if (decision === undefined || decision.conversationId.length === 0) {
        return;
      }
      connection.markConversationRead(decision.conversationId);
      runtime.navigateTo(chatRoute(decision.conversationId));
    },

    focusActiveRuns() {
      if (build().activeRuns.length > 0) {
        runtime.scrollToSelector?.("#home-runs");
      }
    },

    focusPendingDecisions() {
      if (build().hasPendingDecisions) {
        runtime.scrollToSelector?.("#home-decisions");
      }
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

    openBrief(localDate) {
      if (!started || !build().hasHost) return;
      const date = typeof localDate === "string" && localDate.length > 0 ? localDate : undefined;
      runtime.navigateTo(briefRoute(date));
    },

    openBriefItem(conversationId, messageId) {
      if (!started) return;
      const card = build().brief;
      if (typeof conversationId !== "string" || conversationId.length === 0) {
        if (build().hasHost) {
          runtime.navigateTo(briefRoute(card.localDate || undefined));
        }
        return;
      }
      const item =
        (typeof messageId === "string" && messageId.length > 0
          ? card.previewItems.find(
              (entry) =>
                entry.canJump &&
                entry.conversationId === conversationId &&
                entry.startMessageId === messageId
            )
          : undefined) ??
        card.previewItems.find((entry) => entry.canJump && entry.conversationId === conversationId);
      if (!item) {
        if (build().hasHost) {
          runtime.navigateTo(briefRoute(card.localDate || undefined));
        }
        return;
      }
      connection.markConversationRead(item.conversationId);
      runtime.navigateTo(chatRoute(item.conversationId, item.startMessageId || undefined));
    },

    exitDemo: () => hostControl.exitDemo(),

    logout: () => hostControl.logout()
  };
}
