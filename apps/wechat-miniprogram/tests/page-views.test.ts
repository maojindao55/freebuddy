/**
 * Read-only page view-model tests.
 *
 * These are pure functions of store state, so every UI state the pages must distinguish —
 * loading, empty, offline, forbidden, incompatible, error — is asserted here without WeChat.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createConnectionStore } from "../miniprogram/stores/connectionStore";
import type { ConnectionState } from "../miniprogram/stores/connectionStore";
import { createHostStore } from "../miniprogram/stores/hostStore";
import { createConversationStore } from "../miniprogram/stores/conversationStore";
import type { ConversationListState } from "../miniprogram/stores/conversationStore";
import { createMessageStore } from "../miniprogram/stores/messageStore";
import { pickSnapshotPayload } from "../miniprogram/stores/entityFields";
import type { ConversationSummary, MessageSummary, ProjectSummary } from "../miniprogram/protocol/remote.generated";
import {
  COLLAPSE_HISTORY_CHARS,
  COLLAPSED_PREVIEW_CHARS,
  EMPTY_CONVERSATIONS_NONE,
  EMPTY_CONVERSATIONS_OFFLINE,
  EMPTY_MESSAGES_NONE,
  EMPTY_MESSAGES_OFFLINE,
  MAX_EXPANDED_MESSAGE_CHARS,
  MAX_MESSAGE_RENDER_CHARS,
  PROJECT_LIST_LIMIT,
  PROJECT_PREVIEW_LIMIT,
  READ_ONLY_NOTICE,
  RECENT_PREVIEW_LIMIT,
  ROUTES,
  buildChatView,
  buildConnectionBanner,
  buildConversationListView,
  buildHomeView,
  chatRoute,
  readConversationId,
  renderMessageText,
  roleLabelOf,
  type HomeViewInput
} from "../miniprogram/services/pageViews";
import { createRunStore } from "../miniprogram/stores/runStore";
import { formatConversationClock } from "../miniprogram/utils/view";
import type { ConnectionStatus } from "../miniprogram/services/relaySocket";
import { ISOTIME, conversationSummary, messageSummary, snapshotPayload } from "./helpers/fakeTransport";

function connectionState(status: ConnectionStatus, overrides: Partial<ConnectionState> = {}): ConnectionState {
  const store = createConnectionStore();
  store.applySocketSnapshot({
    status,
    reasonCode: null,
    reasonMessage: `${status} reason`,
    attempt: 1,
    nextRetryInMs: null,
    connectionId: null,
    serverTime: null,
    limits: null,
    suspended: false,
    violations: 0,
    droppedFrames: 0,
    heartbeatMissed: 0
  });
  if (Object.keys(overrides).length > 0) {
    store.setState((previous) => ({ ...previous, ...overrides }));
  }
  return store.getState();
}

describe("connection banner", () => {
  test("online is ok and offers no retry", () => {
    const banner = buildConnectionBanner(connectionState("online"));
    assert.equal(banner.tone, "ok");
    assert.equal(banner.canReconnect, false);
    assert.equal(banner.needsCredential, false);
    assert.equal(banner.terminal, false);
  });

  test("offline and backoff offer an explicit retry", () => {
    const offline = buildConnectionBanner(connectionState("offline"));
    assert.equal(offline.tone, "error");
    assert.equal(offline.canReconnect, true);

    const backoff = buildConnectionBanner(
      connectionState("backoff", { nextRetryInMs: 4_000 })
    );
    assert.equal(backoff.tone, "neutral");
    assert.equal(backoff.canReconnect, true);
    assert.match(backoff.detail, /4 秒后重试/);
  });

  test("backoff, connecting and authenticating share one label and tone", () => {
    const views = (["backoff", "connecting", "authenticating"] as const).map((status) =>
      buildConnectionBanner(connectionState(status))
    );
    assert.equal(new Set(views.map((banner) => `${banner.tone}:${banner.label}`)).size, 1);
  });

  test("only states that resolve on their own float over the page", () => {
    for (const status of ["backoff", "connecting", "authenticating", "offline"] as const) {
      assert.equal(buildConnectionBanner(connectionState(status)).floating, true, status);
    }
    for (const status of ["signedOut", "forbidden", "incompatible"] as const) {
      assert.equal(buildConnectionBanner(connectionState(status)).floating, false, status);
    }
  });

  test("forbidden is terminal, needs a credential and never auto-retries", () => {
    const banner = buildConnectionBanner(connectionState("forbidden"));
    assert.equal(banner.tone, "error");
    assert.equal(banner.needsCredential, true);
    assert.equal(banner.terminal, true);
    assert.equal(banner.canReconnect, false);
    assert.match(banner.label, /凭证/);
  });

  test("incompatible is terminal and does not ask for a credential", () => {
    const banner = buildConnectionBanner(connectionState("incompatible"));
    assert.equal(banner.tone, "error");
    assert.equal(banner.terminal, true);
    assert.equal(banner.needsCredential, false);
    assert.match(banner.label, /协议/);
  });

  test("signedOut asks for a credential", () => {
    const banner = buildConnectionBanner(connectionState("signedOut"));
    assert.equal(banner.needsCredential, true);
    assert.equal(banner.canReconnect, false);
  });

  test("connecting and authenticating are neutral progress states", () => {
    for (const status of ["connecting", "authenticating"] as const) {
      const banner = buildConnectionBanner(connectionState(status));
      assert.equal(banner.tone, "neutral");
      assert.equal(banner.terminal, false);
      assert.equal(banner.canReconnect, false);
    }
  });
});

describe("home view", () => {
  function recentFixture(items: readonly Record<string, unknown>[] = []) {
    const host = createHostStore();
    const payload = pickSnapshotPayload(snapshotPayload("host-1", 7));
    assert.ok(payload);
    host.replaceFromSnapshot(payload, 1_000);
    const conversations = createConversationStore();
    conversations.replaceFromSnapshot([]);
    conversations.setState((previous) => ({
      ...previous,
      items: items as unknown as ConversationSummary[]
    }));
    const runs = createRunStore();
    function view(overrides: Partial<HomeViewInput> = {}) {
      return buildHomeView({
        connection: connectionState("online"),
        host: host.getState(),
        conversations: conversations.getState(),
        runs: runs.getState(),
        nowMs: Date.parse("2026-09-14T12:00:00.000Z"),
        environmentName: "local",
        credentialSource: "wechat_code",
        selectedHostId: "host-1",
        ...overrides
      });
    }
    return { host, conversations, runs, view };
  }

  test("recent conversations sort by last-message activity with stable ties and cap at three", () => {
    const { view } = recentFixture([
      conversationSummary({ conversationId: "c-old", updatedAt: "2026-09-14T07:00:00.000Z" }),
      conversationSummary({ conversationId: "c-b", updatedAt: "2026-09-14T10:00:00.000Z" }),
      conversationSummary({
        conversationId: "c-new",
        updatedAt: "2026-09-14T08:00:00.000Z",
        lastMessageAt: "2026-09-14T11:00:00.000Z"
      }),
      conversationSummary({ conversationId: "c-a", updatedAt: "2026-09-14T10:00:00.000Z" }),
      conversationSummary({
        conversationId: "c-touched",
        updatedAt: "2026-09-14T12:00:00.000Z",
        lastMessageAt: "2026-09-14T09:00:00.000Z"
      })
    ]);
    const result = view();
    assert.deepEqual(result.recentConversations.map((row) => row.id), ["c-new", "c-a", "c-b"]);
    assert.equal(result.showConversationGuide, false);
    assert.equal(result.conversationsLoading, false);
    assert.equal(result.conversationsError, null);
  });

  test("recent rows retain the first duplicate, project and archive metadata, bounded titles and agent icons", () => {
    const longTitle = "优化会话".repeat(40);
    const { host, conversations, view } = recentFixture([
      conversationSummary({ conversationId: "c-dup", title: longTitle, projectId: " p1 ", archived: true }),
      conversationSummary({
        conversationId: "c-dup", title: "Later duplicate must not win", projectId: "p2",
        updatedAt: "2026-09-14T11:00:00.000Z"
      }),
      conversationSummary({ conversationId: "c-empty", title: " \n\u0000\t ", projectId: "missing" }),
      conversationSummary({ conversationId: "c-other", title: "Other", updatedAt: "2026-09-14T09:00:00.000Z" })
    ]);
    host.setProjects([
      { projectId: "p1", name: "FreeBuddy", updatedAt: ISOTIME },
      { projectId: "p2", name: "Wrong project", updatedAt: ISOTIME }
    ]);
    conversations.setState((previous) => ({
      ...previous,
      conversationAgents: { "c-dup": { agentId: "cli-codex-acp", name: "Codex", iconKey: "openai" } }
    }));
    const rows = view().recentConversations;
    assert.deepEqual(rows.map((row) => row.id), ["c-dup", "c-empty", "c-other"]);
    assert.equal(rows[0].conversationId, "c-dup");
    assert.equal(rows[0].route, chatRoute("c-dup"));
    assert.equal(rows[0].title, `${longTitle.slice(0, 80)}…`);
    assert.equal(rows[0].projectName, "FreeBuddy");
    assert.equal(rows[0].archived, true);
    assert.equal(rows[0].updatedAt, formatConversationClock(ISOTIME, Date.parse("2026-09-14T12:00:00.000Z")));
    assert.match(rows[0].subtitle, /FreeBuddy/);
    assert.equal(rows[0].agent.iconSrc, "/assets/agents/openai.png");
    assert.equal(rows[1].title, "新会话");
    assert.equal(rows[1].projectName, "");
    assert.equal(rows[1].agent.iconSrc, "");
    assert.equal(view({ failedAgentIcons: new Set(["openai"]) }).recentConversations[0].agent.iconSrc, "");
  });

  test("recent excludes host and tracked decisions, running conversations, unread and linked tasks before the cap", () => {
    const excluded = ["c-host-decision", "c-tracked-decision", "c-host-run", "c-tracked-run", "c-unread", "c-task"];
    const ids = [...excluded, "c-ready-1", "c-ready-2", "c-ready-3", "c-over-cap"];
    const { host, conversations, runs, view } = recentFixture(ids.map((id, index) => conversationSummary({
      conversationId: id,
      updatedAt: new Date(Date.parse(ISOTIME) - index * 60_000).toISOString()
    })));
    host.upsertPendingDecision({
      decisionId: "d-host", kind: "permission", runId: "r-decision", conversationId: "c-host-decision", summary: "Allow?"
    });
    runs.onDecisionRequested({
      decisionId: "d-tracked", kind: "authentication", runId: "r-auth", conversationId: "c-tracked-decision", summary: "Sign in?"
    });
    host.upsertActiveRun({ runId: "r-host", conversationId: "c-host-run", status: "running" });
    runs.onRunStarted({ runId: "r-tracked", conversationId: "c-tracked-run" });
    conversations.markUnread("c-unread", "message", ISOTIME);
    host.upsertActiveTask({ taskId: "t-linked", conversationId: "c-task", title: "Linked", status: "running", updatedAt: ISOTIME });
    host.upsertActiveTask({ taskId: "t-unlinked", title: "Standalone", status: "running", updatedAt: ISOTIME });
    const result = view();
    assert.deepEqual(result.recentConversations.map((row) => row.id), ["c-ready-1", "c-ready-2", "c-ready-3"]);
    assert.equal(result.pendingDecisions.length, 1);
    assert.equal(result.activeRuns.length, 1);
    assert.deepEqual(result.unreadConversations.map((row) => row.id), ["c-unread"]);
    assert.equal(result.activeTasks.length, 2);
    assert.equal(result.showConversationGuide, false);
  });

  test("finished, failed and stopped tracked runs and resolved decisions remain eligible for recent", () => {
    const { runs, view } = recentFixture(["c-finished", "c-failed", "c-stopped"].map((id) => conversationSummary({ conversationId: id })));
    runs.onRunStarted({ runId: "r-finished", conversationId: "c-finished", agentId: "cli-codex-acp" });
    runs.onRunFinished({ runId: "r-finished", conversationId: "c-finished" });
    runs.onRunFailed({ runId: "r-failed", conversationId: "c-failed", message: "Failed" });
    runs.onRunStopped({ runId: "r-stopped", conversationId: "c-stopped" });
    runs.onDecisionRequested({ decisionId: "d-resolved", kind: "permission", runId: "r-finished", conversationId: "c-finished", summary: "Allow?" });
    runs.onDecisionResolved("d-resolved", true);
    const rows = view().recentConversations;
    assert.deepEqual(rows.map((row) => row.id), ["c-failed", "c-finished", "c-stopped"]);
    assert.equal(rows[1].agent.iconSrc, "/assets/agents/openai.png");
  });

  test("cached recent rows survive offline, refresh and fetch errors without claiming an empty host", () => {
    const { conversations, view } = recentFixture([conversationSummary({ conversationId: "c-cache" })]);
    for (const overrides of [
      { connection: connectionState("offline") },
      { conversations: { ...conversations.getState(), loading: true, refreshing: true } },
      { conversations: { ...conversations.getState(), error: "会话读取失败" } }
    ]) {
      const result = view(overrides);
      assert.deepEqual(result.recentConversations.map((row) => row.id), ["c-cache"]);
      assert.equal(result.conversationsLoading, false);
      assert.equal(result.showConversationGuide, false);
      assert.equal(result.conversationsError, overrides.conversations?.error ?? null);
    }
  });

  test("conversation guide requires a confirmed complete empty list and a reachable remote-enabled host", () => {
    const { host, conversations, view } = recentFixture();
    const result = view();
    assert.equal(result.showConversationGuide, true);
    assert.deepEqual(result.recentConversations, []);
    assert.equal(result.conversationsLoading, false);
    const status = host.getState().host;
    assert.ok(status);
    for (const patch of [
      { loaded: false }, { loaded: false, loading: true, refreshing: true }, { error: "读取失败" },
      { hasMore: true }, { truncated: true }
    ]) {
      assert.equal(view({ conversations: { ...conversations.getState(), ...patch } }).showConversationGuide, false, JSON.stringify(patch));
    }
    for (const connection of [connectionState("offline"), connectionState("backoff"), connectionState("signedOut")]) {
      assert.equal(view({ connection }).showConversationGuide, false, connection.status);
    }
    for (const patch of [
      { online: false }, { remoteEnabled: false }, { activeRunCount: 1 }, { pendingDecisionCount: 1 }
    ]) {
      assert.equal(view({ host: { ...host.getState(), host: { ...status, ...patch } } }).showConversationGuide, false, JSON.stringify(patch));
    }
    assert.equal(view({ host: createHostStore().getState() }).showConversationGuide, false);
    assert.equal(view({ conversations: undefined }).showConversationGuide, false);
  });

  test("home and conversations retain a confirmed empty state until the refresh returns", () => {
    const { conversations, view } = recentFixture();
    const list = () => buildConversationListView(conversations.getState(), connectionState("online"));
    const seq = conversations.beginFetch(true);
    assert.equal(view().conversationsLoading, false);
    assert.equal(view().showConversationGuide, true);
    assert.equal(list().loading, false);
    assert.equal(list().empty, true);
    assert.equal(list().refreshEnabled, false);
    conversations.applyPage(seq, {
      items: [{ conversationId: "new", title: "New", archived: false, updatedAt: ISOTIME }],
      nextCursor: null
    }, true);
    assert.equal(view().showConversationGuide, false);
    assert.equal(view().recentConversations.length, 1);
    assert.equal(list().empty, false);
    assert.equal(list().items.length, 1);
    conversations.reset();
    conversations.beginFetch(true);
    assert.equal(list().loading, true);
    assert.equal(list().empty, false);
    assert.equal(view().conversationsLoading, true);
  });

  test("initial conversation loading requires an online empty list without an error, or an active fetch with a host", () => {
    const { conversations, view } = recentFixture();
    for (const patch of [{ loaded: false }, { loaded: false, loading: true, refreshing: true }]) {
      const result = view({ conversations: { ...conversations.getState(), ...patch } });
      assert.equal(result.conversationsLoading, true, JSON.stringify(patch));
      assert.equal(result.showConversationGuide, false);
    }
    const failed = { ...conversations.getState(), loaded: false, error: "列表读取失败" };
    assert.equal(view({ conversations: failed }).conversationsLoading, false);
    assert.equal(view({ conversations: failed }).conversationsError, "列表读取失败");
    assert.equal(view({ connection: connectionState("offline"), conversations: { ...failed, error: null } }).conversationsLoading, false);
    assert.equal(view({ host: createHostStore().getState(), conversations: { ...failed, loading: true } }).conversationsLoading, false);
    assert.equal(view({ conversations: undefined }).conversationsLoading, false);
  });

  test("work evidence prevents the conversation guide even when no recent row can be shown", () => {
    for (const work of ["host-run", "tracked-run", "host-decision", "tracked-decision", "unread", "task"] as const) {
      const { host, conversations, runs, view } = recentFixture();
      const decision = { decisionId: "d1", kind: "permission" as const, runId: "r1", conversationId: "c-work", summary: "Allow?" };
      if (work === "host-run") host.upsertActiveRun({ runId: "r1", conversationId: "c-work", status: "running" });
      if (work === "tracked-run") runs.onRunStarted({ runId: "r1", conversationId: "c-work" });
      if (work === "host-decision") host.upsertPendingDecision(decision);
      if (work === "tracked-decision") runs.onDecisionRequested(decision);
      if (work === "unread") conversations.markUnread("c-work", "success", ISOTIME);
      if (work === "task") host.upsertActiveTask({ taskId: "t1", title: "Work", status: "running", updatedAt: ISOTIME });
      assert.deepEqual(view().recentConversations, [], work);
      assert.equal(view().showConversationGuide, false, work);
    }
    const { conversations, view } = recentFixture([conversationSummary({ conversationId: "c-only-unread" })]);
    conversations.markUnread("c-only-unread", "message", ISOTIME);
    assert.deepEqual(view().recentConversations, []);
    assert.equal(view().showConversationGuide, false, "an entirely excluded raw list is not an empty list");
  });

  test("a snapshot fills the host card, counters and summaries", () => {
    const host = createHostStore();
    const payload = pickSnapshotPayload(
      snapshotPayload("host-1", 3, {
        projects: [{ projectId: "p1", name: "Project one", updatedAt: ISOTIME }],
        agents: [{ agentId: "a1", name: "Agent", available: true }],
        activeTasks: [
          { taskId: "t1", title: "Task", status: "running", updatedAt: ISOTIME },
          { taskId: "t2", title: "Linked Task", status: "running", conversationId: "c-linked", updatedAt: ISOTIME }
        ],
        pendingDecisions: [
          { decisionId: "d1", kind: "permission", runId: "r1", conversationId: "c1", summary: "Allow?" }
        ]
      })
    );
    assert.ok(payload !== null);
    host.replaceFromSnapshot(payload, 1_000);

    const view = buildHomeView({
      connection: connectionState("online"),
      host: host.getState(),
      environmentName: "local",
      credentialSource: "dev_operator_token",
      selectedHostId: "host-1"
    });

    assert.equal(view.hasHost, true);
    assert.equal(view.hostTone, "ok");
    assert.deepEqual(
      view.metrics.map((metric) => metric.label),
      ["运行中", "待决策", "终端", "项目", "Agent"]
    );
    assert.equal(view.projects.length, 1);
    assert.equal(view.activeTasks.length, 2);
    assert.deepEqual(
      view.activeTasks.map((task) => ({
        id: task.id,
        conversationId: task.conversationId,
        canOpen: task.canOpen,
        route: task.route
      })),
      [
        { id: "t1", conversationId: null, canOpen: false, route: "" },
        { id: "t2", conversationId: "c-linked", canOpen: true, route: chatRoute("c-linked") }
      ]
    );
    assert.equal(view.hasPendingDecisions, true);
    // Tasks that share an id with an active run are omitted from activeTasks so they appear once in the clickable runs card.
    host.upsertActiveRun({ runId: "t1", conversationId: "c1", status: "running", startedAt: ISOTIME });
    const dedupView = buildHomeView({
      connection: connectionState("online"),
      host: host.getState(),
      environmentName: "local",
      credentialSource: "dev_operator_token",
      selectedHostId: "host-1"
    });
    assert.equal(dedupView.activeRuns.length, 1);
    assert.equal(dedupView.activeTasks.length, 1);
    assert.equal(dedupView.activeTasks[0]?.id, "t2");
    host.removeActiveRun("t1");
    assert.equal(host.getState().activeTasks.length, 1);
    assert.equal(view.isDevConnection, true);
    // A DEV session must never be presented as an administrator login.
    assert.match(view.credentialNotice, /DEV/);
    assert.match(view.credentialNotice, /非微信管理员登录|不是微信管理员登录/);
    assert.equal(view.environment, "local");
    // The emergency revoke action belongs to the WeChat administrator only.
    assert.equal(view.selectedHostId, "host-1");
    assert.equal(view.canRevokeHost, false);
  });

  test("without a snapshot the home view says so instead of inventing a host", () => {
    const view = buildHomeView({
      connection: connectionState("offline"),
      host: createHostStore().getState(),
      environmentName: "dev",
      credentialSource: "none",
      selectedHostId: null
    });
    assert.equal(view.hasHost, false);
    assert.equal(view.hostTone, "neutral");
    assert.deepEqual(view.metrics, []);
    assert.equal(view.isDevConnection, false);
    assert.match(view.credentialNotice, /只读/);
    assert.equal(view.banner.tone, "error");
    assert.equal(view.canRevokeHost, false);
  });

  test("offers revoke only to the WeChat administrator and only with a selected host", () => {
    const host = createHostStore();
    const payload = pickSnapshotPayload(snapshotPayload("host-1", 3));
    assert.ok(payload !== null);
    host.replaceFromSnapshot(payload, 1_000);

    const base = {
      connection: connectionState("online"),
      host: host.getState(),
      environmentName: "prod"
    } as const;

    const admin = buildHomeView({ ...base, credentialSource: "wechat_code", selectedHostId: "host-1" });
    assert.equal(admin.canRevokeHost, true);
    assert.equal(admin.canOpenPairing, true);
    assert.equal(admin.selectedHostId, "host-1");

    const noHost = buildHomeView({ ...base, credentialSource: "wechat_code", selectedHostId: null });
    assert.equal(noHost.canRevokeHost, false, "a host must be selected before revoke is offered");
    assert.equal(noHost.canOpenPairing, true, "pairing remains reachable after revoking a host");

    const dev = buildHomeView({ ...base, credentialSource: "dev_operator_token", selectedHostId: "host-1" });
    assert.equal(dev.canRevokeHost, false, "a DEV token is not the unique administrator");
    assert.equal(dev.canOpenPairing, false);

    const none = buildHomeView({ ...base, credentialSource: "none", selectedHostId: "host-1" });
    assert.equal(none.canRevokeHost, false);
    assert.equal(none.canOpenPairing, false);
  });

  test("activeRuns on home resolve conversation title, project name, time and agent avatar consistently with conversation list", () => {
    const host = createHostStore();
    const payload = pickSnapshotPayload(
      snapshotPayload("host-1", 5, {
        projects: [{ projectId: "proj-1", name: "FreeBuddy", updatedAt: ISOTIME }],
        agents: [{ agentId: "cli-codex-acp", name: "Codex", available: true }],
        activeRuns: [
          {
            runId: "run-99",
            conversationId: "conv-42",
            agentId: "cli-codex-acp",
            status: "running",
            startedAt: "2026-09-14T10:00:00.000Z"
          }
        ],
        pendingDecisions: [
          {
            decisionId: "dec-1",
            kind: "permission",
            runId: "run-99",
            conversationId: "conv-42",
            summary: "允许写入文件？"
          }
        ]
      })
    );
    assert.ok(payload !== null);
    host.replaceFromSnapshot(payload, 1_000);

    const conversations = createConversationStore();
    conversations.replaceFromSnapshot([
      conversationSummary({
        conversationId: "conv-42",
        projectId: "proj-1",
        title: "优化底导和会话列表 UI",
        updatedAt: "2026-09-14T10:05:00.000Z"
      }) as unknown as ConversationSummary
    ]);

    const view = buildHomeView({
      connection: connectionState("online"),
      host: host.getState(),
      conversations: conversations.getState(),
      nowMs: Date.parse("2026-09-14T12:00:00.000Z"),
      environmentName: "prod",
      credentialSource: "wechat_code",
      selectedHostId: "host-1"
    });

    assert.equal(view.activeRuns.length, 1);
    const runRow = view.activeRuns[0];
    assert.equal(runRow.title, "优化底导和会话列表 UI");
    assert.equal(runRow.projectName, "FreeBuddy");
    assert.equal(runRow.hasPendingDecision, true);
    assert.equal(runRow.isRunning, true);
    assert.equal(runRow.agent.iconSrc, "/assets/agents/openai.png");
    assert.ok(runRow.updatedAt.length > 0);
    assert.match(view.pendingDecisions[0].subtitle, /优化底导和会话列表 UI/);
  });
});

describe("conversation list view", () => {
  function listState(
    items: readonly unknown[],
    overrides: Partial<ConversationListState> = {}
  ): ConversationListState {
    const store = createConversationStore();
    store.replaceFromSnapshot(items as unknown as ConversationSummary[]);
    if (Object.keys(overrides).length > 0) {
      store.setState((previous) => ({ ...previous, ...overrides }));
    }
    return store.getState();
  }

  test("rows carry a formatted subtitle and a bounded title", () => {
    const view = buildConversationListView(
      listState([conversationSummary({ conversationId: "c1", title: "Hello", archived: true })]),
      connectionState("online")
    );
    assert.equal(view.items.length, 1);
    assert.equal(view.items[0].id, "c1");
    assert.equal(view.items[0].archived, true);
    assert.match(view.items[0].subtitle, /c1/);
    assert.equal(view.items[0].agent.iconSrc, "");
    assert.equal(view.empty, false);
  });

  test("rows resolve agent icons from conversationAgents, fall back to run/host agents, and clear failed icons", () => {
    const state = listState(
      [
        conversationSummary({ conversationId: "c-direct", title: "Direct icon" }),
        conversationSummary({ conversationId: "c-remote", title: "LobeHub icon" }),
        conversationSummary({ conversationId: "c-inferred", title: "Inferred from run" })
      ],
      {
        conversationAgents: {
          "c-direct": { agentId: "cli-claude-agent-acp", name: "ClaudeCode", iconKey: "claude" },
          "c-remote": { name: "Custom", iconKey: "lobehub-custom" }
        }
      }
    );
    const runs = createRunStore();
    runs.onRunStarted({
      runId: "r1",
      conversationId: "c-inferred",
      agentId: "cli-codex-acp"
    });
    const view = buildConversationListView(
      state,
      connectionState("online"),
      runs.getState(),
      {
        agents: [{ agentId: "cli-codex-acp", name: "Codex", available: true }]
      }
    );
    const byId = Object.fromEntries(view.items.map((row) => [row.id, row.agent]));
    assert.equal(byId["c-direct"].iconSrc, "/assets/agents/claude.png");
    assert.match(byId["c-remote"].iconSrc, /lobehub-custom\.webp$/);
    assert.equal(byId["c-inferred"].iconSrc, "/assets/agents/openai.png");

    const degraded = buildConversationListView(state, connectionState("online"), undefined, {
      failedAgentIcons: new Set(["lobehub-custom"])
    });
    const degradedRemote = degraded.items.find((row) => row.id === "c-remote");
    assert.equal(degradedRemote?.agent.iconSrc, "");
  });

  test("an empty list is explained differently when the host is unreachable", () => {
    const offline = buildConversationListView(listState([]), connectionState("offline"));
    assert.equal(offline.empty, true);
    assert.equal(offline.emptyMessage, EMPTY_CONVERSATIONS_OFFLINE);
    assert.equal(offline.refreshEnabled, false);

    const online = buildConversationListView(listState([]), connectionState("online"));
    assert.equal(online.emptyMessage, EMPTY_CONVERSATIONS_NONE);
    assert.equal(online.refreshEnabled, true);
  });

  test("pagination is offered only when a cursor exists, the host is reachable and nothing is loading", () => {
    const loaded = listState([conversationSummary()], { hasMore: true, cursor: "page-2" });
    assert.equal(buildConversationListView(loaded, connectionState("online")).loadMoreEnabled, true);
    assert.equal(
      buildConversationListView({ ...loaded, loading: true }, connectionState("online")).loadMoreEnabled,
      false
    );
    assert.equal(
      buildConversationListView(loaded, connectionState("backoff")).loadMoreEnabled,
      false
    );
    assert.equal(
      buildConversationListView({ ...loaded, hasMore: false }, connectionState("online")).loadMoreEnabled,
      false
    );
  });

  test("a fetch error is surfaced and suppresses the empty state", () => {
    const state = listState([], { error: "主机离线", loaded: true });
    const view = buildConversationListView(state, connectionState("online"));
    assert.equal(view.error, "主机离线");
    assert.equal(view.empty, false);
  });

  test("truncation is reported, not hidden", () => {
    const state = listState([conversationSummary()], { truncated: true });
    assert.equal(buildConversationListView(state, connectionState("online")).truncated, true);
  });

  test("formatConversationClock distinguishes same day, same year, and earlier years", () => {
    const now = new Date(2026, 8, 14, 15, 30, 0).getTime();
    const sameDay = new Date(2026, 8, 14, 9, 5, 0).toISOString();
    const sameYear = new Date(2026, 7, 3, 21, 7, 0).toISOString();
    const priorYear = new Date(2025, 11, 31, 23, 59, 0).toISOString();

    assert.equal(formatConversationClock(sameDay, now), "09:05");
    assert.equal(formatConversationClock(sameYear, now), "08-03 21:07");
    assert.equal(formatConversationClock(priorYear, now), "2025-12-31");
    assert.equal(formatConversationClock("not-a-date", now), "--:--");
  });

  test("groups conversations by project, sorts groups and rows by activity, and routes unassigned rows to recent", () => {
    const projects: ProjectSummary[] = [
      { projectId: "p-empty", name: "Empty Repo", updatedAt: "2026-09-14T12:00:00.000Z" },
      { projectId: "p-older", name: "Older Project", updatedAt: "2026-09-14T08:00:00.000Z" },
      { projectId: "p-newer", name: "Newer Project", updatedAt: "2026-09-14T09:00:00.000Z" }
    ];
    const items = [
      conversationSummary({
        conversationId: "c-old-p",
        projectId: "p-older",
        title: "Old project chat",
        updatedAt: "2026-09-14T08:00:00.000Z"
      }),
      conversationSummary({
        conversationId: "c-new-1",
        projectId: "p-newer",
        title: "Older in newer project",
        updatedAt: "2026-09-14T09:00:00.000Z"
      }),
      conversationSummary({
        conversationId: "c-new-2",
        projectId: "p-newer",
        title: "Latest in newer project",
        updatedAt: "2026-09-14T09:00:00.000Z",
        lastMessageAt: "2026-09-14T11:30:00.000Z"
      }),
      conversationSummary({
        conversationId: "c-unassigned",
        title: "Unassigned chat",
        updatedAt: "2026-09-14T10:00:00.000Z"
      }),
      conversationSummary({
        conversationId: "c-orphan",
        projectId: "p-deleted",
        title: "Orphan chat",
        updatedAt: "2026-09-14T09:30:00.000Z"
      })
    ];
    const view = buildConversationListView(
      listState(items),
      connectionState("online"),
      undefined,
      { projects, nowMs: Date.parse("2026-09-14T12:00:00.000Z") }
    );

    assert.deepEqual(
      view.projectGroups.map((group) => group.projectId),
      ["p-newer", "p-older", "p-empty"]
    );
    assert.deepEqual(
      view.projectGroups[0].visibleItems.map((row) => row.id),
      ["c-new-2", "c-new-1"]
    );
    assert.equal(view.projectGroups[0].expanded, true, "first active project auto-expands");
    assert.equal(view.projectGroups[1].expanded, false);
    assert.equal(view.projectGroups[2].expanded, false);
    assert.deepEqual(
      view.recentItems.map((row) => row.id),
      ["c-unassigned", "c-orphan"]
    );
    assert.equal(view.items[0].subtitle, "c-new-2", "subtitle drops duplicated timestamp");
    assert.equal(view.items[0].hasBadges, false);
  });

  test("auto-expands urgent projects, respects collapse overrides, and enforces preview limits without hiding urgent items", () => {
    const runs = createRunStore();
    runs.onRunStarted({ runId: "r-urgent", conversationId: "c-p2-urgent" });
    runs.onDecisionRequested({
      decisionId: "d-recent",
      kind: "permission",
      runId: "r-recent",
      conversationId: "c-recent-9" as string,
      summary: "Need approval"
    });

    const projects: ProjectSummary[] = [];
    for (let i = 0; i < PROJECT_LIST_LIMIT + 2; i += 1) {
      projects.push({
        projectId: `p-${i}`,
        name: `Project ${i}`,
        updatedAt: "2026-09-14T10:00:00.000Z"
      });
    }

    const conversations: Record<string, unknown>[] = [];
    const baseMs = Date.parse("2026-09-14T10:00:00.000Z");
    for (let i = 0; i < PROJECT_LIST_LIMIT + 2; i += 1) {
      conversations.push(
        conversationSummary({
          conversationId: `c-p${i}-head`,
          projectId: `p-${i}`,
          updatedAt: new Date(baseMs - i * 60_000).toISOString()
        })
      );
    }
    for (let j = 0; j < PROJECT_PREVIEW_LIMIT + 2; j += 1) {
      conversations.push(
        conversationSummary({
          conversationId: j === PROJECT_PREVIEW_LIMIT + 1 ? "c-p2-urgent" : `c-p2-${j}`,
          projectId: "p-2",
          updatedAt: new Date(baseMs - (j + 10) * 60_000).toISOString()
        })
      );
    }
    for (let k = 0; k < RECENT_PREVIEW_LIMIT + 2; k += 1) {
      conversations.push(
        conversationSummary({
          conversationId: `c-recent-${k}`,
          updatedAt: new Date(baseMs - k * 60_000).toISOString()
        })
      );
    }

    const view = buildConversationListView(
      listState(conversations),
      connectionState("online"),
      runs.getState(),
      { projects, collapsedProjectIds: new Set(["p-2"]) }
    );

    assert.equal(view.projectGroups[2].expanded, false, "collapsedProjectIds overrides auto-expand");
    assert.equal(view.visibleProjectGroups.length, PROJECT_LIST_LIMIT);
    assert.equal(view.hiddenProjectCount, 2);

    const expandedView = buildConversationListView(
      listState(conversations),
      connectionState("online"),
      runs.getState(),
      { projects }
    );
    const p2 = expandedView.projectGroups.find((g) => g.projectId === "p-2");
    assert.ok(p2);
    assert.equal(p2.expanded, true);
    assert.equal(p2.visibleItems.length, PROJECT_PREVIEW_LIMIT + 1, "urgent item stays visible past preview limit");
    assert.ok(p2.visibleItems.some((item) => item.id === "c-p2-urgent"));
    assert.equal(p2.hiddenCount, 2);

    assert.equal(
      expandedView.visibleRecentItems.length,
      RECENT_PREVIEW_LIMIT + 1,
      "urgent recent row stays visible past recent preview limit"
    );
    assert.ok(expandedView.visibleRecentItems.some((item) => item.id === "c-recent-9"));
    assert.equal(expandedView.hiddenRecentCount, 1);
  });
});

describe("chat view", () => {
  function threadState(items: readonly unknown[], overrides: Record<string, unknown> = {}) {
    const store = createMessageStore();
    for (const item of items) {
      store.upsert(item as unknown as MessageSummary);
    }
    // `thread()` returns a complete default thread, so the empty-list case stays well formed.
    const base = store.thread("c1");
    store.setState((previous) => ({
      ...previous,
      threads: { ...previous.threads, c1: { ...base, loaded: true, ...overrides } }
    }));
    return store.thread("c1");
  }

  test("messages are plain text, labelled by role and never a write surface", () => {
    const thread = threadState([messageSummary({ messageId: "m1", role: "assistant", content: "hi" })]);
    const view = buildChatView("c1", "Alpha", thread, connectionState("online"));

    assert.equal(view.title, "Alpha");
    assert.equal(view.messages.length, 1);
    assert.equal(view.messages[0].roleLabel, "助手");
    assert.equal(view.messages[0].text, "hi");
    // The type-level guarantee that this stage has no send path.
    assert.equal(view.canSend, false);
    assert.match(view.readonlyNotice, /只读/);
    assert.ok(!("send" in view));
  });

  test("a new writable conversation can attach before its first message", () => {
    const thread = threadState([], { loaded: false, loading: true });
    const send = { enabled: true, draft: "", state: null };
    const view = buildChatView("c1", null, thread, connectionState("online"), send);
    assert.equal(view.messages.length, 0);
    assert.equal(view.canSend, true);
    assert.equal(view.canAttach, true);
    assert.equal(view.canSubmit, false);

    assert.equal(buildChatView("c1", null, thread, connectionState("offline"), send).canAttach, false);
    assert.equal(buildChatView("c1", null, thread, connectionState("online"), { ...send, enabled: false }).canAttach, false);

    const runs = createRunStore();
    runs.onRunStarted({ runId: "r1", conversationId: "c1" });
    const running = buildChatView("c1", null, thread, connectionState("online"), send, {
      run: runs.latestRunForConversation("c1"),
      decisions: [],
      stopState: null,
      decisionState: () => null
    });
    assert.equal(running.canAttach, false);
  });

  test("role labels cover every protocol role", () => {
    assert.equal(roleLabelOf("user"), "我");
    assert.equal(roleLabelOf("assistant"), "助手");
    assert.equal(roleLabelOf("system"), "系统");
  });

  test("control characters are removed, newlines survive and length is bounded", () => {
    const raw = `line1\r\nline2\u0000\u0007\ttab`;
    const rendered = renderMessageText(raw);
    assert.equal(rendered, "line1\nline2\ttab");
    assert.ok(!rendered.includes("\u0000"));
    assert.ok(!rendered.includes("\u0007"));

    const huge = "x".repeat(MAX_MESSAGE_RENDER_CHARS + 100);
    const bounded = renderMessageText(huge);
    assert.equal(bounded.length, MAX_MESSAGE_RENDER_CHARS + 1);
    assert.ok(bounded.endsWith("…"));
  });

  test("markup and scheme-looking text stays inert plain text", () => {
    // Nothing is escaped into HTML, nothing is interpreted: the output is the input, and the WXML
    // renders it through <text>, so there is no execution surface.
    const html = `<script>alert(1)</script><a href="javascript:alert(2)">x</a>`;
    assert.equal(renderMessageText(html), html);
    assert.equal(renderMessageText("![](http://example.com/x.png)"), "![](http://example.com/x.png)");
  });

  test("an empty thread explains itself differently offline", () => {
    const offline = buildChatView("c1", null, threadState([], { loaded: true }), connectionState("offline"));
    assert.equal(offline.empty, true);
    assert.equal(offline.emptyMessage, EMPTY_MESSAGES_OFFLINE);
    assert.equal(offline.title, "c1", "无标题时回退到短 id");
    assert.equal(offline.loadOlderEnabled, false);

    const online = buildChatView("c1", null, threadState([], { loaded: true }), connectionState("online"));
    assert.equal(online.emptyMessage, EMPTY_MESSAGES_NONE);
  });

  test("older history is offered only with a cursor and no in-flight load", () => {
    const withMore = threadState([messageSummary()], { hasMore: true, loaded: true });
    assert.equal(buildChatView("c1", "t", withMore, connectionState("online")).loadOlderEnabled, true);
    assert.equal(
      buildChatView("c1", "t", { ...withMore, loading: true }, connectionState("online")).loadOlderEnabled,
      false
    );
  });

  test("a host-truncated message is flagged in the view", () => {
    const thread = threadState([messageSummary({ truncated: true })]);
    assert.equal(buildChatView("c1", "t", thread, connectionState("online")).messages[0].truncated, true);
  });

  test("collapses long historical messages with closed fences, keeps latest concise, and caps expanded output at 20k chars", () => {
    const fencedHistory = "说明：\n```ts\n" + Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n```";
    const latestMedium = "最新回复 ".repeat(400); // > 1,200 chars, <= 4,000 chars
    assert.ok(fencedHistory.length > COLLAPSE_HISTORY_CHARS || fencedHistory.split("\n").length > 24);
    assert.ok(latestMedium.length > COLLAPSE_HISTORY_CHARS && latestMedium.length <= MAX_MESSAGE_RENDER_CHARS);

    const thread = threadState([
      messageSummary({ messageId: "m-old", role: "assistant", content: fencedHistory, createdAt: "2026-09-14T10:00:00.000Z" }),
      messageSummary({ messageId: "m-last", role: "assistant", content: latestMedium, createdAt: "2026-09-14T10:01:00.000Z" })
    ]);

    const collapsedView = buildChatView("c1", "t", thread, connectionState("online"));
    const oldMsg = collapsedView.messages[0];
    const lastMsg = collapsedView.messages[1];
    assert.equal(oldMsg.collapsed, true);
    assert.equal(oldMsg.expandable, true);
    assert.equal(oldMsg.expandLabel, "展开全文");
    assert.equal(oldMsg.anchorId, "m-old");
    assert.ok(oldMsg.text.length <= COLLAPSED_PREVIEW_CHARS + 10);
    assert.ok(oldMsg.blocks.some((block) => block.type === "code"), "unclosed preview fence must stay valid code block");
    assert.equal(lastMsg.collapsed, false);
    assert.equal(lastMsg.expandable, false);

    // Expanding historical message restores full content; >20k chars is bounded with explicit notice.
    const expandedOld = buildChatView("c1", "t", thread, connectionState("online"), undefined, {
      run: null,
      decisions: [],
      stopState: null,
      decisionState: () => null,
      expandedMessageIds: new Set(["m-old"])
    });
    assert.equal(expandedOld.messages[0].collapsed, false);
    assert.equal(expandedOld.messages[0].expandLabel, "收起");
    assert.equal(expandedOld.messages[0].text, fencedHistory);

    const huge = "字".repeat(MAX_EXPANDED_MESSAGE_CHARS + 500);
    const hugeThread = threadState([messageSummary({ messageId: "m-huge", role: "assistant", content: huge })]);
    const hugeCollapsed = buildChatView("c1", "t", hugeThread, connectionState("online"));
    assert.equal(hugeCollapsed.messages[0].collapsed, true);
    assert.equal(hugeCollapsed.messages[0].expandable, true);
    assert.equal(hugeCollapsed.messages[0].expandLabel, "展开更多内容");
    assert.equal(hugeCollapsed.messages[0].text.length, MAX_MESSAGE_RENDER_CHARS + 1);
    assert.equal(hugeCollapsed.messages[0].clippedByClient, false);

    const hugeExpanded = buildChatView("c1", "t", hugeThread, connectionState("online"), undefined, {
      run: null,
      decisions: [],
      stopState: null,
      decisionState: () => null,
      expandedMessageIds: new Set(["m-huge"])
    });
    assert.equal(hugeExpanded.messages[0].collapsed, false);
    assert.equal(hugeExpanded.messages[0].expandLabel, "收起");
    assert.equal(hugeExpanded.messages[0].text.length, MAX_EXPANDED_MESSAGE_CHARS + 1);
    assert.equal(hugeExpanded.messages[0].clippedByClient, true);

    // Active streaming reply must never be collapsed.
    const runs = createRunStore();
    runs.onRunStarted({ runId: "r-live", conversationId: "c1" });
    runs.onRunStream({ runId: "r-live", conversationId: "c1", index: 0, item: { kind: "text", role: "assistant", content: latestMedium } });
    const streaming = buildChatView(
      "c1",
      "t",
      threadState([messageSummary({ messageId: "m-stream", role: "assistant", runId: "r-live", content: "" })]),
      connectionState("online"),
      undefined,
      { run: runs.latestRunForConversation("c1"), decisions: [], stopState: null, decisionState: () => null }
    );
    assert.equal(streaming.messages[0].running, true);
    assert.equal(streaming.messages[0].collapsed, false);
    assert.equal(streaming.messages[0].expandable, false);
  });
});

describe("routes", () => {
  test("every route is a fixed constant path", () => {
    assert.equal(ROUTES.login, "/pages/index/index");
    assert.equal(ROUTES.pairing, "/pages/pairing/pairing");
    assert.equal(ROUTES.home, "/pages/home/home");
    assert.equal(ROUTES.conversations, "/pages/conversations/conversations");
    assert.equal(ROUTES.settings, "/pages/settings/settings");
    assert.equal(ROUTES.computers, "/pages/computers/computers");
    assert.equal(ROUTES.chat, "/pages/chat/chat");
  });

  test("the chat route encodes the id and the reader validates it", () => {
    const id = "c/1 a?b";
    const url = chatRoute(id);
    assert.equal(url, `${ROUTES.chat}?conversationId=${encodeURIComponent(id)}`);
    assert.equal(readConversationId({ conversationId: id }), id);
    assert.equal(readConversationId({ conversationId: encodeURIComponent(id) }), id);
  });

  test("the reader refuses anything that is not a bounded id", () => {
    assert.equal(readConversationId(undefined), null);
    assert.equal(readConversationId({}), null);
    assert.equal(readConversationId({ conversationId: "" }), null);
    assert.equal(readConversationId({ conversationId: 42 }), null);
    assert.equal(readConversationId({ conversationId: "x".repeat(129) }), null);
    assert.equal(readConversationId({ conversationId: "ok" }), "ok");
  });

  test("the read-only notice is not empty", () => {
    assert.ok(READ_ONLY_NOTICE.length > 0);
  });

  test("renders leading-dash conversation in activeRuns, projectGroups, and activeTasks as clickable", () => {
    const dashConvId = "-Qn4-xb6KuiQ4-_PdGucd";
    const runId = "DzIZS0HWM33JQixyBH_YH";
    const taskId = "task_standalone_dash_link";
    const projectId = "proj_freebuddy";
    const host = createHostStore();
    const payload = pickSnapshotPayload(
      snapshotPayload("host-1", 4, {
        projects: [{ projectId, name: "freebuddy", updatedAt: ISOTIME }],
        agents: [{ agentId: "cli-agy-acp", name: "Antigravity", available: true }],
        conversations: [
          {
            conversationId: dashConvId,
            projectId,
            title: "FreeBuddy Context Reference Analysis",
            archived: false,
            updatedAt: ISOTIME,
            lastMessageAt: ISOTIME
          }
        ],
        activeRuns: [{ runId, conversationId: dashConvId, agentId: "cli-agy-acp", status: "running", startedAt: ISOTIME }],
        activeTasks: [{ taskId, title: "Follow-up check", status: "running", conversationId: dashConvId, updatedAt: ISOTIME }]
      })
    );
    assert.ok(payload !== null);
    host.replaceFromSnapshot(payload, 1_000);

    const conversations = createConversationStore();
    conversations.replaceFromSnapshot(payload.conversations ?? []);

    const homeView = buildHomeView({
      connection: connectionState("online"),
      host: host.getState(),
      conversations: conversations.getState(),
      environmentName: "prod",
      credentialSource: "wechat_code",
      selectedHostId: "host-1"
    });
    assert.equal(homeView.activeRuns.length, 1);
    assert.equal(homeView.activeRuns[0]?.conversationId, dashConvId);
    assert.equal(homeView.activeRuns[0]?.route, chatRoute(dashConvId));
    assert.equal(homeView.activeTasks.length, 1);
    assert.equal(homeView.activeTasks[0]?.canOpen, true);
    assert.equal(homeView.activeTasks[0]?.conversationId, dashConvId);
    assert.equal(homeView.activeTasks[0]?.route, chatRoute(dashConvId));

    const listView = buildConversationListView(
      conversations.getState(),
      connectionState("online"),
      undefined,
      { projects: host.getState().projects, agents: host.getState().agents }
    );
    const freebuddyGroup = listView.projectGroups.find((group) => group.projectId === projectId);
    assert.ok(freebuddyGroup);
    assert.equal(freebuddyGroup.visibleItems.some((item) => item.id === dashConvId), true);
  });
});
