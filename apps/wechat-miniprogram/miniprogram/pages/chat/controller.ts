/**
 * Chat page controller (route `pages/chat/chat?conversationId=...`).
 *
 * Transcript (newest window first, older history through the store cursor) plus — only when the
 * App write gate is open — a plain-text composer, the live run card with a stop control, and
 * permission/authentication decision cards. Every write goes through App-owned flows (`sends`,
 * `actions`); this controller never names a wire method, and there is no terminal affordance.
 * Live run state lives in the App `RunStore`, so leaving the page never loses streamed progress.
 *
 * Message text is rendered through `renderMessageText`: plain text, control characters removed,
 * length bounded. Nothing is interpreted as HTML, Markdown or a URL.
 *
 * Lifecycle notes: the page is torn down on `onUnload`; a message page that was already in flight
 * then resolves into the App-owned store but never calls `setData` here, because every render is
 * gated on `started`.
 */

import type { AdminConnection } from "../../services/adminConnection";
import { buildChatView, type ChatView } from "../../services/pageViews";
import type { InputEventLike, PageRuntime } from "../../platform/pageRuntime";
import type { RemoteId } from "../../protocol/remote.generated";
import type { DecisionKind } from "../../services/actionFlow";

export type ChatPageData = ChatView;

export interface ChatControllerOptions {
  readonly connection: AdminConnection;
  readonly runtime: PageRuntime;
  readonly conversationId: RemoteId;
  readonly setData: (data: ChatPageData) => void;
  /** True when the credential in force is the WeChat administrator (labels only, not a gate). */
  readonly isWechatAdmin?: () => boolean;
}

export interface ChatController {
  start(): void;
  stop(): void;
  render(): void;
  refresh(): void;
  loadOlder(): void;
  onDraftInput(event: InputEventLike): void;
  onSend(): void;
  onStopRun(): void;
  onConfirmStop(): void;
  onApproveDecision(decisionId: unknown, kind: unknown): void;
  onDenyDecision(decisionId: unknown, kind: unknown): void;
  onConfirmDecision(decisionId: unknown): void;
  onToggleThinking(thinkingKey: unknown): void;
}

function asDecisionKind(value: unknown): DecisionKind | null {
  return value === "permission" || value === "authentication" ? value : null;
}

