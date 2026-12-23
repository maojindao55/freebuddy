import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createChatController, EMPTY_CHAT_BUTLER_COMPANION, EMPTY_DIGEST_RAIL, EMPTY_DIGEST_SHEET, EMPTY_MODEL_PICKER, type ChatPageData } from "../miniprogram/pages/chat/controller";
import { diffChatPageData, isPureStreamingUpdate } from "../miniprogram/pages/chat/chatPatch";
import { createHomeController, type HomePageData } from "../miniprogram/pages/home/controller";
import { createButlerController, type ButlerPageData } from "../miniprogram/pages/butler/controller";
import { createConversationsController, type ConversationsPageData } from "../miniprogram/pages/conversations/controller";
import type {
  RemoteButlerDispatchedTask,
  RemoteButlerInboxItem,
  RemoteButlerMemoryItem,
  RemoteButlerOverview,
  RemoteButlerProactiveSettings,
  RemoteButlerWorktreeInspectResult
} from "../miniprogram/protocol/remote.generated";
import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import {
  BUTLER_CACHE_STORAGE_KEY,
  createButlerFlow,
  createWechatButlerCacheStorage
} from "../miniprogram/services/butlerFlow";
import {
  BUTLER_AGENT_ID,
  buildChatButlerCompanionView,
  buildHomeButlerCardView
} from "../miniprogram/services/butlerView";
import { createAuthSession } from "../miniprogram/services/authSession";
import { createDevConnectController } from "../miniprogram/services/devConnect";
import {
  ROUTES,
  buildConversationListView,
  butlerRoute,
  chatRoute,
  displayConversationTitle,
  readButlerDispatchId,
  readButlerTab
} from "../miniprogram/services/pageViews";
import type { StorageSyncApi } from "../miniprogram/services/resumeCursorStorage";
import { createWechatAuthTokenStore } from "../miniprogram/services/tokenStore";
import { createStore } from "../miniprogram/stores/createStore";
import {
  pickButlerDispatchedTask,
  pickButlerInboxItem,
  pickButlerOverview,
  pickButlerUpdatedEvent,
  pickButlerWorktreeInspect
} from "../miniprogram/stores/entityFields";
import { buildChatView } from "../miniprogram/services/pageViews";
import { createConnectionStore } from "../miniprogram/stores/connectionStore";
import { createMessageStore } from "../miniprogram/stores/messageStore";
import { AUTH_PATHS, authResponse, createFakeAuthApi } from "./helpers/fakeAuthApi";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import {
  ISOTIME,
  conversationSummary,
  createManualScheduler,
  eventFrame,
  messageSummary,
  rpcFailureFrame,
  rpcResponseFrame,
  snapshotPayload
} from "./helpers/fakeTransport";
import { PAGE_HOST, PAGE_HOST_2, createPageHarness, paramsOf, settle } from "./helpers/pageHarness";

function createMemoryStorage(): StorageSyncApi & { readonly data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    getStorageSync: (key) => data.get(key),
    setStorageSync: (key, value) => {
      data.set(key, value);
    },
    removeStorageSync: (key) => {
      data.delete(key);
    }
  };
}

function makeInboxItem(overrides: Partial<RemoteButlerInboxItem> = {}): RemoteButlerInboxItem {
  return {
    id: "inb_1",
    kind: "approval",
    status: "pending",
    title: "批准执行发布前巡检",
    summary: "检测到 schema 有更新，需要确认是否执行后台巡检。",
    sourceKind: "butler",
    replyConversationId: "conv_butler",
    replyMessageId: "msg_butler_1",
    proposedAction: {
      type: "run_prompt",
      label: "批准执行",
      conversationId: "conv_task_1"
    },
    createdAt: ISOTIME,
    updatedAt: ISOTIME,
    ...overrides
  };
}

function makeDispatch(overrides: Partial<RemoteButlerDispatchedTask> = {}): RemoteButlerDispatchedTask {
  return {
    dispatchId: "disp_1",
    conversationId: "conv_task_1",
    assistantMessageId: "msg_task_1",
    title: "重构健康探针超时配置",
    agentId: "codebuddy-acp",
    agentName: "CodeBuddy",
    projectId: "proj_1",
    projectName: "order-service",
    mode: "write",
    workspaceMode: "worktree",
    branch: "butler/task-disp-1",
    worktreeStatus: "active",
    reportToInbox: "always",
    replyConversationId: "conv_butler",
    status: "completed",
    startedAt: ISOTIME,
    endedAt: "2026-09-14T10:02:00.000Z",
    ...overrides
  };
}

function makeMemory(overrides: Partial<RemoteButlerMemoryItem> = {}): RemoteButlerMemoryItem {
  return {
    id: "mem_1",
    category: "workflow",
    title: "写代码默认走 Worktree",
    content: "所有后台写入先放到独立 Worktree。",
    source: "manual",
    pinned: true,
    enabled: true,
    createdAt: ISOTIME,
    updatedAt: ISOTIME,
    ...overrides
  };
}

