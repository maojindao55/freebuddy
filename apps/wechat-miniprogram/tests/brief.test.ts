import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createChatController, type ChatPageData } from "../miniprogram/pages/chat/controller";
import { createHomeController, type HomePageData } from "../miniprogram/pages/home/controller";
import { createBriefController, type BriefPageData } from "../miniprogram/pages/brief/controller";
import { MAX_MESSAGES_PER_THREAD } from "../miniprogram/stores/messageStore";
import type {
  DailyBriefDetail,
  DailyBriefListItem
} from "../miniprogram/protocol/remote.generated";
import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import {
  BRIEF_CACHE_STORAGE_KEY,
  MAX_CACHED_BRIEF_DETAILS,
  MAX_CACHED_BRIEF_LIST,
  createBriefFlow,
  createWechatBriefCacheStorage,
  type BriefState
} from "../miniprogram/services/briefFlow";
import {
  buildBriefPageView,
  buildHomeBriefCardView,
  formatBriefDateLabel,
  formatRemoteBriefMarkdown,
  formatRemoteBriefPlainText,
  localDateKeyFromMs,
  shiftBriefDate,
  sortBriefFollowUpItems
} from "../miniprogram/services/briefView";
import { createOperatorTokenSession } from "../miniprogram/services/adminSession";
import { createAuthSession } from "../miniprogram/services/authSession";
import { createDevConnectController } from "../miniprogram/services/devConnect";
import {
  ROUTES,
  briefRoute,
  chatRoute,
  readBriefDate,
  readMessageId
} from "../miniprogram/services/pageViews";
import type { RpcResult } from "../miniprogram/services/rpcClient";
import type { StorageSyncApi } from "../miniprogram/services/resumeCursorStorage";
import { createWechatAuthTokenStore } from "../miniprogram/services/tokenStore";
import type { BriefGenerateAck, WriteActionOutcome } from "../miniprogram/services/writeRpc";
import { AUTH_PATHS, authResponse, createFakeAuthApi } from "./helpers/fakeAuthApi";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import {
  ISOTIME,
  conversationSummary,
  createManualScheduler,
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

function makeListItem(localDate: string, overrides: Partial<DailyBriefListItem> = {}): DailyBriefListItem {
  return {
    localDate,
    status: "ready",
    source: "llm",
    headline: `简报摘要 ${localDate}`,
    followUpCount: 2,
    blockedCount: 1,
    conversationCount: 3,
    updatedAt: ISOTIME,
    ...overrides
  };
}

function makeDetail(localDate: string, overrides: Partial<DailyBriefDetail> = {}): DailyBriefDetail {
  return {
    localDate,
    status: "ready",
    source: "llm",
    headline: `简报摘要 ${localDate}`,
    summary: "梳理当日推进进展与待排查阻塞项。",
    items: [
      {
        itemId: `done-${localDate}`,
        kind: "done",
        title: "完成接口文档校对",
        detail: "确认字段定义一致。",
        files: ["brief.schema.json"]
      },
      {
        itemId: `prog-${localDate}`,
        kind: "progress",
        title: "联调首页展示卡片",
        detail: "还差暗黑模式核对。",
        next: "截图确认 dark theme",
        conversationId: "conv-prog",
        conversationTitle: "卡片样式联调",
        agentName: "CodeBuddy",
        startMessageId: "msg-prog-1",
        files: ["home.wxml", "home.wxss", "briefView.ts", "brief.wxss"]
      },
      {
        itemId: `blk-${localDate}`,
        kind: "blocked",
        title: "等待 CI 权限放行",
        detail: "预检脚本提示令牌权限不足。",
        next: "联系管理员更新配置",
        conversationId: "conv-blk",
        conversationTitle: "排查 CI 权限",
        agentName: "Qoder",
        startMessageId: "msg-blk-9",
        files: ["preflight.ts"]
      }
    ],
    metrics: {
      requestCount: 15,
      conversationCount: 3,
      fileCount: 6,
      inputTokens: 84_500,
      outputTokens: 16_200,
      agents: [
        { name: "CodeBuddy", requestCount: 10 },
        { name: "Qoder", requestCount: 5 }
      ]
    },
    updatedAt: ISOTIME,
    ...overrides
  };
}

describe("brief routes & query parsers", () => {
  test("builds and parses bounded briefDate and chat messageId routes", () => {
    assert.equal(briefRoute(), ROUTES.brief);
    assert.equal(briefRoute("bad-date"), ROUTES.brief);
    assert.equal(briefRoute("2026-12-10"), "/pages/brief/brief?date=2026-12-10");
    assert.equal(readBriefDate({ date: "2026-12-10" }), "2026-12-10");
    assert.equal(readBriefDate({ date: "2026-99-99" }), null);

    assert.equal(chatRoute("conv_1"), "/pages/chat/chat?conversationId=conv_1");
    assert.equal(
      chatRoute("conv_1", "msg_anchor:42"),
      "/pages/chat/chat?conversationId=conv_1&messageId=msg_anchor%3A42"
    );
    assert.equal(readMessageId({ messageId: "msg_anchor%3A42" }), "msg_anchor:42");
    assert.equal(readMessageId({ messageId: "x".repeat(200) }), null);
  });
});

describe("briefView & Markdown serializer", () => {
  test("historical dates distinguish years without duplicating the current year", () => {
    assert.equal(formatBriefDateLabel("2025-12-11", "2026-12-12"), "2025年12月11日 周四");
    assert.equal(formatBriefDateLabel("2026-12-10", "2026-12-12"), "12月10日 周四");
    assert.equal(formatBriefDateLabel("2025-12-31", "2026-01-01"), "昨天");
  });

  test("keeps follow-up details on the brief page and summarises them on Home", () => {
    const today = "2026-12-11";
    const yesterday = shiftBriefDate(today, -1);
    const detail = makeDetail(yesterday);
    const sorted = sortBriefFollowUpItems(detail.items);
    assert.deepEqual(sorted.map((i) => i.kind), ["blocked", "progress"]);

    const state: BriefState = {
      hostId: PAGE_HOST,
      list: [makeListItem(yesterday)],
      details: { [yesterday]: detail },
      loadingList: false,
      loadingDate: null,
      generatingDate: null,
      unsupported: false,
      listFailed: false,
      detailError: null,
      cachedAtMs: Date.parse(ISOTIME)
    };

    const onlineCard = buildHomeBriefCardView(state, {
      hasHost: true,
      isOnline: true,
      canWrite: true,
      todayDate: today
    });
    assert.equal(onlineCard.visible, true);
    assert.equal(onlineCard.title, "昨日简报");
    assert.equal(onlineCard.headline, detail.headline);
    assert.equal(onlineCard.summaryStats, "2 项待跟进");
    assert.equal(onlineCard.blockedCount, 1);
    assert.equal(onlineCard.cachedHint, "");
    assert.ok(!("previewItems" in onlineCard));

    const offlineCard = buildHomeBriefCardView(state, {
      hasHost: true,
      isOnline: false,
      canWrite: false,
      todayDate: today
    });
    assert.equal(offlineCard.visible, true);
    assert.match(offlineCard.cachedHint, /^离线缓存 · /);

    const regenPage = buildBriefPageView(
      { ...state, generatingDate: yesterday },
      { activeDate: yesterday, todayDate: today, isOnline: true, canWrite: true, hasHost: true }
    );
    assert.equal(regenPage.viewMode, "ready");
    assert.equal(regenPage.isRegenerating, true);
    assert.equal(regenPage.canCopy, true);
    assert.equal(regenPage.metricsLine, "3 个会话 · 15 次请求 · 6 个文件改动");
    assert.equal(regenPage.hasFootprint, true);
    assert.equal(regenPage.followUpItems[0]?.kind, "blocked");

    const markdown = formatRemoteBriefMarkdown(detail, today);
    assert.match(markdown, /^# 昨天 \(2026-12-10\)/);
    assert.match(markdown, /### 待跟进/);
    assert.ok(markdown.indexOf("[受阻]") < markdown.indexOf("[进行中]"));
    assert.match(markdown, /### 已完成/);

    const plain = formatRemoteBriefPlainText(detail, today);
    assert.match(plain, /^【每日工作简报】昨天（2026-12-10）/);
    assert.equal(/(^|\n)[#>]|(\*\*)/.test(plain), false);
    assert.ok(plain.indexOf("1. [受阻]") < plain.indexOf("2. [进行中]"));
    assert.match(plain, /→ 下一步：联系管理员更新配置/);
    assert.match(plain, /• 完成接口文档校对 — 确认字段定义一致。/);
    assert.match(plain, /— 3 个会话 · 15 次请求 · 6 个文件改动/);
    const short = formatRemoteBriefPlainText(detail, today, "short");
    assert.match(short, /→ 下一步：联系管理员更新配置/);
    assert.match(short, /• 完成接口文档校对$/);
    assert.doesNotMatch(short, /Token|次请求|确认字段定义一致|CodeBuddy|preflight.ts/);
  });

  test("Home uses the latest list counts even when cached detail is stale and dates span years", () => {
    const date = "2025-12-30";
    const context = { hasHost: true, isOnline: true, canWrite: true, todayDate: "2026-01-01" };
    const state: BriefState = {
      hostId: PAGE_HOST, list: [makeListItem(date, { followUpCount: 1, blockedCount: 0 })],
      details: { [date]: makeDetail(date) }, loadingList: false, loadingDate: null,
      generatingDate: null, unsupported: false, listFailed: false, detailError: null, cachedAtMs: null
    };
    const card = buildHomeBriefCardView(state, context);
    assert.equal(card.title, "2025年12月30日简报");
    assert.equal(card.summaryStats, "1 项待跟进");
    assert.equal(card.blockedCount, 0);
    const finished = makeListItem("2025-12-31", { followUpCount: 0, blockedCount: 0 });
    const done = buildHomeBriefCardView({ ...state, list: [finished] }, context);
    assert.equal(done.title, "昨日简报");
    assert.equal(done.summaryStats, "已全部收尾");
    const empty = buildHomeBriefCardView({ ...state, list: [] }, context);
    assert.equal(empty.title, "每日简报");
    assert.match(empty.headline, /生成今日简报/);
    assert.equal(buildHomeBriefCardView({ ...state, list: [], loadingList: true }, context).loading, true);
    const refreshing = { ...state, list: [], loadingList: true, cachedAtMs: Date.parse(ISOTIME) };
    assert.deepEqual(buildHomeBriefCardView(refreshing, context), empty);
  });

  test("refresh keeps an idle or ready brief mounted but blocks generation until the read completes", () => {
    const date = "2026-12-10";
    const context = { activeDate: date, todayDate: date, hasHost: true, isOnline: true, canWrite: true };
    for (const status of ["idle", "ready"] as const) {
      const state: BriefState = {
        hostId: PAGE_HOST, list: [], details: { [date]: makeDetail(date, { status }) },
        loadingList: true, loadingDate: date, generatingDate: null, unsupported: false,
        listFailed: false, detailError: null, cachedAtMs: Date.parse(ISOTIME)
      };
      const refreshing = buildBriefPageView(state, context);
      assert.equal(refreshing.viewMode, status);
      assert.equal(refreshing.showGenerate, true);
      assert.equal(refreshing.canGenerate, false);
      assert.equal(buildBriefPageView(state, { ...context, canWrite: false }).showGenerate, false);
      assert.equal(buildBriefPageView({ ...state, loadingDate: null }, context).canGenerate, true);
    }
  });

  test("hides Home card when unsupported or offline without cache", () => {
    const emptyOffline = buildHomeBriefCardView(
      {
        hostId: PAGE_HOST,
        list: [],
        details: {},
        loadingList: false,
        loadingDate: null,
        generatingDate: null,
        unsupported: false,
        listFailed: false,
        detailError: null,
        cachedAtMs: null
      },
      { hasHost: true, isOnline: false, canWrite: false, todayDate: "2026-12-11" }
    );
    assert.equal(emptyOffline.visible, false);

    const unsupported = buildHomeBriefCardView(
      {
        hostId: PAGE_HOST,
        list: [makeListItem("2026-12-11")],
        details: {},
        loadingList: false,
        loadingDate: null,
        generatingDate: null,
        unsupported: true,
        listFailed: false,
        detailError: null,
        cachedAtMs: Date.now()
      },
      { hasHost: true, isOnline: true, canWrite: true, todayDate: "2026-12-11" }
    );
    assert.equal(unsupported.visible, false);
  });

  test("distinguishes read-only, offline summaries, cached content and failed generation", () => {
    const date = "2026-12-10";
    const context = { activeDate: date, todayDate: date, hasHost: true, isOnline: true, canWrite: false };
    const base: BriefState = {
      hostId: PAGE_HOST, list: [], details: {}, loadingList: false, loadingDate: null,
      generatingDate: null, unsupported: false, listFailed: false, detailError: null, cachedAtMs: Date.parse(ISOTIME)
    };
    const readOnly = buildBriefPageView(base, context);
    assert.equal(readOnly.viewMode, "idle");
    assert.equal(readOnly.canGenerate, false);
    assert.match(buildHomeBriefCardView(base, context).headline, /只读/);
    const offline = { ...context, isOnline: false };
    const summaryOnly = buildBriefPageView({ ...base, list: [makeListItem(date)] }, offline);
    assert.equal(summaryOnly.viewMode, "offline");
    assert.equal(summaryOnly.offlineCached, false);
    assert.equal(summaryOnly.canGenerate, false);
    const detailOnly = { ...base, details: { [date]: makeDetail(date) } };
    const offlineHome = buildHomeBriefCardView(detailOnly, offline);
    assert.equal(offlineHome.localDate, date);
    assert.equal(offlineHome.summaryStats, "2 项待跟进");
    assert.match(offlineHome.cachedHint, /离线缓存/);
    const cached = buildBriefPageView(detailOnly, offline);
    assert.equal(cached.viewMode, "ready");
    assert.equal(cached.canCopy, true);
    assert.match(cached.offlineHint, /离线缓存/);
    const failed = buildBriefPageView(
      { ...base, details: { [date]: makeDetail(date, { status: "error" }) } },
      { ...context, canWrite: true }
    );
    assert.equal(failed.canReload, false);
    assert.equal(failed.canGenerate, true);
    assert.equal(failed.generateLabel, "重新生成");
  });
});

describe("briefFlow", () => {
  test("respects WeChat-only cache policy, bounds, host isolation, and clear actions", async () => {
    const storage = createMemoryStorage();
    let persist = false;
    const cache = createWechatBriefCacheStorage(storage, () => persist);

    let hostId: string | null = PAGE_HOST;
    let online = true;
    let now = 1_000_000;
    const scheduler = createManualScheduler();

    const manyList = Array.from({ length: 35 }, (_, i) =>
      makeListItem(`2026-11-${String(30 - (i % 30)).padStart(2, "0")}`)
    );
    let activeDetail = makeDetail("2026-12-10");

    const flowNoPersist = createBriefFlow({
      reads: {
        listDailyBriefs: async (): Promise<RpcResult<{ items: DailyBriefListItem[] }>> => ({
          ok: true,
          value: { items: manyList }
        }),
        getDailyBrief: async (): Promise<RpcResult<{ brief: DailyBriefDetail | null }>> => ({
          ok: true,
          value: { brief: activeDetail }
        })
      },
      writes: {
        generateDailyBrief: async (): Promise<WriteActionOutcome<BriefGenerateAck>> => ({
          ok: false,
          error: { code: "method_not_allowed", message: "off", retryable: false },
          receipt: null
        })
      },
      getHostId: () => hostId,
      isOnline: () => online,
      scheduler,
      nowMs: () => now,
      cache
    });

    // When shouldPersist is false (DEV/Demo), nothing is stored in wx.storage.
    await flowNoPersist.refreshList();
    assert.equal(storage.data.size, 0);

    // Enable WeChat persistence and populate details across > 7 dates to assert pruning bounds.
    persist = true;
    for (let day = 1; day <= 9; day += 1) {
      activeDetail = makeDetail(`2026-12-0${day}`);
      await flowNoPersist.refreshDetail(`2026-12-0${day}`, { force: true });
    }
    const persisted = storage.data.get(BRIEF_CACHE_STORAGE_KEY) as Record<
      string,
      { list: DailyBriefListItem[]; details: Record<string, DailyBriefDetail> }
    >;
    assert.ok(persisted[PAGE_HOST]);
    assert.equal(persisted[PAGE_HOST]!.list.length, MAX_CACHED_BRIEF_LIST);
    assert.equal(Object.keys(persisted[PAGE_HOST]!.details).length, MAX_CACHED_BRIEF_DETAILS);

    // Re-open a date older than every cached record. It must remain readable after eviction.
    activeDetail = makeDetail("2026-11-01");
    await flowNoPersist.refreshDetail(activeDetail.localDate);
    const current = flowNoPersist.getState();
    assert.equal(Object.keys(current.details).length, MAX_CACHED_BRIEF_DETAILS);
    assert.equal(current.details[activeDetail.localDate]?.headline, activeDetail.headline);
    assert.equal(buildBriefPageView(current, {
      activeDate: activeDetail.localDate, todayDate: "2026-12-11", hasHost: true, isOnline: true, canWrite: true
    }).viewMode, "ready");

    // Pure getState() does not throw or re-enter when hostId changes externally.
    hostId = PAGE_HOST_2;
    assert.equal(flowNoPersist.getState().hostId, PAGE_HOST_2);
    assert.deepEqual(flowNoPersist.getState().list, []);

    // Switch back to PAGE_HOST via onHostChanged and read persisted cache while offline.
    hostId = PAGE_HOST;
    online = false;
    flowNoPersist.onHostChanged(PAGE_HOST);
    assert.equal(flowNoPersist.getState().details[activeDetail.localDate]?.status, "ready");
    assert.equal(
      Object.keys(flowNoPersist.getState().details).length,
      MAX_CACHED_BRIEF_DETAILS
    );

    // Host revocation cleanup clears that host's cache; signOut clearAll wipes everything.
    flowNoPersist.clearHostCache(PAGE_HOST);
    assert.equal(storage.data.has(BRIEF_CACHE_STORAGE_KEY), false);

    await flowNoPersist.refreshList();
    flowNoPersist.clearAll();
    assert.equal(storage.data.has(BRIEF_CACHE_STORAGE_KEY), false);
    flowNoPersist.dispose();
  });

  test("polls bounded backoff while generate ack is running until ready", async () => {
    const scheduler = createManualScheduler();
    let detailStatus: DailyBriefDetail["status"] = "running";
    let detailGets = 0;
    let listGets = 0;

    const flow = createBriefFlow({
      reads: {
        listDailyBriefs: async () => {
          listGets += 1;
          return {
            ok: true,
            value: { items: [makeListItem("2026-12-11", { status: detailStatus })] }
          };
        },
        getDailyBrief: async (localDate) => {
          detailGets += 1;
          return {
            ok: true,
            value: { brief: makeDetail(localDate ?? "2026-12-11", { status: detailStatus }) }
          };
        }
      },
      writes: {
        generateDailyBrief: async ({ localDate }) => ({
          ok: true,
          receipt: { hostId: PAGE_HOST, idempotencyKey: "k1", expiresAt: ISOTIME },
          ack: { localDate, status: "running" }
        })
      },
      getHostId: () => PAGE_HOST,
      isOnline: () => true,
      scheduler,
      pollDelaysMs: [100, 200]
    });

    const outcome = await flow.generate("2026-12-11", true);
    assert.deepEqual(outcome, { ok: true, status: "running" });
    assert.equal(flow.getState().generatingDate, "2026-12-11");

    // First poll observes "running", schedules second poll.
    scheduler.advance(100);
    await settle();
    assert.equal(detailGets, 1);
    assert.equal(flow.getState().generatingDate, "2026-12-11");

    // Second poll observes "ready", settles generatingDate & refreshes list.
    detailStatus = "ready";
    scheduler.advance(200);
    await settle();
    assert.equal(detailGets, 2);
    assert.equal(listGets, 1);
    assert.equal(flow.getState().generatingDate, null);
    assert.equal(flow.getState().details["2026-12-11"]?.status, "ready");
    flow.dispose();
  });

  test("marks host unsupported silently on method_not_allowed", async () => {
    let calls = 0;
    const flow = createBriefFlow({
      reads: {
        listDailyBriefs: async () => {
          calls += 1;
          return {
            ok: false,
            error: { code: "method_not_allowed", message: "legacy", retryable: false }
          };
        },
        getDailyBrief: async () => ({
          ok: false,
          error: { code: "method_not_allowed", message: "legacy", retryable: false }
        })
      },
      writes: {
        generateDailyBrief: async () => ({
          ok: false,
          error: { code: "method_not_allowed", message: "legacy", retryable: false },
          receipt: null
        })
      },
      getHostId: () => PAGE_HOST,
      isOnline: () => true
    });

    await flow.refreshList();
    assert.equal(flow.getState().unsupported, true);
    await flow.refreshList({ force: true });
    assert.equal(calls, 1);
    flow.dispose();
  });

  test("rechecks the same host after upgrade and ignores an old pending rejection", async () => {
    const h = createPageHarness();
    await h.boot();
    const host = h.stores.host.getState().host!;
    const status = (appVersion: string, seconds: number) =>
      h.stores.host.setHostStatus({
        ...host, appVersion, serverTime: new Date(Date.parse(ISOTIME) + seconds * 1000).toISOString()
      }, seconds * 1000);
    const flow = h.connection.brief;
    const date = "2026-12-10";
    status("0.11.9", 1);
    const list = flow.refreshList();
    const detail = flow.refreshDetail(date);
    const oldGet = h.requests("brief.get")[0]!;
    h.hub.deliver(rpcFailureFrame(PAGE_HOST, h.requests("brief.list")[0]!.id as string, "method_not_allowed"));
    await list;
    assert.equal(flow.getState().unsupported, true);
    status("0.11.9", 2);
    await flow.refreshList({ force: true });
    assert.equal(h.requests("brief.list").length, 1);

    status("0.11.10", 3);
    status("0.11.10", 4);
    assert.equal(h.requests("brief.list").length, 2);
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, h.requests("brief.list")[1]!.id as string, {
      items: [makeListItem("2026-12-11"), makeListItem(date)]
    }));
    await settle();
    const newGet = h.requests("brief.get")[1]!;
    assert.equal(paramsOf(newGet).localDate, date);
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, newGet.id as string, { brief: makeDetail(date) }));
    await settle();
    h.hub.deliver(rpcFailureFrame(PAGE_HOST, oldGet.id as string, "method_not_allowed"));
    await detail;
    assert.equal(flow.getState().unsupported, false);
    assert.equal(flow.getState().details[date]?.status, "ready");
    h.connection.dispose();
  });
});

describe("HomeController, BriefController, and ChatController brief flows", () => {
  test("switching back to a pending date keeps its read-only retry when another response arrives", async () => {
    const h = createPageHarness({ canWrite: () => false });
    await h.boot(7);
    const today = localDateKeyFromMs();
    const yesterday = shiftBriefDate(today, -1);
    const renders: BriefPageData[] = [];
    const controller = createBriefController({
      connection: h.connection,
      runtime: createRecordingPageRuntime(),
      initialDate: today,
      setData: (data) => renders.push(data)
    });
    controller.start();
    const listReq = h.requests("brief.list").at(-1)!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, listReq.id as string, {
      items: [makeListItem(today), makeListItem(yesterday)]
    }));
    await settle();
    controller.selectDate(yesterday);
    controller.selectDate(today);
    const reads = h.requests("brief.get");
    assert.equal(reads.length, 2);
    assert.equal(renders.at(-1)?.viewMode, "loading");
    h.hub.deliver(rpcFailureFrame(PAGE_HOST, reads[0]!.id as string, "internal_error"));
    await settle();
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, reads[1]!.id as string, { brief: makeDetail(yesterday) }));
    await settle();
    assert.equal(renders.at(-1)?.canReload, true);
    assert.equal(renders.at(-1)?.canGenerate, false);
    const retry = controller.reloadDetail();
    const retryReq = h.requests("brief.get").at(-1)!;
    assert.equal(paramsOf(retryReq).localDate, today);
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, retryReq.id as string, { brief: makeDetail(today) }));
    await retry;
    assert.equal(renders.at(-1)?.viewMode, "ready");
    assert.equal(renders.at(-1)?.canGenerate, false);
    assert.equal(h.requests("brief.generate").length, 0);
    controller.stop();
  });

  test("HomeController shows the summary before detail loads, caches detail and opens the full brief", async () => {
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const devSession = createOperatorTokenSession();
    const authApi = createFakeAuthApi();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("brief-home") });
    const auth = createAuthSession({
      api: authApi,
      environment,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    h.connection.setHostId(PAGE_HOST);
    h.connection.connect("test");
    h.open();
    await h.pump();

    const today = localDateKeyFromMs();
    const detail = makeDetail(today);
    const renders: HomePageData[] = [];
    const runtime = createRecordingPageRuntime();

    const home = createHomeController({
      connection: h.connection,
      dev: createDevConnectController({
        target: h.connection,
        envName: "local",
        envVersion: "develop",
        httpBaseUrl: environment.httpBaseUrl,
        wsBaseUrl: environment.wsBaseUrl
      }),
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment,
      listComputers: async () => ({ ok: true, value: { hosts: [] } }),
      loadBrief: true,
      setData: (data) => renders.push(data)
    });

    home.start();
    const listReq = h.requests("brief.list").at(-1)!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, listReq.id as string, { items: [makeListItem(today)] }));
    await settle();

    const summary = renders.at(-1)!.brief;
    assert.equal(summary.title, "今日简报");
    assert.equal(summary.summaryStats, "2 项待跟进");
    const getReq = h.requests("brief.get").at(-1)!;
    assert.equal(paramsOf(getReq).localDate, today);
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, getReq.id as string, { brief: detail }));
    await settle();

    const latest = renders.at(-1)!;
    assert.equal(latest.brief.visible, true);
    assert.deepEqual(latest.brief, summary);
    assert.equal(h.connection.brief.getState().details[today]?.items.length, 3);

    home.openBrief(latest.brief.localDate);
    assert.deepEqual(runtime.navigations, [briefRoute(today)]);
    home.stop();
  });

  test("folding only changes presentation and returning from a chat restores the exact item", async () => {
    const h = createPageHarness({ canWrite: () => false });
    await h.boot(7);
    const runtime = createRecordingPageRuntime();
    const today = localDateKeyFromMs();
    const detail = makeDetail(today, {
      items: Array.from({ length: 5 }, (_, i) => ({
        itemId: `fix-${i}`, kind: "done", title: `修复 ${i}`, detail: "实现说明",
        conversationId: "conv-fix", startMessageId: `msg-${i}`, files: ["file.ts"]
      }))
    });
    let page!: BriefPageData;
    const controller = createBriefController({
      connection: h.connection, runtime, setData: (data) => { page = data; }
    });
    controller.start();
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, h.requests("brief.list").at(-1)!.id as string, {
      items: [makeListItem(today)]
    }));
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, h.requests("brief.get").at(-1)!.id as string, { brief: detail }));
    await settle();
    assert.equal(page.doneItems.length, 3);
    assert.equal(page.doneCount, 5);
    assert.equal(page.extraDoneCount, 2);
    assert.equal(page.sourcesExpanded, false);
    await controller.copyPlainText();
    await controller.copyPlainText("full");
    await controller.copyMarkdown();
    assert.match(runtime.copiedTexts[0]!, /修复 4$/);
    assert.match(runtime.copiedTexts[1]!, /修复 4 — 实现说明/);
    assert.match(runtime.copiedTexts[2]!, /修复 4.*实现说明/);
    controller.toggleDone();
    controller.toggleSources();
    assert.equal(page.doneItems.length, 5);
    controller.openItem("conv-fix", "msg-4", "fix-4");
    controller.openItem("conv-fix", "msg-3", "fix-3");
    assert.deepEqual(runtime.navigations, [chatRoute("conv-fix", "msg-4")]);
    controller.stop();
    controller.start();
    assert.equal(page.doneExpanded, true);
    assert.equal(page.sourcesExpanded, true);
    assert.equal(page.returnedItemId, "fix-4");
    controller.toggleDone();
    assert.equal(page.doneItems.length, 3);
    controller.selectDate(shiftBriefDate(today, -1));
    assert.equal(page.sourcesExpanded, false);
    assert.equal(page.returnedItemId, "");
    assert.equal(h.requests("brief.generate").length, 0);
    controller.stop();
  });

  test("BriefController selects dates, copies Markdown, triggers write-gated brief.generate, handles errors, and deep-links items", async () => {
    const h = createPageHarness({
      canWrite: () => true,
      entropy: {
        async randomBytes(length) {
          const out = new Uint8Array(length);
          out.fill(7);
          return out;
        }
      }
    });
    const today = localDateKeyFromMs();
    const yesterday = shiftBriefDate(today, -1);
    const yesterdayDetail = makeDetail(yesterday);
    const todayDetail = makeDetail(today);

    await h.boot(7);
    const runtime = createRecordingPageRuntime();
    const renders: BriefPageData[] = [];

    const controller = createBriefController({
      connection: h.connection,
      runtime,
      initialDate: yesterday,
      setData: (data) => renders.push(data)
    });
    controller.start();

    const listReq = h.requests("brief.list").at(-1)!;
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, listReq.id as string, { items: [makeListItem(yesterday)] })
    );
    const getReq = h.requests("brief.get").at(-1)!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, getReq.id as string, { brief: yesterdayDetail }));
    await settle();

    assert.equal(renders.at(-1)?.viewMode, "ready");
    assert.equal(renders.at(-1)?.activeDate, yesterday);

    // Rejects future date picker input safely.
    controller.pickDate(shiftBriefDate(today, 2));
    assert.ok(runtime.toasts.some((t) => t.includes("未来")));

    // Copy plain text & Copy Markdown copy sorted brief text.
    await controller.copyPlainText();
    assert.equal(runtime.copiedTexts.length, 1);
    assert.match(runtime.copiedTexts[0]!, /^【每日工作简报】昨天/);
    assert.equal(runtime.toasts.at(-1), "已复制精简日报");
    assert.doesNotMatch(runtime.copiedTexts[0]!, /Token|次请求/);

    await controller.copyMarkdown();
    assert.equal(runtime.copiedTexts.length, 2);
    assert.match(runtime.copiedTexts[1]!, /# 昨天/);
    assert.equal(runtime.toasts.at(-1), "已复制 Markdown");

    // Switch to today (no brief yet -> idle), then generate!
    controller.selectDate(today);
    const todayGetReq = h.requests("brief.get").at(-1)!;
    assert.equal(paramsOf(todayGetReq).localDate, today);
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, todayGetReq.id as string, { brief: null }));
    await settle();
    assert.equal(renders.at(-1)?.viewMode, "idle");
    assert.equal(renders.at(-1)?.canGenerate, true);

    const genPromise = controller.generate();
    await settle();
    const genReq = h.requests("brief.generate").at(-1)!;
    assert.deepEqual(paramsOf(genReq), { localDate: today });
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, genReq.id as string, { localDate: today, status: "running" })
    );
    const genOutcome = await genPromise;
    assert.equal(genOutcome, undefined);
    assert.equal(renders.at(-1)?.viewMode, "running");

    // First poll sees ready brief.
    h.advance(2_000);
    const pollGetReq = h.requests("brief.get").at(-1)!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, pollGetReq.id as string, { brief: todayDetail }));
    await settle();
    const refreshListReq = h.requests("brief.list").at(-1)!;
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, refreshListReq.id as string, {
        items: [makeListItem(today), makeListItem(yesterday)]
      })
    );
    await settle();

    assert.equal(renders.at(-1)?.viewMode, "ready");
    assert.equal(renders.at(-1)?.followUpItems[0]?.kind, "blocked");

    controller.openItem("conv-blk", "msg-blk-9");
    assert.equal(runtime.navigations.at(-1), chatRoute("conv-blk", "msg-blk-9"));

    // Selecting an older date whose fetch fails renders error state cleanly.
    const twoDaysAgo = shiftBriefDate(today, -2);
    controller.selectDate(twoDaysAgo);
    const errGetReq = h.requests("brief.get").at(-1)!;
    h.hub.deliver(rpcFailureFrame(PAGE_HOST, errGetReq.id as string, "internal_error"));
    await settle();
    assert.equal(renders.at(-1)?.viewMode, "error");
    assert.ok(renders.at(-1)?.errorText);
    assert.equal(renders.at(-1)?.canGenerate, false);
    assert.equal(renders.at(-1)?.canReload, true);
    await controller.generate();
    const retry = controller.reloadDetail();
    const retryReq = h.requests("brief.get").at(-1)!;
    assert.notEqual(retryReq.id, errGetReq.id);
    assert.equal(paramsOf(retryReq).localDate, twoDaysAgo);
    assert.equal(h.requests("brief.generate").length, 1);
    assert.equal(renders.at(-1)?.viewMode, "loading");
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, retryReq.id as string, { brief: makeDetail(twoDaysAgo) }));
    await retry;
    assert.equal(renders.at(-1)?.viewMode, "ready");
    assert.equal(renders.at(-1)?.canReload, false);

    controller.stop();
  });

  for (const position of [101, MAX_MESSAGES_PER_THREAD, MAX_MESSAGES_PER_THREAD + 1]) {
    test(`brief jump to message ${position} from the end respects the window even with short pages`, async () => {
      const h = createPageHarness();
      await h.boot();
      const runtime = createRecordingPageRuntime();
      const anchors: string[] = [];
      const controller = createChatController({
        connection: h.connection,
        runtime,
        conversationId: "c1",
        initialMessageId: `msg_${position}`,
        setData: () => {},
        onScrollToAnchor: (anchor) => anchors.push(anchor)
      });
      controller.start();
      // Large messages can fit fewer than the requested 20 items per frame.
      const pageSize = 10;
      const pages = Math.ceil(Math.min(position, MAX_MESSAGES_PER_THREAD) / pageSize);
      for (let page = 0; page < pages; page += 1) {
        const req = h.requests("message.list")[page]!;
        const items = Array.from({ length: pageSize }, (_, index) => {
          const n = (page + 1) * pageSize - index;
          return messageSummary({
            messageId: `msg_${n}`,
            createdAt: new Date(Date.parse(ISOTIME) - n * 1000).toISOString()
          });
        });
        h.hub.deliver(rpcResponseFrame(PAGE_HOST, req.id as string, { items, nextCursor: `cursor_${page + 1}` }));
        await settle();
      }
      assert.equal(h.requests("message.list").length, pages);
      assert.equal(runtime.scrollToBottomCount(), 0);
      if (position <= MAX_MESSAGES_PER_THREAD) {
        assert.deepEqual(anchors, [`msg_${position}`]);
        assert.deepEqual(runtime.toasts, []);
      } else {
        assert.deepEqual(anchors, []);
        assert.match(runtime.toasts[0]!, /超出最近/);
      }
      controller.stop();
      h.connection.dispose();
    });
  }

  test("ChatController with initialMessageId auto-pages older messages and suppresses scrollToBottom", async () => {
    const h = createPageHarness();
    h.responders["sync.snapshot"] = () =>
      snapshotPayload(PAGE_HOST, 7, {
        conversations: [conversationSummary({ conversationId: "c1", title: "Deep Link Chat" })]
      });
    await h.boot(7);

    const runtime = createRecordingPageRuntime();
    const scrolledAnchors: string[] = [];
    const renders: ChatPageData[] = [];

    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: "c1",
      initialMessageId: "msg_target_old",
      setData: (data) => renders.push(data),
      onScrollToAnchor: (anchorId) => scrolledAnchors.push(anchorId)
    });

    controller.start();
    const firstMsgReq = h.requests("message.list").at(-1)!;
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, firstMsgReq.id as string, {
        items: [
          messageSummary({ messageId: "msg_new", role: "assistant", content: "newer", createdAt: ISOTIME })
        ],
        nextCursor: "before:5:2026-12-10T00:00:00.000Z"
      })
    );
    await settle();

    // Even after initial newest page loads, scrollToBottom must remain suppressed while paging to target.
    assert.equal(runtime.scrollToBottomCount(), 0);

    const olderReq = h.requests("message.list").at(-1)!;
    assert.notEqual(olderReq.id, firstMsgReq.id);
    assert.equal(paramsOf(olderReq).cursor, "before:5:2026-12-10T00:00:00.000Z");
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, olderReq.id as string, {
        items: [
          messageSummary({
            messageId: "msg_target_old",
            role: "user",
            content: "target message",
            createdAt: "2026-12-09T10:00:00.000Z"
          })
        ],
        nextCursor: null
      })
    );
    await settle();

    assert.equal(runtime.scrollToBottomCount(), 0);
    assert.deepEqual(scrolledAnchors, ["msg_target_old"]);
    assert.equal(renders.at(-1)?.highlightedMessageId, "msg_target_old");
    controller.stop();
  });
});