export function createChatController(options: ChatControllerOptions): ChatController {
  const { connection, runtime, conversationId } = options;
  let started = false;
  let lastStatus: string | null = null;
  let lastRunStatus: string | null = null;
  let lastNavTitle: string | null = null;
  let wasLoaded = false;
  let lastMessageCount = 0;
  let lastRunVersion: string | null = null;
  let lastDecisionCount = 0;
  let olderLoadsInFlight = 0;
  let loadInFlight = false;
  let pendingRefresh = false;
  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeMessages: (() => void) | null = null;
  let unsubscribeConversations: (() => void) | null = null;
  let unsubscribeSends: (() => void) | null = null;
  let unsubscribeRuns: (() => void) | null = null;
  let unsubscribeActions: (() => void) | null = null;
  /** Page-local UI state: which thinking blocks the operator expanded. */
  const expandedThinking = new Set<string>();

  function titleOf(): string | null {
    const match = connection.stores.conversations
      .getState()
      .items.find((item) => item.conversationId === conversationId);
    return match === undefined ? null : match.title;
  }

  function build(): ChatPageData {
    return buildChatView(
      conversationId,
      titleOf(),
      connection.stores.messages.thread(conversationId),
      connection.stores.connection.getState(),
      {
        enabled: connection.canWrite(),
        draft: connection.sends.draft(conversationId),
        state: connection.sends.state(conversationId)
      },
      {
        run: connection.stores.runs.latestRunForConversation(conversationId),
        decisions: connection.stores.runs.decisionsForConversation(conversationId),
        stopState: (() => {
          const run = connection.stores.runs.latestRunForConversation(conversationId);
          return run === null ? null : connection.actions.stopState(run.runId);
        })(),
        decisionState: (decisionId) => connection.actions.decisionState(decisionId),
        expandedThinkingIds: expandedThinking,
        isWechatAdmin: options.isWechatAdmin?.() === true
      }
    );
  }

  function render(): void {
    if (!started) {
      return;
    }
    const view = build();
    if (view.title && view.title !== lastNavTitle) {
      lastNavTitle = view.title;
      runtime.setNavigationBarTitle(view.title);
    }

    const threadLoaded = connection.stores.messages.thread(conversationId).loaded;
    const latestRun = connection.stores.runs.latestRunForConversation(conversationId);
    const isLiveRun = latestRun?.status === "running";
    const runVersion = latestRun !== null ? `${latestRun.runId}:${latestRun.revision}` : null;
    const messageCount = view.messages.length;
    const decisionCount = view.decisions.length;

    const becameLoaded = !wasLoaded && threadLoaded && (messageCount > 0 || isLiveRun || decisionCount > 0);
    const hasNewMessages = wasLoaded && messageCount > lastMessageCount;
    const hasLiveRunUpdate = isLiveRun && runVersion !== lastRunVersion;
    const hasNewDecisions = decisionCount > lastDecisionCount;
    const shouldScroll =
      olderLoadsInFlight === 0 && (becameLoaded || hasNewMessages || hasLiveRunUpdate || hasNewDecisions);

    wasLoaded = threadLoaded;
    lastMessageCount = messageCount;
    lastRunVersion = runVersion;
    lastDecisionCount = decisionCount;

    options.setData(view);
    if (shouldScroll) {
      runtime.scrollToBottom?.();
    }
  }

  async function load(refresh: boolean): Promise<void> {
    if (loadInFlight) {
      if (refresh) {
        pendingRefresh = true;
      }
      return;
    }
    if (connection.stores.connection.getState().status !== "online") {
      render();
      return;
    }
    loadInFlight = true;
    try {
      await connection.state.loadMessages(conversationId, refresh);
    } finally {
      loadInFlight = false;
    }
    render();
    if (pendingRefresh && started) {
      pendingRefresh = false;
      void load(true);
    }
  }

  function handleConnectionChange(): void {
    const status = connection.stores.connection.getState().status;
    const previous = lastStatus;
    lastStatus = status;
    if (status === "online" && previous !== "online") {
      void load(true);
    }
    render();
  }

  function handleRunsChange(): void {
    const runStatus = connection.stores.runs.latestRunForConversation(conversationId)?.status ?? null;
    const previous = lastRunStatus;
    lastRunStatus = runStatus;
    if (
      previous === "running" &&
      (runStatus === "finished" || runStatus === "failed" || runStatus === "stopped")
    ) {
      void load(true);
    }
    render();
  }

  function respond(decisionId: unknown, kind: unknown, allow: boolean): void {
    const decisionKind = asDecisionKind(kind);
    // Only a decision the current view offers (pending, gate open, not locked) can be answered.
    const target = build().decisions.find((item) => item.decisionId === decisionId);
    if (!started || decisionKind === null || target === undefined || !target.canRespond || target.kind !== decisionKind) {
      return;
    }
    void connection.actions.respondDecision(target.decisionId, decisionKind, allow).then((outcome) => {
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
      lastRunStatus = connection.stores.runs.latestRunForConversation(conversationId)?.status ?? null;
      pendingRefresh = false;
      unsubscribeConnection = connection.stores.connection.subscribe(handleConnectionChange);
      unsubscribeMessages = connection.stores.messages.subscribe(render);
      // The conversation title lives in another store and can be renamed on the host.
      unsubscribeConversations = connection.stores.conversations.subscribe(render);
      unsubscribeSends = connection.sends.subscribe(render);
      unsubscribeRuns = connection.stores.runs.subscribe(handleRunsChange);
      unsubscribeActions = connection.actions.subscribe(render);
      render();
      void load(true);
    },

    stop() {
      started = false;
      lastRunStatus = null;
      lastNavTitle = null;
      wasLoaded = false;
      lastMessageCount = 0;
      lastRunVersion = null;
      lastDecisionCount = 0;
      olderLoadsInFlight = 0;
      pendingRefresh = false;
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeMessages?.();
      unsubscribeMessages = null;
      unsubscribeConversations?.();
      unsubscribeConversations = null;
      unsubscribeSends?.();
      unsubscribeSends = null;
      unsubscribeRuns?.();
      unsubscribeRuns = null;
      unsubscribeActions?.();
      unsubscribeActions = null;
    },

    render,

    refresh() {
      // Refresh is the operator's explicit confirmation step after an unknown outcome; it reads
      // the existing message list and keeps the idempotency key instead of resending.
      void connection.sends
        .confirm(conversationId)
        .then((outcome) => {
          if (!outcome.ok) {
            runtime.showToast({ title: outcome.message, icon: "none" });
          }
        })
        .then(() => {
          // Store-driven settlement for any stop/decision whose outcome was unknown.
          connection.actions.reconcileFromStores();
          runtime.stopPullDownRefresh();
        });
    },

    loadOlder() {
      if (!build().loadOlderEnabled) {
        return;
      }
      olderLoadsInFlight += 1;
      void load(false).finally(() => {
        olderLoadsInFlight = Math.max(0, olderLoadsInFlight - 1);
      });
    },

    onDraftInput(event) {
      const value = event?.detail?.value;
      connection.sends.setDraft(conversationId, typeof value === "string" ? value : "");
      render();
    },

    onSend() {
      if (!build().canSubmit || !started) {
        return;
      }
      void connection.sends.send(conversationId).then((outcome) => {
        if (!outcome.started && outcome.reason !== undefined) {
          runtime.showToast({ title: outcome.reason, icon: "none" });
        }
        render();
        if (started && outcome.started) {
          runtime.scrollToBottom?.();
        }
      });
    },

    onStopRun() {
      const view = build();
      const run = view.activeRun;
      if (!started || run === null || !run.canStop) {
        return;
      }
      void connection.actions.stopRun(run.runId).then((outcome) => {
        if (!outcome.started && outcome.reason !== undefined) {
          runtime.showToast({ title: outcome.reason, icon: "none" });
        }
        render();
      });
    },

    onConfirmStop() {
      const run = build().activeRun;
      if (!started || run === null || !run.canConfirmStop) {
        return;
      }
      void connection.actions.confirmStop(run.runId).then((outcome) => {
        runtime.showToast({ title: outcome.message, icon: "none" });
        render();
      });
    },

    onApproveDecision(decisionId, kind) {
      respond(decisionId, kind, true);
    },

    onDenyDecision(decisionId, kind) {
      respond(decisionId, kind, false);
    },

    onConfirmDecision(decisionId) {
      const target = build().decisions.find((item) => item.decisionId === decisionId);
      if (!started || target === undefined || !target.canConfirm) {
        return;
      }
      void connection.actions.confirmDecision(target.decisionId).then((outcome) => {
        runtime.showToast({ title: outcome.message, icon: "none" });
        render();
      });
    },

    onToggleThinking(thinkingKey) {
      if (typeof thinkingKey !== "string" || thinkingKey.length === 0 || thinkingKey.length > 200) {
        return;
      }
      if (expandedThinking.has(thinkingKey)) {
        expandedThinking.delete(thinkingKey);
      } else {
        expandedThinking.add(thinkingKey);
      }
      render();
    }
  };
}