const DEFAULT_SETTINGS: RemoteButlerProactiveSettings = {
  replyMode: "all",
  quietHoursEnabled: true,
  quietHoursStart: "23:00",
  quietHoursEnd: "08:00"
};

const BUTLER_RUNTIME = {
  key: "codex-acp",
  options: [
    { key: "codex-acp", label: "Codex" },
    { key: "opencode-acp", label: "OpenCode" }
  ]
};

function makeOverview(overrides: Partial<RemoteButlerOverview> = {}): RemoteButlerOverview {
  return {
    available: true,
    defaultConversationId: "conv_butler",
    agentId: BUTLER_AGENT_ID,
    agentName: "ButlerBuddy",
    inboxSummary: {
      pendingCount: 1,
      unreadCount: 1,
      latestPendingTitle: "批准执行发布前巡检"
    },
    inboxItems: [makeInboxItem()],
    dispatches: [makeDispatch()],
    memories: [makeMemory()],
    proactiveSettings: DEFAULT_SETTINGS,
    updatedAt: ISOTIME,
    ...overrides
  };
}

function makeWorktreeInspect(overrides: Partial<RemoteButlerWorktreeInspectResult> = {}): RemoteButlerWorktreeInspectResult {
  return {
    dispatchId: "disp_1",
    exists: true,
    worktreeStatus: "active",
    committedCount: 1,
    changedFiles: [{ status: "M", path: "src/probe.ts" }],
    diffStat: " src/probe.ts | 2 +-",
    diffPreview: "-const x = 500;\n+const x = 2000;",
    truncated: false,
    mainRepoClean: true,
    ...overrides
  };
}

describe("ButlerBuddy routes and entity whitelists", () => {
  test("route builders and query parsers bound and validate parameters", () => {
    assert.equal(butlerRoute(), ROUTES.butler);
    assert.equal(butlerRoute("chats"), `${ROUTES.butler}?tab=chats`);
    assert.equal(butlerRoute("dispatches", "disp_1"), `${ROUTES.butler}?tab=dispatches&dispatchId=disp_1`);
    assert.equal(readButlerTab({ tab: "chats" }), "chats");
    assert.equal(readButlerTab({ tab: "memory" }), "memory");
    assert.equal(readButlerTab({ tab: "unknown" }), null);
    assert.equal(readButlerDispatchId({ dispatchId: "disp%5F1" }), "disp_1");
    assert.equal(readButlerDispatchId({ dispatchId: "x".repeat(200) }), null);
    assert.equal(displayConversationTitle("ButlerBuddy 浮窗"), "ButlerBuddy 对话");
    assert.equal(displayConversationTitle("ButlerBuddy Popover"), "ButlerBuddy 对话");
    assert.equal(displayConversationTitle("排查打包失败"), "排查打包失败");
  });

  test("entity pickers strip unknown fields and control chars cleanly", () => {
    const pickedOverview = pickButlerOverview({
      ...makeOverview(),
      runtime: {
        key: "codex-acp",
        options: BUTLER_RUNTIME.options.map((option) => ({ ...option, env: "private", binary: "/local" }))
      },
      extraSecret: "leak",
      worktreeRoot: "/Users/secret/path",
      dispatches: [
        {
          ...makeDispatch(),
          cwd: "/Users/secret/cwd",
          gitRoot: "/Users/secret/git"
        }
      ]
    });
    assert.ok(pickedOverview);
    assert.deepEqual(pickedOverview.runtime, BUTLER_RUNTIME);
    for (const runtime of [undefined, { ...BUTLER_RUNTIME, key: "missing" },
      { key: "codex-acp", options: [...BUTLER_RUNTIME.options, BUTLER_RUNTIME.options[0]] },
      { key: "bad key", options: [{ key: "bad key", label: "invalid" }] }]) {
      const overview = pickButlerOverview({ ...makeOverview(), runtime });
      assert.ok(overview);
      assert.equal(overview.runtime, undefined);
    }
    assert.equal("extraSecret" in pickedOverview, false);
    assert.equal("worktreeRoot" in pickedOverview, false);
    assert.equal("cwd" in pickedOverview.dispatches[0]!, false);
    assert.equal("gitRoot" in pickedOverview.dispatches[0]!, false);

    assert.equal(pickButlerInboxItem({ id: "a", title: "" }), null);
    assert.equal(pickButlerDispatchedTask({ dispatchId: "d" }), null);
    assert.ok(pickButlerWorktreeInspect(makeWorktreeInspect()));
    assert.ok(pickButlerUpdatedEvent({
      scope: "inbox",
      inboxSummary: { pendingCount: 2, unreadCount: 1 },
      updatedAt: ISOTIME
    }));
  });
});

describe("ButlerFlow cache, real-time events, and upgrade recovery", () => {
  test("persists host-scoped cache only when allowed and clears on host revoke or signOut", () => {
    const storage = createMemoryStorage();
    let allowPersist = true;
    const cache = createWechatButlerCacheStorage(storage, () => allowPersist);

    cache.writeHost("host_a", {
      cachedAtMs: 1_000,
      available: true,
      defaultConversationId: "conv_a",
      runtime: BUTLER_RUNTIME,
      agentId: BUTLER_AGENT_ID,
      agentName: "ButlerBuddy",
      inboxSummary: { pendingCount: 1, unreadCount: 1 },
      inboxItems: [makeInboxItem()],
      dispatches: [makeDispatch()],
      memories: [makeMemory()],
      proactiveSettings: DEFAULT_SETTINGS,
      updatedAt: ISOTIME
    });
    assert.ok(storage.data.has(BUTLER_CACHE_STORAGE_KEY));
    assert.equal(cache.readHost("host_a")?.defaultConversationId, "conv_a");
    assert.deepEqual(cache.readHost("host_a")?.runtime, BUTLER_RUNTIME);
    assert.equal(cache.readHost("host_b"), null);

    allowPersist = false;
    assert.equal(cache.readHost("host_a"), null);

    allowPersist = true;
    cache.clearHost("host_a");
    assert.equal(cache.readHost("host_a"), null);
    cache.clearAll();
    assert.equal(storage.data.has(BUTLER_CACHE_STORAGE_KEY), false);
  });

  test("handles method_not_allowed on old desktop builds and rechecks automatically on version upgrade", async () => {
    const h = createPageHarness();
    await h.boot();
    const host = h.stores.host.getState().host!;
    const pushHostVersion = (appVersion: string, sec: number) =>
      h.stores.host.setHostStatus(
        {
          ...host,
          appVersion,
          serverTime: new Date(Date.parse(ISOTIME) + sec * 1000).toISOString()
        },
        sec * 1000
      );

    pushHostVersion("0.11.14", 1);
    const p1 = h.connection.butler.refreshOverview();
    const firstReq = h.requests("butler.overview")[0]!;
    h.hub.deliver(rpcFailureFrame(PAGE_HOST, firstReq.id as string, "method_not_allowed"));
    await p1;

    assert.equal(h.connection.butler.getState().unsupported, true);
    assert.equal(
      buildHomeButlerCardView(h.connection.butler.getState(), { hasHost: true, isOnline: true, canWrite: true }).visible,
      false
    );

    // Same version does not re-probe.
    pushHostVersion("0.11.14", 2);
    await h.connection.butler.refreshOverview({ force: true });
    assert.equal(h.requests("butler.overview").length, 1);

    // Upgraded host triggers automatic recheck.
    pushHostVersion("0.11.15", 3);
    assert.equal(h.requests("butler.overview").length, 2);
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, h.requests("butler.overview")[1]!.id as string, makeOverview()));
    await settle();

    assert.equal(h.connection.butler.getState().unsupported, false);
    assert.equal(h.connection.butler.getState().available, true);
    assert.equal(h.connection.butler.getState().inboxSummary.pendingCount, 1);
    h.connection.dispose();
  });

  test("consumes real-time butler.updated events and coalesces an overview refresh", async () => {
    const h = createPageHarness();
    await h.boot(1);
    const initial = h.connection.butler.refreshOverview();
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, h.requests("butler.overview")[0]!.id as string, makeOverview()));
    await initial;

    h.hub.deliver(
      eventFrame(PAGE_HOST, "butler.updated", 2, {
        scope: "inbox",
        inboxSummary: { pendingCount: 3, unreadCount: 2, latestPendingTitle: "新告警" },
        updatedAt: "2026-09-14T10:01:00.000Z"
      })
    );
    assert.equal(h.connection.butler.getState().inboxSummary.pendingCount, 3);
    assert.equal(h.connection.butler.getState().inboxSummary.latestPendingTitle, "新告警");

    // Advance debounced refresh timer (120ms).
    h.advance(150);
    await settle();
    assert.equal(h.requests("butler.overview").length, 2);
    h.hub.deliver(
      rpcResponseFrame(
        PAGE_HOST,
        h.requests("butler.overview")[1]!.id as string,
        makeOverview({
          inboxSummary: { pendingCount: 3, unreadCount: 2, latestPendingTitle: "新告警" }
        })
      )
    );
    await settle();
    h.connection.dispose();
  });

  test("marks unknown write outcomes and prevents duplicate submission on the same target", async () => {
    const resolves: Array<Record<string, unknown>> = [];
    let callCount = 0;
    let overviewOnline = false;
    const flow = createButlerFlow({
      reads: {
        getButlerOverview: async () =>
          overviewOnline
            ? { ok: true, value: makeOverview() }
            : { ok: false, error: { code: "host_offline", message: "offline", retryable: true } },
        listButlerInbox: async () => ({ ok: true, value: { items: [], summary: { pendingCount: 0, unreadCount: 0 } } }),
        listButlerDispatches: async () => ({ ok: true, value: { items: [] } }),
        inspectButlerWorktree: async () => ({ ok: true, value: makeWorktreeInspect() }),
        listButlerMemories: async () => ({ ok: true, value: { items: [] } })
      },
      writes: {
        ensureButlerSession: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
        async resolveButlerInbox(req) {
          callCount += 1;
          resolves.push(req as unknown as Record<string, unknown>);
          return {
            ok: false,
            error: { code: "rpc_timeout", message: "请求超时", retryable: true, unknownOutcome: true },
            receipt: {
              method: "butler.inbox.resolve",
              hostId: PAGE_HOST,
              idempotencyKey: "k_1",
              params: { id: req.id, action: req.action },
              expiresAt: ISOTIME
            }
          };
        },
        cancelButlerDispatch: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
        applyButlerWorktree: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
        cleanupButlerWorktree: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
        upsertButlerMemory: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
        deleteButlerMemory: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
        setButlerSettings: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null })
      },
      getHostId: () => PAGE_HOST,
      isOnline: () => true,
      scheduler: createManualScheduler(),
      cache: undefined
    });

    const outcome = await flow.resolveInbox({ id: "inb_1", action: "approve", executeAction: true });
    assert.equal(outcome.ok, false);
    assert.equal(flow.getState().actions["inbox:inb_1"]?.phase, "unknown");

    // Second tap on same locked target is blocked locally while still unknown.
    const second = await flow.resolveInbox({ id: "inb_1", action: "approve", executeAction: true });
    assert.equal(second.ok, false);
    assert.equal(callCount, 1);

    // A fresh authoritative overview clears stale unknown locks.
    overviewOnline = true;
    await flow.refreshOverview({ force: true });
    assert.equal(flow.getState().actions["inbox:inb_1"], undefined);

    flow.onHostChanged(PAGE_HOST_2);
    assert.equal(flow.getState().hostId, PAGE_HOST_2);
    flow.dispose();
  });
});

describe("Home, Butler Workbench, and Chat Companion controllers", () => {
  test("workbench switches only a listed runtime and updates the selection after acknowledgement", async (t) => {
    let writable = true;
    const h = createPageHarness({
      canWrite: () => writable,
      entropy: { randomBytes: async () => new Uint8Array(16).fill(3) }
    });
    await h.boot();
    const runtime = createRecordingPageRuntime();
    let view!: ButlerPageData;
    const controller = createButlerController({
      connection: h.connection, runtime, setData: (data) => { view = data; }
    });
    t.after(() => { controller.stop(); h.connection.dispose(); });
    controller.start();
    const respond = (method: string, result: unknown) => {
      h.hub.deliver(rpcResponseFrame(PAGE_HOST, h.requests(method).at(-1)!.id as string, result));
    };
    const save = "butler.settings.set";
    respond("butler.overview", makeOverview({ runtime: BUTLER_RUNTIME }));
    await settle();
    assert.deepEqual(view.runtimePicker.labels, ["Codex", "OpenCode"]);
    assert.equal(view.runtimePicker.index, 0);
    for (const bad of [0, -1, 2, 1.2, "", "bad", null]) await controller.selectRuntime(bad);
    writable = false;
    await controller.selectRuntime(1);
    assert.equal(h.requests(save).length, 0);
    writable = true;
    const pending = controller.selectRuntime("1");
    await settle();
    assert.equal(view.runtimePicker.canEdit, false);
    assert.equal(view.runtimePicker.saving, true);
    assert.equal(view.settings.saving, false);
    await controller.openSession();
    assert.equal(h.requests("butler.session.ensure").length, 0);
    assert.equal(view.runtimePicker.index, 0);
    await controller.selectRuntime(1);
    assert.equal(h.requests(save).length, 1);
    assert.deepEqual(paramsOf(h.requests(save)[0]), { runtimeKey: "opencode-acp" });
    respond(save, { settings: DEFAULT_SETTINGS, runtimeKey: "opencode-acp" });
    await pending;
    assert.equal(view.runtimePicker.index, 1);
    assert.equal(view.runtimePicker.canEdit, true);
    assert.equal(view.agentName, "ButlerBuddy");
    assert.equal(view.defaultConversationId, "conv_butler");
    assert.equal(h.requests("butler.session.ensure").length, 0);
    assert.equal(runtime.navigations.length, 0);

    const failed = controller.selectRuntime(0);
    await settle();
    h.hub.deliver(rpcFailureFrame(PAGE_HOST, h.requests(save).at(-1)!.id as string, "invalid_request"));
    await failed;
    assert.equal(view.runtimePicker.index, 1);
    assert.equal(view.runtimePicker.canEdit, true);

    const missingAck = controller.selectRuntime(0);
    await settle();
    respond(save, { settings: DEFAULT_SETTINGS });
    await missingAck;
    assert.equal(view.runtimePicker.index, 1);
    assert.equal(view.runtimePicker.canEdit, false);
    respond("butler.overview", makeOverview());
    await settle();
    assert.equal(view.runtimePicker.needsUpgrade, true);
    assert.equal(view.runtimePicker.index, -1);
    assert.equal(view.settings.canEdit, true);
    await controller.selectRuntime(1);
    assert.equal(h.requests(save).length, 3);

    const refreshing = h.connection.butler.refreshOverview({ force: true });
    respond("butler.overview", makeOverview({ runtime: BUTLER_RUNTIME }));
    await refreshing;
    const switching = controller.selectRuntime(1);
    await settle();
    assert.equal(h.requests(save).length, 4);
    const toastsBefore = runtime.toasts.length;
    h.connection.setHostId(PAGE_HOST_2);
    await switching;
    assert.equal(h.connection.butler.getState().runtime, undefined);
    assert.equal(view.runtimePicker.index, -1);
    assert.equal(runtime.toasts.length, toastsBefore);
  });

  test("HomeController renders Butler card, opens workbench, and ensures Butler session", async () => {
    const h = createPageHarness({
      canWrite: () => true,
      entropy: { randomBytes: async () => new Uint8Array(16).fill(7) }
    });
    await h.boot();
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const authApi = createFakeAuthApi();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("butler-home") });
    const auth = createAuthSession({
      api: authApi,
      environment,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi)
    });
    const dev = createDevConnectController({
      target: h.connection,
      envName: "local",
      envVersion: "develop",
      httpBaseUrl: environment.httpBaseUrl,
      wsBaseUrl: environment.wsBaseUrl
    });
    const runtime = createRecordingPageRuntime();
    const renders: HomePageData[] = [];
    const home = createHomeController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment,
      loadButler: true,
      setData: (d) => renders.push(d)
    });

    home.start();
    const req = h.requests("butler.overview")[0]!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, req.id as string, makeOverview()));
    await settle();

    const latest = renders.at(-1)!;
    assert.equal(latest.butler.visible, true);
    assert.equal(latest.butler.pendingCount, 1);

    home.openButler("dispatches");
    assert.equal(runtime.navigations.at(-1), `${ROUTES.butler}?tab=dispatches`);

    home.openButlerChat();
    await settle();
    const ensureReq = h.requests("butler.session.ensure")[0]!;
    assert.equal(paramsOf(ensureReq).createNew, true);
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, ensureReq.id as string, {
        conversationId: "conv_butler_new",
        title: "ButlerBuddy",
        created: true,
        agentId: BUTLER_AGENT_ID
      })
    );
    await settle();
    assert.equal(runtime.navigations.at(-1), chatRoute("conv_butler_new"));

    home.stop();
    h.connection.dispose();
  });

  test("ButlerController handles inbox, worktree diff inspect/apply, memory CRUD, and settings", async () => {
    const h = createPageHarness({
      canWrite: () => true,
      entropy: { randomBytes: async () => new Uint8Array(16).fill(3) }
    });
    await h.boot();
    const runtime = createRecordingPageRuntime();
    const renders: ButlerPageData[] = [];
    const butler = createButlerController({
      connection: h.connection,
      runtime,
      setData: (data) => renders.push(data)
    });

    butler.start();
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, h.requests("butler.overview")[0]!.id as string, makeOverview()));
    await settle();
    assert.equal(renders.at(-1)!.inboxItems.length, 1);

    // Inspect worktree and apply to main branch.
    const inspectPromise = butler.openWorktreeInspector("disp_1");
    await settle();
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, h.requests("butler.worktree.inspect")[0]!.id as string, makeWorktreeInspect())
    );
    await inspectPromise;
    assert.equal(renders.at(-1)!.worktreeInspector.open, true);
    assert.equal(renders.at(-1)!.worktreeInspector.canApply, true);

    const recheck = butler.reloadWorktreeInspector();
    await settle();
    const preview = renders.at(-1)!.worktreeInspector;
    assert.equal(preview.loading, false);
    assert.equal(preview.diffPreview, makeWorktreeInspect().diffPreview);
    assert.equal(preview.canApply, false);
    assert.equal(preview.canCleanup, false);
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, h.requests("butler.worktree.inspect").at(-1)!.id as string, makeWorktreeInspect())
    );
    await recheck;
    assert.equal(renders.at(-1)!.worktreeInspector.canApply, true);

    const applyPromise = butler.applyWorktree("disp_1");
    await settle();
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, h.requests("butler.worktree.apply")[0]!.id as string, {
        ok: true,
        dispatchId: "disp_1",
        appliedFiles: ["src/probe.ts"],
        cleanedUp: true,
        worktreeStatus: "cleaned",
        message: "已合并到主分支"
      })
    );
    await applyPromise;
    assert.equal(renders.at(-1)!.worktreeInspector.open, false);

    // Save a memory and update proactive settings.
    butler.selectTab("memory");
    butler.openNewMemory();
    butler.setMemoryDraftTitle("构建前检查");
    butler.setMemoryDraftContent("优先运行协议测试");
    const savePromise = butler.saveMemory();
    await settle();
    const upsertReq = h.requests("butler.memory.upsert")[0]!;
    assert.equal(paramsOf(upsertReq).title, "构建前检查");
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, upsertReq.id as string, {
        item: makeMemory({ id: "mem_2", title: "构建前检查", content: "优先运行协议测试" })
      })
    );
    await savePromise;
    assert.equal(renders.at(-1)!.memories.length, 2);

    butler.selectTab("chats");
    const chatListReq = h.requests("conversation.list")[0];
    if (chatListReq) {
      h.hub.deliver(
        rpcResponseFrame(PAGE_HOST, chatListReq.id as string, {
          items: [
            conversationSummary({ conversationId: "conv_butler", title: "ButlerBuddy 浮窗" }),
            conversationSummary({ conversationId: "conv_proj", projectId: "p1", title: "普通项目会话" })
          ],
          nextCursor: null,
          conversationAgents: {
            conv_butler: { agentId: BUTLER_AGENT_ID, name: "ButlerBuddy", iconKey: "bilibili" }
          }
        })
      );
      await settle();
    }
    assert.equal(renders.at(-1)!.chatItems.length, 1);
    assert.equal(renders.at(-1)!.chatItems[0]?.title, "ButlerBuddy 对话");

    const newSessionPromise = butler.openSession();
    await settle();
    const ensureFromWb = h.requests("butler.session.ensure")[0]!;
    assert.equal(paramsOf(ensureFromWb).createNew, true);
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, ensureFromWb.id as string, {
        conversationId: "conv_butler_2",
        title: "ButlerBuddy",
        created: true,
        agentId: BUTLER_AGENT_ID
      })
    );
    await newSessionPromise;
    assert.equal(runtime.navigations.at(-1), chatRoute("conv_butler_2"));

    butler.stop();
    h.connection.dispose();
  });

  test("ConversationsController separates ButlerBuddy group and supports unified Butler chat creation", async () => {
    const h = createPageHarness({
      canWrite: () => true,
      entropy: { randomBytes: async () => new Uint8Array(16).fill(9) }
    });
    h.responders["conversation.list"] = () => ({
      items: [
        conversationSummary({ conversationId: "conv_butler_legacy", title: "ButlerBuddy 浮窗" }),
        conversationSummary({ conversationId: "conv_other_recent", title: "通用问答" })
      ],
      nextCursor: null,
      conversationAgents: {
        conv_butler_legacy: { agentId: BUTLER_AGENT_ID, name: "ButlerBuddy", iconKey: "bilibili" }
      }
    });
    await h.boot();

    const runtime = createRecordingPageRuntime();
    const renders: ConversationsPageData[] = [];
    const controller = createConversationsController({
      connection: h.connection,
      runtime,
      setData: (d) => renders.push(d)
    });

    controller.start();
    await settle();
    const ovReq = h.requests("butler.overview")[0]!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, ovReq.id as string, makeOverview()));
    const convReq = h.requests("conversation.list")[0]!;
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, convReq.id as string, h.responders["conversation.list"]!({}))
    );
    await settle();

    const latest = renders.at(-1)!;
    assert.equal(latest.showButlerGroup, true);
    assert.deepEqual(
      latest.butlerItems.map((i) => ({ id: i.id, title: i.title })),
      [{ id: "conv_butler_legacy", title: "ButlerBuddy 对话" }]
    );
    assert.deepEqual(
      latest.recentItems.map((i) => i.id),
      ["conv_other_recent"]
    );

    // Unified 新建 form supports switching between Project and ButlerBuddy modes.
    controller.openCreate();
    controller.selectCreateMode("butler");
    assert.equal(renders.at(-1)!.createForm?.mode, "butler");
    assert.equal(renders.at(-1)!.canSubmitCreate, true);
    controller.submitCreate();
    await settle();
    const ensureReq = h.requests("butler.session.ensure")[0]!;
    assert.equal(paramsOf(ensureReq).createNew, true);
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, ensureReq.id as string, {
        conversationId: "conv_butler_created",
        title: "ButlerBuddy",
        created: true,
        agentId: BUTLER_AGENT_ID
      })
    );
    await settle();
    assert.equal(runtime.navigations.at(-1), chatRoute("conv_butler_created"));
    assert.equal(renders.at(-1)!.createForm, null);

    controller.stop();
    h.connection.dispose();
  });

  test("ChatController & chatPatch surface inline proactive inbox footers and Butler companion", async () => {
    const h = createPageHarness({
      canWrite: () => true,
      entropy: { randomBytes: async () => new Uint8Array(16).fill(5) }
    });
    h.responders["sync.snapshot"] = () =>
      snapshotPayload(PAGE_HOST, h.baseSeq, {
        conversations: [conversationSummary({ conversationId: "conv_butler", title: "ButlerBuddy" })]
      });
    h.responders["message.list"] = () => ({
      items: [
        messageSummary({
          messageId: "msg_butler_1",
          conversationId: "conv_butler",
          role: "assistant",
          content: "我建议运行一次发布的只读巡检。"
        })
      ],
      nextCursor: null,
      conversationAgent: { agentId: BUTLER_AGENT_ID, name: "ButlerBuddy", iconKey: "bilibili" },
      messageAgents: {
        msg_butler_1: { agentId: BUTLER_AGENT_ID, name: "ButlerBuddy", iconKey: "bilibili" }
      }
    });
    await h.boot();

    const runtime = createRecordingPageRuntime();
    const renders: ChatPageData[] = [];
    const chat = createChatController({
      connection: h.connection,
      runtime,
      conversationId: "conv_butler",
      setData: (d) => renders.push(d)
    });

    chat.start();
    await settle();
    const ovReq = h.requests("butler.overview")[0]!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, ovReq.id as string, makeOverview()));
    await settle();

    const view = renders.at(-1)!;
    assert.equal(view.butlerCompanion.visible, true);
    assert.equal(view.butlerCompanion.isButlerConversation, true);
    assert.equal(view.butlerCompanion.workbenchActionLabel, "查看收件箱");
    assert.equal(view.butlerCompanion.proactiveByMessageId["msg_butler_1"]?.inboxId, "inb_1");

    chat.onOpenButlerWorkbench();
    assert.equal(runtime.navigations.at(-1), `${ROUTES.butler}?tab=inbox`);

    chat.onInspectButlerWorktree("disp_1");
    assert.equal(runtime.navigations.at(-1), `${ROUTES.butler}?tab=dispatches&dispatchId=disp_1`);

    chat.onApproveButlerInbox("inb_1");
    await settle();
    const resolveReq = h.requests("butler.inbox.resolve")[0]!;
    assert.equal(paramsOf(resolveReq).action, "approve");
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, resolveReq.id as string, {
        item: makeInboxItem({ status: "approved", resolvedAt: ISOTIME, readAt: ISOTIME })
      })
    );
    await settle();

    // Verify diffChatPageData & isPureStreamingUpdate detect butlerCompanion transitions.
    const updatedView = renders.at(-1)!;
    const patch = diffChatPageData(view, updatedView);
    assert.ok(patch && "butlerCompanion" in patch);
    assert.equal(isPureStreamingUpdate(view, updatedView), false);

    // Unused imports check & pure helper check.
    const baseButler = createStore(h.connection.butler.getState()).getState();
    const idleButlerView = buildChatButlerCompanionView({
      butler: {
        ...baseButler,
        inboxSummary: { pendingCount: 0, unreadCount: 0 },
        inboxItems: [],
        dispatches: []
      },
      conversationId: "conv_butler_new",
      isButlerConversation: true,
      hasHost: true,
      isOnline: true,
      canWrite: true
    });
    assert.equal(idleButlerView.visible, false);
    assert.equal(idleButlerView.isButlerConversation, true);
    assert.equal(idleButlerView.summaryText, "");

    const unrelatedChatView = buildChatButlerCompanionView({
      butler: {
        ...baseButler,
        inboxSummary: { pendingCount: 1, unreadCount: 1 }
      },
      conversationId: "conv_other",
      isButlerConversation: false,
      hasHost: true,
      isOnline: true,
      canWrite: false
    });
    assert.equal(unrelatedChatView.visible, false);
    assert.equal(unrelatedChatView.hasProactiveFooters, false);

    const approvedFooterOnlyView = buildChatButlerCompanionView({
      butler: {
        ...baseButler,
        inboxSummary: { pendingCount: 0, unreadCount: 0 },
        inboxItems: [makeInboxItem({ status: "approved", resolvedAt: ISOTIME, readAt: ISOTIME })],
        dispatches: []
      },
      conversationId: "conv_butler",
      isButlerConversation: true,
      hasHost: true,
      isOnline: true,
      canWrite: true
    });
    assert.equal(approvedFooterOnlyView.visible, false);
    assert.equal(approvedFooterOnlyView.hasProactiveFooters, true);
    assert.equal(approvedFooterOnlyView.proactiveByMessageId["msg_butler_1"]?.status, "approved");

    const linkedTaskView = buildChatButlerCompanionView({
      butler: baseButler,
      conversationId: "conv_task_1",
      isButlerConversation: false,
      hasHost: true,
      isOnline: true,
      canWrite: true
    });
    assert.equal(linkedTaskView.visible, true);
    assert.equal(linkedTaskView.workbenchActionLabel, "全部任务");
    assert.equal(linkedTaskView.linkedDispatches.length, 1);

    assert.ok(EMPTY_CHAT_BUTLER_COMPANION && EMPTY_DIGEST_RAIL && EMPTY_DIGEST_SHEET && EMPTY_MODEL_PICKER);
    assert.ok(buildChatView("c1", "t", createMessageStore().thread("c1"), createConnectionStore().getState()));
    assert.ok(buildConversationListView(h.connection.stores.conversations.getState(), h.connection.stores.connection.getState()));

    chat.stop();
    h.connection.dispose();
  });

  test("Mini Program suppresses unread markers for Butler silent background runs while keeping Butler & user follow-up turns unread", async () => {
    const h = createPageHarness({ canWrite: () => true });
    h.responders["sync.snapshot"] = () =>
      snapshotPayload(PAGE_HOST, h.baseSeq, {
        conversations: [
          conversationSummary({ conversationId: "conv_butler", title: "ButlerBuddy" }),
          conversationSummary({ conversationId: "conv_worker", title: "后台巡检" }),
          conversationSummary({ conversationId: "conv_opt_out", title: "不打扰任务" })
        ]
      });
    await h.boot();

    const overviewPromise = h.connection.butler.refreshOverview({ force: true });
    await settle();
    const ovReq = h.requests("butler.overview")[0]!;
    h.hub.deliver(
      rpcResponseFrame(
        PAGE_HOST,
        ovReq.id as string,
        makeOverview({
          dispatches: [
            makeDispatch({
              dispatchId: "disp_legacy_1",
              conversationId: "conv_worker",
              reportToInbox: "always",
              status: "running"
            }),
            makeDispatch({
              dispatchId: "disp_opt_out",
              conversationId: "conv_opt_out",
              reportToInbox: "never",
              status: "running"
            })
          ]
        })
      )
    );
    await overviewPromise;

    let seq = h.baseSeq;
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.started", ++seq, {
        runId: "butler-bg-1",
        conversationId: "conv_worker",
        agentId: "cli-codex-acp"
      })
    );
    h.hub.deliver(
      eventFrame(PAGE_HOST, "message.created", ++seq, {
        ...messageSummary({
          messageId: "m_bg_1",
          conversationId: "conv_worker",
          role: "assistant",
          content: "done"
        }),
        runId: "butler-bg-1"
      })
    );
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.finished", ++seq, {
        runId: "butler-bg-1",
        conversationId: "conv_worker"
      })
    );
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.started", ++seq, {
        runId: "butler-bg-2",
        conversationId: "conv_worker"
      })
    );
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.failed", ++seq, {
        runId: "butler-bg-2",
        conversationId: "conv_worker",
        error: { code: "internal_error", message: "boom", retryable: true }
      })
    );
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.finished", ++seq, {
        runId: "disp_legacy_1",
        conversationId: "conv_worker"
      })
    );

    assert.equal(h.stores.conversations.getState().unreadConversations?.["conv_worker"], undefined);
    assert.equal(h.stores.runs.latestRunForConversation("conv_worker")?.status, "finished");
    assert.equal(h.stores.host.getState().activeRuns.length, 0);

    // User-initiated follow-up turn on the same worker conversation still marks unread normally.
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.started", ++seq, {
        runId: "run_user_followup",
        conversationId: "conv_worker"
      })
    );
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.finished", ++seq, {
        runId: "run_user_followup",
        conversationId: "conv_worker"
      })
    );
    assert.equal(h.stores.conversations.getState().unreadConversations?.["conv_worker"]?.kind, "success");

    // Non-inbox dispatch (reportToInbox === "never") and Butler proactive replies still notify normally.
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.finished", ++seq, {
        runId: "disp_opt_out",
        conversationId: "conv_opt_out"
      })
    );
    assert.equal(h.stores.conversations.getState().unreadConversations?.["conv_opt_out"]?.kind, "success");

    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.finished", ++seq, {
        runId: "run_butler_1",
        conversationId: "conv_butler"
      })
    );
    assert.equal(h.stores.conversations.getState().unreadConversations?.["conv_butler"]?.kind, "success");

    h.connection.dispose();
  });
});
