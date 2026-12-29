/**
 * Page controller tests.
 *
 * Each page's controller is a pure object: it subscribes to App-owned stores, asks the read layer
 * for bounded pages, and emits view data. Driving it against the production connection (real
 * frames, real correlation) is what lets these tests assert navigation targets, pagination cursors,
 * unmount behaviour, reconnect re-reads and — most importantly — that a late response can never
 * write to a page that is already gone.
 */

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";

import type { EnvironmentName } from "../miniprogram/config/environments";
import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import { createWechatPageRuntime, type WxPageLike } from "../miniprogram/platform/pageRuntime";
import type { MiniProgramEnvVersion } from "../miniprogram/platform/wechatApi";
import { createAuthSession, type AuthSession } from "../miniprogram/services/authSession";
import { createDevConnectController } from "../miniprogram/services/devConnect";
import { createWechatAuthTokenStore } from "../miniprogram/services/tokenStore";
import { ROUTES, chatRoute } from "../miniprogram/services/pageViews";
import { SECRET_MASK } from "../miniprogram/utils/view";
import { buildUsageCardView, type UsageCardView } from "../miniprogram/services/usageView";
import type { UsageState } from "../miniprogram/services/usageFlow";
import type { ConversationSummary, UsageProvider, UsageProviderId } from "../miniprogram/protocol/remote.generated";
import type { MessageSummary, OwnedHostsResponse } from "../miniprogram/protocol/index";
import type { PairingOutcome } from "../miniprogram/services/pairingClient";
import { createLoginController, type LoginControllerOptions, type LoginPageData } from "../miniprogram/pages/index/controller";
import { createHomeController, pickHomeRenderData, type HomePageData } from "../miniprogram/pages/home/controller";
import { createSettingsController, type SettingsPageData } from "../miniprogram/pages/settings/controller";
import { createComputersController, type ComputersPageData } from "../miniprogram/pages/computers/controller";
import { createMessageStore, MAX_MESSAGES_PER_THREAD } from "../miniprogram/stores/messageStore";
import {
  createConversationsController,
  type ConversationsControllerOptions,
  type ConversationsPageData
} from "../miniprogram/pages/conversations/controller";
import { createChatController, type ChatPageData } from "../miniprogram/pages/chat/controller";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { createOperatorTokenSession } from "../miniprogram/services/adminSession";
import { AUTH_PATHS, authResponse, createFakeAuthApi, tokenPair } from "./helpers/fakeAuthApi";
import {
  PAGE_HOST,
  PAGE_HOST_2,
  PAGE_TOKEN,
  createPageHarness,
  paramsOf,
  settle,
  type PageHarness
} from "./helpers/pageHarness";
import {
  ISOTIME,
  conversationSummary,
  errorFrame,
  eventFrame,
  messageSummary,
  requestErrorFrame,
  rpcFailureFrame,
  rpcResponseFrame,
  snapshotFrame,
  snapshotPayload
} from "./helpers/fakeTransport";

const TOKEN = "dev-operator-token-abcdefghijklmnop";

interface Renders<T> {
  readonly all: T[];
  last(): T;
  count(): number;
}

function recorder<T>(): Renders<T> {
  const all: T[] = [];
  return {
    all,
    last() {
      const value = all[all.length - 1];
      assert.ok(value !== undefined, "controller produced no view data");
      return value;
    },
    count() {
      return all.length;
    }
  };
}

function devFor(
  h: PageHarness,
  envVersion: MiniProgramEnvVersion = "develop",
  envName: EnvironmentName = "local"
) {
  return createDevConnectController({
    target: h.connection,
    envName,
    envVersion,
    httpBaseUrl: "http://127.0.0.1:8080",
    wsBaseUrl: "ws://127.0.0.1:8080"
  });
}

function loginFixture(
  envVersion: MiniProgramEnvVersion = "develop",
  envName: EnvironmentName = "local",
  extraOptions: Partial<LoginControllerOptions> = {}
) {
  // Production wiring: one shared DEV credential, and the connection consuming the auth session's
  // credential (so a WeChat login really does reach the socket).
  const devSession = createOperatorTokenSession();
  const authApi = createFakeAuthApi();
  const auth: AuthSession = createAuthSession({
    api: authApi,
    environment: resolveEnvironment({
      envVersion: envVersion === "release" ? "release" : "develop",
      override: envName
    }),
    clientVersion: "0.0.0",
    tokenStore: createWechatAuthTokenStore(authApi),
    devSession
  });
  const h = createPageHarness({ credential: auth.credential, devSession });
  const dev = devFor(h, envVersion, envName);
  const runtime = createRecordingPageRuntime();
  const renders = recorder<LoginPageData>();
  const controller = createLoginController({
    connection: h.connection,
    dev,
    auth,
    runtime,
    environmentName: envName,
    devDesktopVisible: envVersion === "develop",
    setData: (data) => renders.all.push(data),
    ...extraOptions
  });
  return { h, dev, auth, authApi, runtime, controller, renders };
}

async function connectedConversations(): Promise<PageHarness> {
  const h = createPageHarness();
  h.responders["sync.snapshot"] = () =>
    snapshotPayload(PAGE_HOST, 7, {
      conversations: [conversationSummary({ conversationId: "c1", title: "Alpha" })]
    });
  await h.boot(7);
  return h;
}

describe("connect page controller", () => {
  test("opening the welcome page or canceling a computer connection never starts login", async () => {
    const { controller, runtime, authApi } = loginFixture("release", "prod");
    controller.start();
    assert.equal(runtime.confirms.length, 0);
    assert.deepEqual(runtime.relaunches, []);
    assert.equal(authApi.loginCalls(), 0);

    runtime.confirmResult = false;
    await controller.requestComputerConnection();
    assert.match(runtime.confirms[0].content, /微信账号登录/);
    assert.equal(authApi.loginCalls(), 0);

    runtime.confirmResult = true;
    const pending = controller.requestComputerConnection();
    controller.stop();
    await pending;
    assert.equal(authApi.loginCalls(), 0);
  });

  test("a confirmed computer connection starts login and enables the console", async () => {
    const { controller, renders, runtime, h, authApi } = loginFixture();
    controller.start();
    assert.equal(renders.last().wechatActionEnabled, true);
    assert.equal(renders.last().wechatTone, "neutral");
    assert.equal(renders.last().hasCredential, false);

    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("login", 600, 3_600) });
    await controller.requestComputerConnection();
    await settle();

    assert.equal(authApi.loginCalls(), 1);
    assert.equal(renders.last().hasCredential, true);
    assert.equal(renders.last().credentialMode, "wechat");
    assert.equal(renders.last().wechatActionEnabled, false, "登录后按钮显示已登录");
    assert.ok(runtime.toasts.some((toast) => /成功/.test(toast)));
    assert.equal(h.hub.tasks.length, 1, "登录成功后必须建连");
    assert.equal(
      h.hub.last().url,
      "ws://127.0.0.1:8080/v1/ws/admin",
      "端点仍来自环境表，登录不改变它"
    );
    assert.ok(
      !JSON.stringify(renders.all).includes(tokenPair("login").accessToken),
      "页面数据不得出现令牌"
    );
  });

  test("a non-administrator is refused, and nothing connects", async () => {
    const { controller, renders, runtime, h, authApi } = loginFixture();
    controller.start();
    authApi.route(AUTH_PATHS.wechat, {
      statusCode: 403,
      data: { code: "forbidden", message: "admin authentication forbidden", retryable: false }
    });

    controller.wechatLogin();
    await settle();

    assert.equal(renders.last().wechatTone, "error");
    assert.match(renders.last().message, /无法登录/);
    assert.equal(renders.last().hasCredential, false);
    assert.equal(h.hub.tasks.length, 0, "非管理员不得建连");
    assert.ok(runtime.toasts.some((toast) => /管理员/.test(toast)));
  });

  test("a network failure is shown as retryable and opens no socket", async () => {
    const { controller, renders, h, authApi } = loginFixture();
    controller.start();
    authApi.route(AUTH_PATHS.wechat, { networkError: "request:fail offline" });

    controller.wechatLogin();
    await settle();

    assert.equal(renders.last().wechatTone, "warn");
    assert.match(renders.last().message, /网络/);
    assert.equal(h.hub.tasks.length, 0);
  });

  test("a release build hides the DEV entry and refuses to accept a token", () => {
    const { controller, renders, runtime, h } = loginFixture("release");
    controller.start();
    assert.equal(renders.last().devVisible, false);
    assert.equal(renders.last().devAvailable, false);
    assert.equal(renders.last().canSaveToken, false);
    assert.equal(renders.last().canConnect, false);

    controller.commitToken(TOKEN);
    assert.equal(renders.last().devHasToken, false);
    assert.equal(h.connection.hasToken(), false);
    assert.ok(runtime.toasts.length >= 1, "必须明确告知凭证被拒绝");
  });

  test("arming, host id and token enable connect without ever echoing the token", () => {
    const { controller, renders, runtime, h } = loginFixture();
    controller.start();
    controller.toggleArm();
    assert.equal(renders.last().devArmed, true);

    controller.setHostId(PAGE_HOST);
    controller.commitToken(TOKEN);

    const data = renders.last();
    assert.equal(data.devHasHostId, true);
    assert.equal(data.devHasToken, true);
    assert.equal(data.devTokenMask, SECRET_MASK);
    assert.equal(data.canConnect, true);
    assert.equal(data.devSocketUrl, "ws://127.0.0.1:8080/v1/ws/admin");

    const serialized = JSON.stringify(data);
    assert.ok(!serialized.includes(TOKEN), "页面数据里不得出现令牌");
    assert.ok(!serialized.includes("dev-operator"), "页面数据里不得出现令牌片段");
    assert.deepEqual(runtime.toasts, []);
    assert.equal(h.connection.hasToken(), true);
  });

  test("an invalid host id is reported and does not become a request target", () => {
    const { controller, renders, runtime, h } = loginFixture();
    controller.start();
    controller.toggleArm();
    controller.setHostId("   ");
    assert.equal(renders.last().devHasHostId, false);
    assert.equal(h.connection.getHostId(), null);
    assert.ok(runtime.toasts.some((toast) => /主机 ID/.test(toast)));
  });

  test("the pairing entry requires a WeChat credential and opens the fixed route", async () => {
    const { controller, renders, runtime, authApi } = loginFixture();
    controller.start();
    assert.equal(renders.last().canPair, false, "无凭证时不得出现配对入口");

    // A DEV operator token is not a WeChat credential and cannot claim a pairing.
    controller.toggleArm();
    controller.setHostId(PAGE_HOST);
    controller.commitToken(TOKEN);
    assert.equal(renders.last().hasCredential, true);
    assert.equal(renders.last().canPair, false);

    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("pair", 600, 3_600) });
    controller.wechatLogin();
    await settle();
    assert.equal(renders.last().canPair, true);

    controller.openPairing();
    assert.deepEqual(runtime.navigations, [ROUTES.pairing]);
  });

  test("selecting a host via connection (such as pairing) enables entering the console", async () => {
    const { controller, renders, h, authApi } = loginFixture();
    controller.start();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("console", 600, 3_600) });
    controller.wechatLogin();
    await settle();
    assert.equal(renders.last().canEnterConsole, false);

    h.connection.setHostId(PAGE_HOST);
    controller.render();
    assert.equal(renders.last().hasHostId, true);
    assert.equal(renders.last().selectedHostId, PAGE_HOST);
    assert.equal(renders.last().canEnterConsole, true);
  });

  test("wechatLogin and refreshSession recover from sticky forbidden status", async () => {
    const { controller, renders, h, authApi } = loginFixture();
    controller.start();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("first", 600, 3_600) });
    controller.wechatLogin();
    await settle();
    assert.equal(h.hub.tasks.length, 1);

    // Put the socket into sticky `forbidden` while the refresh endpoint also fails offline.
    authApi.route(AUTH_PATHS.refresh, { networkError: "request:fail offline" });
    h.hub.last().fireOpen();
    h.hub.deliver(errorFrame("unauthorized"));
    await settle();
    assert.equal(h.connection.getSnapshot().status, "forbidden");

    // Refreshing the session recovers and dials a new socket.
    authApi.route(AUTH_PATHS.refresh, { statusCode: 200, data: authResponse("rotated", 600, 3_600) });
    controller.refreshSession();
    await settle();
    assert.equal(h.hub.tasks.length, 2);
    assert.equal(renders.last().banner.status, "connecting");

    // Re-logging in via WeChat while forbidden also replaces the socket cleanly.
    h.hub.last().fireOpen();
    h.hub.deliver(errorFrame("forbidden"));
    await settle();
    assert.equal(h.connection.getSnapshot().status, "forbidden");

    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("second", 600, 3_600) });
    controller.wechatLogin();
    await settle();
    assert.equal(h.hub.tasks.length, 3);
    assert.equal(renders.last().banner.status, "connecting");
  });

  test("entering the console switches to the fixed home tab", () => {
    const { controller, runtime } = loginFixture();
    controller.start();
    controller.openHome();
    controller.openHome();

    assert.deepEqual(runtime.tabSwitches, [ROUTES.home, ROUTES.home]);
    // The route is a constant: operator input cannot redirect it elsewhere.
    assert.ok(!runtime.tabSwitches.some((url) => /\/\/|http|ws:/.test(url)));
  });

  test("sign-out confirms first and only then clears the credential", async () => {
    const { controller, renders, runtime, h } = loginFixture();
    controller.start();
    controller.toggleArm();
    controller.setHostId(PAGE_HOST);
    controller.commitToken(TOKEN);
    assert.equal(h.connection.hasToken(), true);

    runtime.confirmResult = false;
    controller.signOut();
    await settle();
    assert.equal(h.connection.hasToken(), true, "取消确认不得清除凭证");

    runtime.confirmResult = true;
    controller.signOut();
    await settle();
    assert.equal(h.connection.hasToken(), false);
    assert.equal(renders.last().devHasToken, false);
    assert.equal(renders.last().devArmed, false);
    assert.equal(runtime.confirms.length, 2);
  });

  test("stop() detaches the page from every store it subscribed to", () => {
    const { controller, renders, h } = loginFixture();
    controller.start();
    const before = renders.count();

    controller.stop();
    // A connection change would normally re-render; after stop it must not.
    h.connection.stores.connection.pushDiagnostic("scope", "message", 1);
    h.connection.stores.connection.setResyncRequired(true);

    assert.equal(renders.count(), before, "卸载后不得再写页面");
  });

  test("listComputers auto-opens pairing when signed-in user has zero computers", async () => {
    const { controller, renders, runtime, h, authApi } = loginFixture("release", "prod", {
      listComputers: async (): Promise<PairingOutcome<OwnedHostsResponse>> => ({ ok: true, value: { hosts: [] } })
    });
    controller.start();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("zero", 600, 3_600) });
    controller.wechatLogin();
    await settle();

    assert.deepEqual(runtime.navigations, [ROUTES.pairing]);
    assert.deepEqual(runtime.relaunches, []);
    assert.equal(h.hub.tasks.length, 0);
    assert.deepEqual(renders.last().computers, []);

    // Returning to connect page does not auto-open pairing a second time.
    controller.stop();
    controller.start();
    await settle();
    assert.deepEqual(runtime.navigations, [ROUTES.pairing]);
  });

  test("listComputers auto-selects single computer and relaunches home", async () => {
    const { controller, runtime, h, authApi } = loginFixture("release", "prod", {
      listComputers: async (): Promise<PairingOutcome<OwnedHostsResponse>> => ({
        ok: true,
        value: { hosts: [{ hostId: "host_single", displayName: "Single Mac", online: true }] }
      })
    });
    controller.start();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("one", 600, 3_600) });
    controller.wechatLogin();
    await settle();

    assert.equal(h.connection.getHostId(), "host_single");
    assert.equal(h.hub.tasks.length, 1);
    assert.deepEqual(runtime.relaunches, [ROUTES.home]);
  });

  test("listComputers handles 2+ computers, remembered host, error retry, and autoConnect=false", async () => {
    let listOutcome: PairingOutcome<OwnedHostsResponse> = {
      ok: false,
      failure: { kind: "network", code: null, message: "offline", retryable: true, statusCode: null }
    };
    const manual = loginFixture("release", "prod", {
      autoConnect: false,
      listComputers: async () => listOutcome
    });
    manual.authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("multi", 600, 3_600) });
    await manual.auth.loginWithWeChat();

    // Error state on initial start can be retried with findComputers().
    manual.controller.start();
    await settle();
    assert.ok(manual.renders.last().computersError.length > 0);

    // 2+ computers with autoConnect=false renders list without bouncing.
    listOutcome = {
      ok: true,
      value: {
        hosts: [
          { hostId: "host_a", displayName: "Alpha Mac", online: true },
          { hostId: "host_b", displayName: "Beta Mac", online: false }
        ]
      }
    };
    manual.h.connection.setHostId("host_b");
    manual.controller.findComputers();
    await settle();
    assert.equal(manual.renders.last().computersError, "");
    assert.equal(manual.renders.last().computers.length, 2);
    assert.deepEqual(manual.runtime.relaunches, []);
    assert.deepEqual(manual.runtime.navigations, []);

    // Explicit sign-out clears cached computers and error state.
    manual.runtime.confirmResult = true;
    manual.controller.signOut();
    await settle();
    assert.deepEqual(manual.renders.last().computers, []);
    assert.equal(manual.renders.last().computersError, "");

    // With autoConnect=true and 2+ computers: no remembered host renders picker; remembered host auto-enters home.
    const picker = loginFixture("release", "prod", {
      listComputers: async () => listOutcome
    });
    picker.authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("picker", 600, 3_600) });
    await picker.auth.loginWithWeChat();
    picker.h.connection.setHostId("host_removed");
    picker.controller.start();
    await settle();
    assert.equal(picker.renders.last().computers.length, 2);
    assert.equal(picker.h.connection.getHostId(), null);
    assert.deepEqual(picker.runtime.relaunches, []);

    // Remembered host in list auto-selects and enters home.
    picker.h.connection.setHostId("host_b");
    picker.controller.findComputers();
    await settle();
    assert.equal(picker.h.connection.getHostId(), "host_b");
    assert.deepEqual(picker.runtime.relaunches, [ROUTES.home]);
  });
});

describe("home page controller", () => {
  function homeControllerFor(
    h: PageHarness,
    extra: {
      readonly listComputers?: () => Promise<PairingOutcome<OwnedHostsResponse>>;
      readonly withWechatAuth?: boolean;
    } = {}
  ) {
    const dev = devFor(h);
    const authApi = createFakeAuthApi();
    const auth: AuthSession = createAuthSession({
      api: authApi,
      environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession: h.tokenSession
    });
    const runtime = createRecordingPageRuntime();
    const renders = recorder<HomePageData>();
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const controller = createHomeController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment,
      listComputers: extra.listComputers,
      setData: (data) => renders.all.push(data)
    });
    return { h, dev, auth, authApi, runtime, controller, renders };
  }

  async function homeFixture() {
    return homeControllerFor(await connectedConversations());
  }

  function usageFor(
    providers: readonly UsageProvider[],
    overrides: Partial<UsageState> = {},
    expanded: ReadonlySet<UsageProviderId> = new Set()
  ) {
    return buildUsageCardView({
      hostId: PAGE_HOST,
      summary: { fetchedAt: ISOTIME, providers: [...providers] },
      loading: false,
      unsupported: false,
      failed: false,
      ...overrides
    }, expanded, Date.parse(ISOTIME));
  }

  async function projectUsage(usage: UsageCardView) {
    const { controller, renders } = await homeFixture();
    controller.start();
    const data = { ...renders.last(), usage };
    controller.stop();
    return { data, projected: pickHomeRenderData(data) };
  }

  test("openRecentConversation marks the current row read before navigating to its encoded chat route", async () => {
    const { h, controller, runtime, renders } = await homeFixture();
    controller.start();
    await h.pump();
    const id = "c/1 a?b";
    h.stores.conversations.replaceFromSnapshot([
      conversationSummary({ conversationId: id, title: "Recent" }) as unknown as ConversationSummary
    ]);
    h.stores.conversations.markUnread("c-unrelated", "message", ISOTIME);
    const readIds: string[] = [];
    const markRead = h.connection.markConversationRead;
    h.connection.markConversationRead = (conversationId, options) => {
      assert.equal(runtime.navigations.length, 0, "mark read must precede navigation");
      readIds.push(conversationId);
      markRead(conversationId, options);
    };
    assert.deepEqual(renders.last().recentConversations.map((row) => row.id), [id]);
    controller.openRecentConversation(id);
    assert.deepEqual(readIds, [id]);
    assert.deepEqual(runtime.navigations, [chatRoute(id)]);
    assert.ok(h.stores.conversations.getState().unreadConversations?.["c-unrelated"]);
    controller.stop();
  });

  test("recent navigation rejects forged, excluded, out-of-cap, stale and previous-host ids without marking read", async () => {
    const { h, controller, runtime, renders } = await homeFixture();
    controller.start();
    await h.pump();
    const excluded = ["c-host-decision", "c-tracked-decision", "c-host-run", "c-tracked-run", "c-unread", "c-task"];
    const ids = [...excluded, "c-ready-1", "c-ready-2", "c-ready-3", "c-over-cap"];
    h.stores.conversations.replaceFromSnapshot(ids.map((id, index) => conversationSummary({
      conversationId: id,
      updatedAt: new Date(Date.parse(ISOTIME) - index * 60_000).toISOString()
    })) as unknown as ConversationSummary[]);
    h.stores.host.upsertPendingDecision({ decisionId: "d-host", kind: "permission", runId: "r-decision", conversationId: excluded[0], summary: "Allow?" });
    h.stores.runs.onDecisionRequested({ decisionId: "d-tracked", kind: "authentication", runId: "r-auth", conversationId: excluded[1], summary: "Sign in?" });
    h.stores.host.upsertActiveRun({ runId: "r-host", conversationId: excluded[2], status: "running" });
    h.stores.runs.onRunStarted({ runId: "r-tracked", conversationId: excluded[3] });
    h.stores.conversations.markUnread(excluded[4], "message", ISOTIME);
    h.stores.host.upsertActiveTask({ taskId: "t1", conversationId: excluded[5], title: "Task", status: "running", updatedAt: ISOTIME });
    const readIds: string[] = [];
    h.connection.markConversationRead = (id) => { readIds.push(id); };
    assert.deepEqual(renders.last().recentConversations.map((row) => row.id), ["c-ready-1", "c-ready-2", "c-ready-3"]);
    for (const id of [undefined, null, 42, {}, "", "forged", "c-over-cap", ...excluded]) {
      controller.openRecentConversation(id);
    }
    h.stores.conversations.remove("c-ready-1");
    controller.openRecentConversation("c-ready-1");
    for (let index = 0; index < 3; index += 1) {
      h.stores.conversations.upsert(conversationSummary({
        conversationId: `c-new-${index}`, updatedAt: "2026-09-14T12:00:00.000Z"
      }) as unknown as ConversationSummary);
    }
    controller.openRecentConversation("c-ready-2");
    assert.ok(renders.last().recentConversations.some((row) => row.id === "c-new-0"));
    h.connection.setHostId(PAGE_HOST_2);
    controller.openRecentConversation("c-new-0");
    assert.deepEqual(runtime.navigations, []);
    assert.deepEqual(readIds, []);
    assert.deepEqual(renders.last().recentConversations, []);
    controller.stop();
  });

  test("render projection forwards recent list state but suppresses the conversation guide for host errors and non-ok tones", async () => {
    const { controller, renders } = await homeFixture();
    controller.start();
    const data = { ...renders.last(), showConversationGuide: true, hostStatusError: null, hostTone: "ok" as const };
    controller.stop();
    assert.equal(pickHomeRenderData(data).showConversationGuide, true);
    assert.equal(pickHomeRenderData({ ...data, hostStatusError: "主机离线" }).showConversationGuide, false);
    for (const hostTone of ["warn", "neutral", "error"] as const) {
      assert.equal(pickHomeRenderData({ ...data, hostTone }).showConversationGuide, false, hostTone);
    }
    assert.equal(pickHomeRenderData({ ...data, showConversationGuide: false }).showConversationGuide, false);
    const projected = pickHomeRenderData({ ...data, conversationsLoading: true, conversationsError: "会话读取失败" });
    assert.deepEqual(projected.recentConversations, data.recentConversations);
    assert.equal(projected.conversationsLoading, true);
    assert.equal(projected.conversationsError, "会话读取失败");
  });

  test("home compacts all unusable providers sharing a notice without changing HomePageData", async () => {
    const usage = usageFor([
      { provider: "codex", status: "unavailable", agentIds: [], windows: [] },
      { provider: "antigravity", status: "unavailable", agentIds: [], windows: [] }
    ], { loading: true });
    const before = structuredClone(usage);
    const { data, projected } = await projectUsage(usage);
    assert.equal(projected.usageUnavailableText, "Codex、Antigravity：暂时无法读取用量");
    assert.deepEqual(projected.usage.providers, []);
    assert.equal(projected.usage.error, "");
    assert.equal(projected.usage.visible, true);
    assert.equal(projected.usage.loading, true);
    assert.equal(projected.usage.updatedText, usage.updatedText);
    assert.equal(data.usage, usage);
    assert.deepEqual(data.usage, before);
    assert.equal(Object.hasOwn(data, "usageUnavailableText"), false);
  });

  test("home uses a global usage failure once when no provider is usable, with or without provider notices", async () => {
    for (const usage of [
      usageFor([], { summary: null, failed: true }),
      usageFor([
        { provider: "codex", status: "unavailable", agentIds: [], windows: [] },
        { provider: "antigravity", status: "unavailable", agentIds: [], windows: [] }
      ], { failed: true })
    ]) {
      assert.ok(usage.error);
      const { data, projected } = await projectUsage(usage);
      assert.equal(projected.usageUnavailableText, usage.error);
      assert.equal(projected.usage.error, "");
      assert.deepEqual(projected.usage.providers, []);
      assert.equal(projected.usage.visible, true);
      assert.equal(data.usage.error, usage.error);
    }
  });

  test("home keeps different provider notices distinct in compact usage text", async () => {
    const usage = usageFor([
      { provider: "codex", status: "expired", agentIds: [], windows: [] },
      { provider: "antigravity", status: "unavailable", agentIds: [], windows: [] }
    ]);
    const { projected } = await projectUsage(usage);
    assert.equal(projected.usageUnavailableText, "Codex：凭据待刷新，发起对话或在电脑重新登录后更新；Antigravity：暂时无法读取用量");
    assert.deepEqual(projected.usage.providers, []);
  });

  test("mixed usable usage retains its original refresh error and summary/detail while compacting failures", async () => {
    const usage = usageFor([
      { provider: "codex", status: "ok", planType: "plus", agentIds: ["cli-codex-acp"], windows: [
        { windowSeconds: 18_000, leftPercent: 64 }, { windowSeconds: 604_800, leftPercent: 12 }
      ] },
      { provider: "antigravity", status: "unavailable", agentIds: [], windows: [] }
    ], { failed: true }, new Set(["codex"]));
    const before = structuredClone(usage);
    const { data, projected } = await projectUsage(usage);
    assert.equal(projected.usageUnavailableText, "Antigravity：暂时无法读取用量");
    assert.equal(projected.usage.error, usage.error);
    assert.ok(projected.usage.error);
    assert.deepEqual(projected.usage.providers, [usage.providers[0]]);
    assert.equal(projected.usage.providers[0].expanded, true);
    assert.equal(projected.usage.providers[0].summary?.leftText, "剩余 64%");
    assert.deepEqual(data.usage, before);
  });

  test("cached usage windows remain usable even with expired credentials or a non-expandable failure", async () => {
    for (const status of ["expired", "unavailable"] as const) {
      const usage = usageFor([
        { provider: "codex", status, agentIds: [], windows: [{ windowSeconds: 18_000, leftPercent: 80 }], resetCredits: { available: 1, total: 2 } }
      ], { failed: true }, new Set(["codex"]));
      const { projected } = await projectUsage(usage);
      assert.equal(projected.usageUnavailableText, "", status);
      assert.deepEqual(projected.usage.providers, usage.providers, status);
      assert.equal(projected.usage.error, usage.error, status);
      assert.equal(projected.usage.providers[0].summary?.leftText, "剩余 80%");
      assert.equal(projected.usage.providers[0].expanded, status === "expired");
    }
  });

  test("credits-only providers remain usable with their original collapsed and expanded details", async () => {
    for (const expanded of [new Set<UsageProviderId>(), new Set<UsageProviderId>(["codex"])]) {
      const usage = usageFor([
        { provider: "codex", status: "ok", agentIds: [], windows: [], resetCredits: { available: 1, total: 2 } }
      ], {}, expanded);
      const { projected } = await projectUsage(usage);
      assert.equal(projected.usageUnavailableText, "");
      assert.deepEqual(projected.usage.providers, usage.providers);
      assert.equal(projected.usage.providers[0].summary, null);
      assert.equal(projected.usage.providers[0].expandable, true);
      assert.equal(projected.usage.providers[0].expanded, expanded.has("codex"));
      assert.equal(projected.usage.providers[0].creditsText, "重置次数 1 可用 / 2 总计");
    }
  });

  test("empty, signed-out and unsupported usage cards stay hidden without compact failure text", async () => {
    for (const usage of [
      usageFor([], { summary: null }),
      usageFor([{ provider: "codex", status: "not_signed_in", agentIds: [], windows: [] }]),
      usageFor([], { summary: null, unsupported: true, failed: true })
    ]) {
      const { projected } = await projectUsage(usage);
      assert.equal(projected.usage.visible, false);
      assert.equal(projected.usageUnavailableText, "");
      assert.deepEqual(projected.usage.providers, []);
      assert.equal(projected.usage.error, "");
    }
  });

  /** A valid `host.status` result newer than the snapshot's `serverTime`. */
  function onlineHostStatus() {
    return {
      hostId: PAGE_HOST,
      displayName: "FreeBuddy 主机",
      online: true,
      appVersion: "0.9.10",
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: 2,
      pendingDecisionCount: 1,
      activeTerminalCount: 0,
      serverTime: "2026-09-14T10:00:05.000Z"
    };
  }

  test("the snapshot fills the host card and a host.status read refreshes the counters", async () => {
    const { h, controller, renders } = await homeFixture();
    controller.start();
    await h.pump();

    const data = renders.last();
    assert.equal(data.hasHost, true);
    assert.equal(data.hostTone, "ok");
    assert.equal(h.requests("host.status").length, 1, "在线后应刷新主机状态");
    const running = data.metrics.find((metric) => metric.label === "运行中");
    assert.equal(running?.value, "2");
  });

  test("the home install guide requires an empty computer list with no pending or failed lookup", async () => {
    const { controller, renders } = await homeFixture();
    controller.start();
    const empty = {
      ...renders.last(),
      canOpenPairing: true,
      hasHost: false,
      selectedHostId: "",
      computers: [],
      computersError: "",
      computersLoading: false
    };
    assert.equal(pickHomeRenderData(empty).showInstallGuide, true);
    for (const patch of [
      { canOpenPairing: false },
      { hasHost: true },
      { selectedHostId: PAGE_HOST },
      { computersLoading: true },
      { computersError: "加载失败" }
    ]) {
      assert.equal(pickHomeRenderData({ ...empty, ...patch }).showInstallGuide, false);
    }
    controller.stop();
  });

  test("the install guide waits for the first computer list and stays visible during a warm refresh", async () => {
    let hosts: OwnedHostsResponse["hosts"] = [];
    const { controller, authApi, auth, renders, h } = homeControllerFor(createPageHarness(), {
      listComputers: async () => ({ ok: true, value: { hosts } })
    });
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("empty-home") });
    await auth.loginWithWeChat();
    controller.start();
    assert.equal(renders.last().computersLoading, true);
    assert.ok(renders.all.every((data) => !pickHomeRenderData(data).showInstallGuide));
    await settle();
    assert.equal(pickHomeRenderData(renders.last()).showInstallGuide, true);
    controller.stop();

    const before = renders.count();
    controller.start();
    await settle();
    assert.ok(renders.all.slice(before).every((data) => pickHomeRenderData(data).showInstallGuide));
    controller.stop();
    hosts = [{ hostId: PAGE_HOST, displayName: "Office Mac", online: true }];
    controller.start();
    await settle();
    assert.equal(pickHomeRenderData(renders.last()).showInstallGuide, false);
    controller.stop();
    h.connection.dispose();
  });

  /** Cold start where both the snapshot and `host.status` encounter the desktop still coming up. */
  async function coldStartRace() {
    const h = createPageHarness();
    const fixture = homeControllerFor(h);
    h.connection.setToken(PAGE_TOKEN);
    h.connection.setHostId(PAGE_HOST);
    h.connection.connect("test");
    fixture.controller.start();
    h.open();
    const snapshotId = h.requests("sync.snapshot")[0].id as string;
    const statusId = h.requests("host.status")[0].id as string;
    assert.ok(snapshotId, "cold start must ask for an authoritative snapshot");
    assert.ok(statusId, "going online must refresh host status");
    return { ...fixture, snapshotId, statusId };
  }

  test("a late host_offline cannot overwrite a valid same-host online snapshot", async () => {
    const { h, snapshotId, statusId, renders } = await coldStartRace();

    // The retried snapshot proves the same target host online first.
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, snapshotId, snapshotPayload(PAGE_HOST, 7, { conversations: [] }))
    );
    await settle();
    // The Relay's earlier rejection for `host.status` lands afterwards. Ordering alone cannot
    // say whether that verdict predates the snapshot, so it is kept and confirmed exactly once.
    h.hub.deliver(requestErrorFrame(statusId, "host_offline", PAGE_HOST));
    await settle();

    const confirmations = h.requests("host.status");
    assert.equal(confirmations.length, 2, "the conflict must trigger exactly one confirming read");
    assert.notEqual(renders.last().hostStatusError, null, "the offline verdict is kept while confirming");
    assert.equal(renders.last().hostTone, "warn", "an unconfirmed offline verdict is not shown as online");

    // The confirming read proves the host stayed online; that online answer clears the error.
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, confirmations[1].id as string, onlineHostStatus())
    );
    await settle();

    assert.equal(h.stores.host.getState().host?.online, true);
    assert.equal(renders.last().hostTone, "ok");
    assert.equal(renders.last().hostStatusError, null);
    assert.equal(h.requests("host.status").length, 2, "a successful confirmation starts no further read");
  });

  test("a host_offline that races with an online snapshot is kept when the confirmation is still offline", async () => {
    const { h, snapshotId, statusId, renders } = await coldStartRace();

    // The snapshot is stale: the desktop disconnected after it was produced and before the
    // in-flight `host.status` could answer.
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, snapshotId, snapshotPayload(PAGE_HOST, 7, { conversations: [] }))
    );
    await settle();
    h.hub.deliver(requestErrorFrame(statusId, "host_offline", PAGE_HOST));
    await settle();

    const confirmations = h.requests("host.status");
    assert.equal(confirmations.length, 2, "the conflict must be confirmed exactly once");
    assert.notEqual(renders.last().hostStatusError, null);

    // The confirming read reports the same real offline state. It is final: no more reads.
    h.hub.deliver(requestErrorFrame(confirmations[1].id as string, "host_offline", PAGE_HOST));
    await settle();

    assert.equal(h.stores.host.getState().host?.online, true, "the mirror still holds the stale snapshot");
    assert.notEqual(renders.last().hostStatusError, null, "the confirmed offline verdict is kept");
    assert.equal(renders.last().hostTone, "warn", "the confirmed offline verdict must not be shown online");
    assert.match(renders.last().hostSubtitle, /离线/, "Home derives the offline label without touching the store");
    assert.equal(h.requests("host.status").length, 2, "a second offline must not start a confirmation loop");
  });

  test("a timed-out confirmation keeps the known offline verdict instead of reviving the old snapshot", async () => {
    const { h, controller, snapshotId, statusId, renders } = await coldStartRace();

    // The same-host online snapshot lands first, then the Relay's earlier `host_offline`.
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, snapshotId, snapshotPayload(PAGE_HOST, 7, { conversations: [] }))
    );
    await settle();
    h.hub.deliver(requestErrorFrame(statusId, "host_offline", PAGE_HOST));
    await settle();

    const confirmations = h.requests("host.status");
    assert.equal(confirmations.length, 2, "the conflict must be confirmed exactly once");

    // The single confirmation times out. A timeout is not evidence of being online: it must not
    // replace the offline verdict, nor let the old online snapshot paint the card as healthy.
    h.hub.deliver(requestErrorFrame(confirmations[1].id as string, "rpc_timeout", PAGE_HOST));
    await settle();

    assert.equal(h.requests("host.status").length, 2, "a timeout must not start another read");
    assert.equal(h.stores.host.getState().host?.online, true, "the mirror still holds the stale snapshot");
    assert.notEqual(renders.last().hostStatusError, null, "the timeout did not erase the offline verdict");
    assert.equal(renders.last().hostTone, "warn", "the known offline verdict must not be shown online");
    assert.match(renders.last().hostSubtitle, /离线/, "Home still derives the offline label");

    controller.reloadStatus();
    const manualRead = h.requests("host.status").at(-1);
    assert.ok(manualRead);
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, manualRead.id as string, { online: true }));
    await settle();
    assert.equal(h.requests("host.status").length, 3, "only the explicit refresh adds a read");
    assert.notEqual(renders.last().hostStatusError, null, "an unusable status result cannot clear the verdict");
    assert.equal(renders.last().hostTone, "warn");

    // Only a genuinely later accepted online snapshot clears the verdict; the one that existed
    // when the offline answer arrived does not.
    h.hub.deliver(snapshotFrame(PAGE_HOST, 8));
    await settle();

    assert.equal(renders.last().hostTone, "ok");
    assert.equal(renders.last().hostStatusError, null);
  });

  test("an online same-host snapshot clears a host_offline recorded before it landed", async () => {
    const { h, snapshotId, statusId, renders } = await coldStartRace();

    h.hub.deliver(requestErrorFrame(statusId, "host_offline", PAGE_HOST));
    await settle();
    assert.notEqual(renders.last().hostStatusError, null, "the genuine offline read is shown");
    assert.equal(h.requests("host.status").length, 1, "no online snapshot has conflicted yet");

    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, snapshotId, snapshotPayload(PAGE_HOST, 7, { conversations: [] }))
    );
    await settle();

    assert.equal(h.stores.host.getState().host?.online, true);
    assert.equal(renders.last().hostTone, "ok");
    assert.equal(renders.last().hostStatusError, null);
  });

  test("a non-offline read failure is kept and never triggers an offline confirmation", async () => {
    const { h, controller, renders } = await homeFixture();
    controller.start();
    await h.pump();
    const before = h.requests("host.status").length;

    controller.refresh();
    const pending = h.unanswered("host.status");
    assert.equal(pending.length, 1);
    h.hub.deliver(requestErrorFrame(pending[0].id as string, "rpc_timeout", PAGE_HOST));
    await settle();

    assert.notEqual(renders.last().hostStatusError, null, "a genuine non-offline failure is kept");
    assert.equal(h.requests("host.status").length, before + 1, "only offline conflicts get a follow-up");
  });

  test("hiding the page during the conflicting read suppresses the confirmation", async () => {
    const { h, controller, snapshotId, statusId, renders } = await coldStartRace();

    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, snapshotId, snapshotPayload(PAGE_HOST, 7, { conversations: [] }))
    );
    await settle();
    controller.stop();
    const afterStop = renders.count();

    h.hub.deliver(requestErrorFrame(statusId, "host_offline", PAGE_HOST));
    await settle();

    assert.equal(h.requests("host.status").length, 1, "an unmounted page must not confirm");
    assert.equal(renders.count(), afterStop, "an unmounted page must not render");
  });

  test("a recorded host verdict is dropped when the target is switched", async () => {
    const { h, statusId, renders } = await coldStartRace();

    h.hub.deliver(requestErrorFrame(statusId, "host_offline", PAGE_HOST));
    await settle();
    assert.notEqual(renders.last().hostStatusError, null);

    h.connection.setHostId(PAGE_HOST_2);
    await settle();

    assert.equal(renders.last().hostStatusError, null, "a verdict for the previous target must not paint the new one");
  });

  test("switching the target during the conflicting read suppresses the confirmation", async () => {
    const { h, snapshotId, statusId, renders } = await coldStartRace();

    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, snapshotId, snapshotPayload(PAGE_HOST, 7, { conversations: [] }))
    );
    await settle();
    h.connection.setHostId(PAGE_HOST_2);
    await settle();
    const statusReads = h.requests("host.status").length;

    h.hub.deliver(requestErrorFrame(statusId, "host_offline", PAGE_HOST));
    await settle();

    assert.equal(h.requests("host.status").length, statusReads, "the previous host's verdict must not confirm");
    assert.equal(renders.last().hostStatusError, null, "the previous host's verdict must not be shown");
  });

  test("openConversations switches to the fixed conversations tab", async () => {
    const { controller, runtime } = await homeFixture();
    controller.start();
    controller.openConversations();
    assert.deepEqual(runtime.tabSwitches, [ROUTES.conversations]);
  });

  test("openSettings switches to settings tab and pending decisions update tabBar badge", async () => {
    const { h, controller, runtime, renders } = await homeFixture();
    controller.start();
    await h.pump();

    assert.equal(renders.last().isIdleReady, true);
    assert.equal(runtime.tabBadges.at(-1)?.index, 0);
    assert.equal(runtime.tabBadges.at(-1)?.count, 0);

    controller.openSettings();
    assert.equal(runtime.tabSwitches.includes(ROUTES.settings), true);
    controller.openComputers();
    assert.deepEqual(runtime.navigations, [ROUTES.computers]);
    assert.equal(runtime.tabSwitches.includes(ROUTES.computers), false);

    h.hub.deliver(
      eventFrame(PAGE_HOST, "permission.requested", 8, {
        decisionId: "d-badge-1",
        kind: "permission",
        runId: "r1",
        conversationId: "c1",
        summary: "Allow edit"
      })
    );
    await settle();
    assert.equal(renders.last().pendingDecisionCount, 1);
    assert.equal(renders.last().hasPendingDecisions, true);
    assert.equal(renders.last().isIdleReady, false);
    assert.equal(runtime.tabBadges.at(-1)?.count, 1);

    h.hub.deliver(
      eventFrame(PAGE_HOST, "permission.resolved", 9, {
        decisionId: "d-badge-1",
        allow: true
      })
    );
    await settle();
    assert.equal(renders.last().hasPendingDecisions, false);
    assert.equal(renders.last().isIdleReady, true);
    assert.equal(runtime.tabBadges.at(-1)?.count, 0);
  });

  test("openPairing and openLogin navigate on top of the stack so back returns cleanly", async () => {
    const { controller, runtime } = await homeFixture();
    controller.start();
    controller.openPairing();
    controller.openLogin();
    assert.deepEqual(runtime.navigations, [ROUTES.pairing, ROUTES.login]);
    assert.deepEqual(runtime.relaunches, []);
  });

  test("refresh reloads host status and stops pull-down refresh", async () => {
    const { h, controller, runtime } = await homeFixture();
    controller.start();
    await h.pump();
    const before = h.requests("host.status").length;

    controller.refresh();
    await h.pump();
    await settle();

    assert.equal(h.requests("host.status").length, before + 1);
    assert.equal(runtime.pullDownStops(), 1);
  });

  test("reconnect asks the transport for a new attempt", async () => {
    const { h, controller } = await homeFixture();
    controller.start();
    await h.pump();
    const socketsBefore = h.hub.tasks.length;

    h.dropSocket();
    controller.reconnect();

    assert.equal(h.hub.tasks.length, socketsBefore + 1, "显式重连必须发起新连接");
  });

  test("reconnect and refresh re-request baseline snapshot when socket is online but unmaterialized", async () => {
    const { h, controller, runtime, renders } = await coldStartRace();
    const snap1 = h.requests("sync.snapshot").at(-1);
    const status1 = h.requests("host.status").at(-1);
    assert.ok(snap1 && status1);
    h.hub.deliver(requestErrorFrame(snap1.id as string, "host_offline", PAGE_HOST));
    h.hub.deliver(requestErrorFrame(status1.id as string, "host_offline", PAGE_HOST));
    await settle();

    const snapsBefore = h.requests("sync.snapshot").length;
    const statusBefore = h.requests("host.status").length;
    controller.reconnect();
    assert.equal(h.requests("sync.snapshot").length, snapsBefore + 1);
    assert.equal(h.requests("host.status").length, statusBefore + 1);

    const snap2 = h.requests("sync.snapshot").at(-1);
    const status2 = h.requests("host.status").at(-1);
    assert.ok(snap2 && status2);
    h.hub.deliver(requestErrorFrame(snap2.id as string, "host_offline", PAGE_HOST));
    h.hub.deliver(requestErrorFrame(status2.id as string, "host_offline", PAGE_HOST));
    await settle();

    controller.refresh();
    assert.equal(h.requests("sync.snapshot").length, snapsBefore + 2);
    const snap3 = h.requests("sync.snapshot").at(-1)!;
    const status3 = h.requests("host.status").at(-1)!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, snap3.id as string, snapshotPayload(PAGE_HOST, 0)));
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, status3.id as string, onlineHostStatus()));
    await settle();

    assert.equal(runtime.pullDownStops(), 1);
    assert.equal(renders.last().hasHost, true);
    assert.equal(renders.last().hostTone, "ok");
    assert.equal(renders.last().hostStatusError, null);
  });

  test("logout clears the credential and relaunches the connect page", async () => {
    const { h, runtime, controller } = await homeFixture();
    controller.start();
    await h.pump();
    assert.equal(h.connection.hasToken(), true);

    controller.logout();
    await settle();

    assert.equal(runtime.relaunches.includes(ROUTES.login), true);
    assert.equal(h.connection.hasToken(), false);
    assert.equal(h.connection.getHostId(), null);
  });

  test("stop() stops all page traffic", async () => {
    const { h, controller, renders } = await homeFixture();
    controller.start();
    await h.pump();
    const before = renders.count();

    controller.stop();
    h.hub.deliver(eventFrame(PAGE_HOST, "conversation.updated", 8, conversationSummary({ title: "x" })));

    assert.equal(renders.count(), before);
  });

  test("listComputers populates owned hosts in WeChat mode, hides them in DEV mode, and switches target", async () => {
    const h = createPageHarness();
    const devSession = createOperatorTokenSession();
    const authApi = createFakeAuthApi();
    const auth = createAuthSession({
      api: authApi,
      environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    const wechatH = createPageHarness({ credential: auth.credential, devSession });
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("home-list", 600, 3_600) });
    await auth.loginWithWeChat();
    wechatH.connection.setHostId("host_1");

    const renders = recorder<HomePageData>();
    const runtime = createRecordingPageRuntime();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    let listCalls = 0;
    const controller = createHomeController({
      connection: wechatH.connection,
      dev: devFor(wechatH),
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: async () => {
        listCalls += 1;
        return {
          ok: true,
          value: {
            hosts: [
              { hostId: "host_1", displayName: "Primary Mac", online: true },
              { hostId: "host_2", displayName: "Studio Mac", online: false }
            ]
          }
        };
      },
      setData: (data) => renders.all.push(data)
    });

    controller.start();
    await settle();
    assert.equal(listCalls, 1);
    assert.equal(renders.last().computers.length, 2);
    assert.equal(renders.last().currentComputerName, "Primary Mac");

    // Switching to another owned computer updates connection target and reconnects.
    assert.equal(controller.selectComputer("unknown_host"), false);
    assert.equal(controller.selectComputer("host_2"), true);
    await settle();
    assert.equal(wechatH.connection.getHostId(), "host_2");
    assert.equal(renders.last().currentComputerName, "Studio Mac");
    assert.ok(wechatH.hub.tasks.length >= 1);
    controller.stop();

    // DEV connection never exposes WeChat computers list.
    const devHome = homeControllerFor(h, {
      listComputers: async () => ({
        ok: true,
        value: { hosts: [{ hostId: "host_1", displayName: "Should Hide", online: true }] }
      })
    });
    devHome.h.connection.setToken(PAGE_TOKEN);
    devHome.h.connection.setHostId(PAGE_HOST);
    devHome.controller.start();
    await settle();
    assert.deepEqual(devHome.renders.last().computers, []);
    assert.equal(devHome.renders.last().currentComputerName, "");
    assert.equal(devHome.controller.selectComputer("host_1"), false);
  });

  test("selectComputer refreshes usage for the newly selected host while online", async () => {
    const devSession = createOperatorTokenSession();
    const authApi = createFakeAuthApi();
    const auth = createAuthSession({
      api: authApi,
      environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    const wechatH = createPageHarness({ credential: auth.credential, devSession });
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("home-switch-usage", 600, 3_600) });
    await auth.loginWithWeChat();
    wechatH.connection.setHostId("host_1");
    wechatH.connection.connect("test");
    wechatH.open();
    const snap1 = wechatH.unanswered("sync.snapshot").at(-1)!;
    wechatH.hub.deliver(rpcResponseFrame("host_1", snap1.id as string, snapshotPayload("host_1", 0)));
    await settle();

    const renders = recorder<HomePageData>();
    const runtime = createRecordingPageRuntime();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const controller = createHomeController({
      connection: wechatH.connection,
      dev: devFor(wechatH),
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      loadUsage: true,
      listComputers: async () => ({
        ok: true,
        value: {
          hosts: [
            { hostId: "host_1", displayName: "Primary Mac", online: true },
            { hostId: "host_2", displayName: "Studio Mac", online: true }
          ]
        }
      }),
      setData: (data) => renders.all.push(data)
    });

    controller.start();
    await settle();
    const usage1 = wechatH.unanswered("usage.summary").find((req) => req.hostId === "host_1");
    assert.ok(usage1, "initial host should request usage.summary");
    wechatH.hub.deliver(
      rpcResponseFrame("host_1", usage1.id as string, {
        fetchedAt: ISOTIME,
        providers: [
          {
            provider: "codex",
            status: "ok",
            agentIds: ["cli-codex-acp"],
            windows: [{ windowSeconds: 18_000, leftPercent: 85 }]
          }
        ]
      })
    );
    await settle();
    assert.equal(renders.last().usage.providers[0]?.summary?.leftText, "剩余 85%");
    assert.equal(renders.last().usage.providers[0]?.expanded, false);
    controller.toggleUsageProvider("codex");
    assert.equal(renders.last().usage.providers[0]?.expanded, true);
    controller.toggleUsageProvider("codex");
    assert.equal(renders.last().usage.providers[0]?.expanded, false);
    controller.toggleUsageProvider("codex");

    assert.equal(controller.selectComputer("host_2"), true);
    const snap2 = wechatH.unanswered("sync.snapshot").find((req) => req.hostId === "host_2");
    assert.ok(snap2);
    wechatH.hub.deliver(rpcResponseFrame("host_2", snap2.id as string, snapshotPayload("host_2", 0)));
    const usage2 = wechatH.unanswered("usage.summary").find((req) => req.hostId === "host_2");
    assert.ok(usage2, "switching computers while online must request usage.summary for the new host");
    wechatH.hub.deliver(
      rpcResponseFrame("host_2", usage2.id as string, {
        fetchedAt: ISOTIME,
        providers: [
          {
            provider: "codex",
            status: "ok",
            agentIds: ["cli-codex-acp"],
            windows: [{ windowSeconds: 18_000, leftPercent: 42 }]
          }
        ]
      })
    );
    await settle();
    assert.equal(wechatH.hub.tasks.length, 1);
    assert.equal(renders.last().usage.providers[0]?.summary?.leftText, "剩余 42%");
    assert.equal(renders.last().usage.providers[0]?.expanded, false);
    controller.stop();
  });

  test("live host.status.changed event updates currentComputerName and computers list on reconnect", async () => {
    const devSession = createOperatorTokenSession();
    const authApi = createFakeAuthApi();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment: env,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    const wechatH = createPageHarness({ credential: auth.credential, devSession });
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("home-rename", 600, 3_600) });
    await auth.loginWithWeChat();
    wechatH.connection.setHostId("host_1");

    const renders = recorder<HomePageData>();
    const runtime = createRecordingPageRuntime();
    const controller = createHomeController({
      connection: wechatH.connection,
      dev: devFor(wechatH),
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: async () => ({
        ok: true,
        value: {
          hosts: [
            { hostId: "host_1", displayName: "Primary Mac", online: true },
            { hostId: "host_2", displayName: "Studio Mac", online: false }
          ]
        }
      }),
      setData: (data) => renders.all.push(data)
    });

    controller.start();
    wechatH.connection.connect("test");
    wechatH.open();
    await settle();

    const snap1 = wechatH.unanswered("sync.snapshot").find((req) => req.hostId === "host_1");
    assert.ok(snap1);
    wechatH.hub.deliver(
      rpcResponseFrame("host_1", snap1.id as string, {
        ...snapshotPayload("host_1", 0),
        host: {
          hostId: "host_1",
          displayName: "Primary Mac",
          online: true,
          appVersion: "0.11.5",
          protocolVersion: 1,
          remoteEnabled: true,
          activeRunCount: 0,
          pendingDecisionCount: 0,
          activeTerminalCount: 0,
          serverTime: "2026-09-14T10:00:00.000Z"
        }
      })
    );
    await settle();
    assert.equal(renders.last().currentComputerName, "Primary Mac");
    assert.equal(renders.last().computers[0]?.displayName, "Primary Mac");

    // Reconnected desktop sends seq: 0 host.status.changed (duplicate seq vs baseSeq=0) with newer serverTime.
    wechatH.hub.deliver(
      eventFrame("host_1", "host.status.changed", 0, {
        hostId: "host_1",
        displayName: "mac-book-dev",
        online: true,
        appVersion: "0.11.5",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: 0,
        pendingDecisionCount: 0,
        activeTerminalCount: 0,
        serverTime: "2026-09-14T10:01:00.000Z"
      })
    );
    await settle();

    assert.equal(renders.last().currentComputerName, "mac-book-dev");
    assert.equal(renders.last().computers[0]?.displayName, "mac-book-dev");
    assert.equal(renders.last().computers[1]?.displayName, "Studio Mac");
    controller.stop();
  });

  test("openTaskConversation navigates only when an active task carries a conversationId", async () => {
    const { h, controller, runtime, renders } = await homeFixture();
    controller.start();
    await h.pump();

    h.hub.deliver(
      eventFrame(PAGE_HOST, "task.updated", 8, {
        taskId: "task-unlinked",
        title: "Standalone task",
        status: "running",
        updatedAt: ISOTIME
      })
    );
    h.hub.deliver(
      eventFrame(PAGE_HOST, "task.updated", 9, {
        taskId: "task-linked",
        title: "Linked task",
        status: "running",
        conversationId: "c-task-1",
        updatedAt: ISOTIME
      })
    );
    await settle();

    assert.equal(renders.last().activeTasks.length, 2);
    controller.openTaskConversation("task-unlinked");
    controller.openTaskConversation("unknown-task");
    assert.deepEqual(runtime.navigations, []);

    controller.openTaskConversation("task-linked");
    assert.deepEqual(runtime.navigations, [chatRoute("c-task-1")]);
  });

  test("opens decision conversation, scrolls KPI targets only when populated, hides idle on offline host, and slims render data", async () => {
    const { h, controller, runtime, renders } = await homeFixture();
    controller.start();
    await h.pump();

    // Idle online host starts ready; KPI focus calls do nothing when empty.
    assert.equal(renders.last().isIdleReady, true);
    controller.focusActiveRuns();
    controller.focusPendingDecisions();
    assert.deepEqual(runtime.scrolledSelectors, []);

    // Offline host snapshot must not report idle ready.
    h.hub.deliver(
      eventFrame(PAGE_HOST, "host.status.changed", 8, {
        hostId: PAGE_HOST,
        displayName: "FreeBuddy 主机",
        online: false,
        appVersion: "0.9.10",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: 0,
        pendingDecisionCount: 0,
        activeTerminalCount: 0,
        serverTime: "2026-09-14T10:00:10.000Z"
      })
    );
    await settle();
    assert.equal(renders.last().hostTone, "warn");
    assert.equal(renders.last().isIdleReady, false);

    // Bring host back online, then add a run + decision to verify navigation, unread clearing, and KPI scrolling.
    h.hub.deliver(
      eventFrame(PAGE_HOST, "host.status.changed", 9, {
        hostId: PAGE_HOST,
        displayName: "FreeBuddy 主机",
        online: true,
        appVersion: "0.9.10",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: 1,
        pendingDecisionCount: 1,
        activeTerminalCount: 0,
        serverTime: "2026-09-14T10:00:15.000Z"
      })
    );
    h.stores.conversations.markUnread("c-dec-1", "message", ISOTIME);
    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.started", 10, {
        runId: "run-kpi-1",
        conversationId: "c-run-1",
        agentId: "agent-1",
        startedAt: ISOTIME
      })
    );
    h.hub.deliver(
      eventFrame(PAGE_HOST, "permission.requested", 11, {
        decisionId: "dec-nav-1",
        kind: "permission",
        runId: "run-kpi-1",
        conversationId: "c-dec-1",
        summary: "Allow running git status in workspace"
      })
    );
    await settle();

    controller.focusActiveRuns();
    controller.focusPendingDecisions();
    assert.deepEqual(runtime.scrolledSelectors, ["#home-runs", "#home-decisions"]);

    controller.openDecisionConversation("forged-decision");
    assert.deepEqual(runtime.navigations, []);

    controller.openDecisionConversation("dec-nav-1");
    assert.deepEqual(runtime.navigations, [chatRoute("c-dec-1")]);
    assert.equal(Object.prototype.hasOwnProperty.call(h.stores.conversations.getState().unreadConversations ?? {}, "c-dec-1"), false);

    // pickHomeRenderData strips unrendered fields while preserving rendered fields.
    const slim = pickHomeRenderData(renders.last()) as unknown as Record<string, unknown>;
    for (const unusedKey of [
      "environment",
      "hostSubtitle",
      "metrics",
      "projects",
      "credentialNotice",
      "isDevConnection",
      "canRevokeHost",
      "revokeInFlight",
      "revokeNotice",
      "revokeError"
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(slim, unusedKey), false, `HomeRenderData 不应包含 ${unusedKey}`);
    }
    assert.equal(slim.computersLoading, renders.last().computersLoading);
    assert.equal(slim.computersError, renders.last().computersError);
    assert.equal(Object.prototype.hasOwnProperty.call(slim, "hostTitle"), true);
    assert.equal(Object.prototype.hasOwnProperty.call(slim, "usage"), true);
    assert.equal(Object.prototype.hasOwnProperty.call(slim, "pendingDecisions"), true);
  });
});

describe("home page device navigation", () => {
  interface HomeAdapter {
    data: {
      showComputers: boolean;
      showInstallGuide: boolean;
      computers: Array<{ hostId: string; displayName: string; online: boolean }>;
      headerInsets: { top: number; height: number; right: number };
    };
    controller: {
      selectComputer(hostId: unknown): boolean;
      openPairing(): void;
      stop(): void;
    } | null;
    unsubscribeTheme: (() => void) | null;
    setData(patch: Partial<HomeAdapter["data"]>): void;
    onToggleComputers(): void;
    onCloseComputers(): void;
    onComputerSheetTap(): void;
    onSelectComputer(event: { currentTarget: { dataset: { id: string } } }): void;
    onHide(): void;
    onResize(): void;
  }

  let definition: HomeAdapter;
  before(async () => {
    const host = globalThis as unknown as { Page?: (options: HomeAdapter) => void };
    const previous = host.Page;
    host.Page = (options) => { definition = options; };
    try {
      await import("../miniprogram/pages/home/home");
    } finally {
      if (previous) host.Page = previous;
      else delete host.Page;
    }
  });

  function createPage(): HomeAdapter {
    const data = { ...definition.data, computers: [] };
    return {
      ...definition,
      data,
      controller: null,
      unsubscribeTheme: null,
      setData(patch) { Object.assign(data, patch); }
    };
  }

  test("a single computer still opens the selector, which can be dismissed", () => {
    const page = createPage();
    page.data.computers = [{ hostId: "host_1", displayName: "Mac", online: true }];
    page.onToggleComputers();
    assert.equal(page.data.showComputers, true);
    page.onComputerSheetTap();
    assert.equal(page.data.showComputers, true);
    page.onCloseComputers();
    assert.equal(page.data.showComputers, false);
    page.onToggleComputers();
    page.onToggleComputers();
    assert.equal(page.data.showComputers, false);
  });

  test("an unbound computer opens pairing only after the list is confirmed empty", () => {
    const page = createPage();
    let pairingCalls = 0;
    page.controller = { selectComputer: () => false, openPairing: () => { pairingCalls++; }, stop() {} };
    page.data.showInstallGuide = true;
    page.onToggleComputers();
    assert.equal(pairingCalls, 1);
    assert.equal(page.data.showComputers, false);
    page.data.showInstallGuide = false;
    page.onToggleComputers();
    assert.equal(pairingCalls, 1);
    assert.equal(page.data.showComputers, true);
  });

  test("a successful selection closes the panel, an invalid selection leaves it open", () => {
    const page = createPage();
    page.controller = { selectComputer: (hostId) => hostId === "host_2", openPairing() {}, stop() {} };
    page.onToggleComputers();
    page.onSelectComputer({ currentTarget: { dataset: { id: "unknown" } } });
    assert.equal(page.data.showComputers, true);
    page.onSelectComputer({ currentTarget: { dataset: { id: "host_2" } } });
    assert.equal(page.data.showComputers, false);
  });

  test("leaving the page closes the panel and stops subscriptions", () => {
    const page = createPage();
    let stopped = 0;
    let unsubscribed = 0;
    page.controller = { selectComputer: () => false, openPairing() {}, stop() { stopped++; } };
    page.unsubscribeTheme = () => { unsubscribed++; };
    page.onToggleComputers();
    page.onHide();
    assert.equal(page.data.showComputers, false);
    assert.equal(stopped, 1);
    assert.equal(unsubscribed, 1);
    assert.equal(page.unsubscribeTheme, null);
  });

  test("the header reserves the status bar and capsule and refreshes after resizing", () => {
    const host = globalThis as unknown as { wx?: unknown };
    const previous = host.wx;
    const page = createPage();
    try {
      host.wx = {
        getWindowInfo: () => ({ statusBarHeight: 47, windowWidth: 390 }),
        getMenuButtonBoundingClientRect: () => ({ top: 51, left: 286, height: 32 })
      };
      page.onResize();
      assert.deepEqual(page.data.headerInsets, { top: 47, height: 44, right: 112 });
      host.wx = { getSystemInfoSync: () => ({ statusBarHeight: 24, windowWidth: 375 }) };
      page.onResize();
      assert.deepEqual(page.data.headerInsets, { top: 24, height: 44, right: 104 });
      host.wx = {
        getWindowInfo: () => ({ statusBarHeight: 24, windowWidth: 375 }),
        getMenuButtonBoundingClientRect: () => ({ top: 0, left: 0, height: 0 })
      };
      page.onResize();
      assert.deepEqual(page.data.headerInsets, { top: 24, height: 44, right: 104 });
    } finally {
      if (previous) host.wx = previous;
      else delete host.wx;
    }
  });
});

describe("conversations page controller", () => {
  function conversationsFixture(h: PageHarness, listComputers?: ConversationsControllerOptions["listComputers"]) {
    const runtime = createRecordingPageRuntime();
    const renders = recorder<ConversationsPageData>();
    const controller = createConversationsController({
      connection: h.connection,
      runtime,
      listComputers,
      setData: (data) => renders.all.push(data)
    });
    return { runtime, controller, renders };
  }

  test("start loads the first bounded page and keeps the cursor", async () => {
    const h = await connectedConversations();
    h.responders["conversation.list"] = () => ({
      items: [conversationSummary({ conversationId: "c1", title: "Alpha" })],
      nextCursor: "page-2"
    });
    const { controller, renders } = conversationsFixture(h);

    controller.start();
    await h.pump();

    const data = renders.last();
    assert.equal(data.items.length, 1);
    assert.equal(data.hasMore, true);
    assert.equal(data.loadMoreEnabled, true);
    assert.equal(data.loading, false);
    assert.equal(paramsOf(h.requests("conversation.list")[0]).limit, 50);
  });

  test("loadMore follows the cursor and merges the second page", async () => {
    const h = await connectedConversations();
    h.responders["conversation.list"] = (params) =>
      params.cursor === "page-2"
        ? { items: [conversationSummary({ conversationId: "c2", title: "Beta" })], nextCursor: null }
        : { items: [conversationSummary({ conversationId: "c1", title: "Alpha" })], nextCursor: "page-2" };
    const { controller, renders } = conversationsFixture(h);

    controller.start();
    await h.pump();
    controller.loadMore();
    await h.pump();

    const requests = h.requests("conversation.list");
    assert.equal(requests.length, 2);
    assert.equal(paramsOf(requests[1]).cursor, "page-2");
    assert.deepEqual(
      renders.last().items.map((item) => item.id),
      ["c1", "c2"]
    );
    assert.equal(renders.last().hasMore, false);
  });

  test("loadMore is refused while the host is unreachable", async () => {
    const h = await connectedConversations();
    h.responders["conversation.list"] = () => ({
      items: [conversationSummary({ conversationId: "c1" })],
      nextCursor: "page-2"
    });
    const { controller, renders } = conversationsFixture(h);
    controller.start();
    await h.pump();
    const before = h.requests("conversation.list").length;

    h.dropSocket();
    controller.loadMore();
    await settle();

    assert.equal(h.requests("conversation.list").length, before, "离线时不得发起分页请求");
    assert.equal(renders.last().loadMoreEnabled, false);
    assert.match(renders.last().emptyMessage, /离线|主机/);
  });

  test("refresh stops the pull-down spinner", async () => {
    const h = await connectedConversations();
    h.responders["conversation.list"] = () => ({ items: [], nextCursor: null });
    const { controller, runtime } = conversationsFixture(h);
    controller.start();
    await h.pump();

    controller.refresh();
    await h.pump();
    await settle();

    assert.equal(runtime.pullDownStops(), 1);
  });

  test("openConversation navigates with an encoded id", async () => {
    const h = await connectedConversations();
    const { controller, runtime } = conversationsFixture(h);
    controller.start();
    await h.pump();

    controller.openConversation("");
    assert.equal(runtime.navigations.length, 0, "空 id 不得导航");
    controller.openConversation("c/1 a");
    assert.deepEqual(runtime.navigations, [chatRoute("c/1 a")]);
  });

  test("taps during a chat transition push only one page until the list is shown again", async () => {
    const h = await connectedConversations();
    const { controller, runtime } = conversationsFixture(h);
    controller.start();
    await h.pump();
    h.stores.runs.onRunStarted({ runId: "r1", conversationId: "c1" });
    controller.openConversation("c1");
    await settle();
    controller.openConversation("c1");
    controller.openConversation("c1");
    controller.openConversation("c2");
    controller.stop();
    controller.openConversation("c1");
    assert.deepEqual(runtime.navigations, [chatRoute("c1")]);

    controller.start();
    controller.openConversation("c1");
    assert.deepEqual(runtime.navigations, [chatRoute("c1"), chatRoute("c1")]);
    controller.stop();
  });

  test("streaming advances the cursor without redrawing the list until a row changes", async () => {
    const h = await connectedConversations();
    h.responders["conversation.list"] = () => ({
      items: [conversationSummary({ conversationId: "c1" })], nextCursor: null
    });
    const { controller, renders } = conversationsFixture(h);
    controller.start();
    await h.pump();
    const run = { runId: "r1", conversationId: "c1" };
    h.hub.deliver(eventFrame(PAGE_HOST, "run.started", 8, run));
    assert.equal(renders.last().items[0].isRunning, true);
    const before = renders.count();
    for (let index = 0; index < 20; index++) {
      h.hub.deliver(eventFrame(PAGE_HOST, "run.stream", 9 + index, {
        ...run, index, item: { kind: "text", role: "assistant", content: "Hi", append: true }
      }));
    }
    await settle();
    assert.equal(h.stores.connection.getState().resumeFrom, 28);
    assert.equal(h.stores.runs.latestRunForConversation("c1")?.lastIndex, 19);
    assert.equal(renders.count(), before);
    h.hub.deliver(eventFrame(PAGE_HOST, "permission.requested", 29, {
      ...run, decisionId: "d1", kind: "permission", summary: "Allow?"
    }));
    assert.equal(renders.last().items[0].hasPendingDecision, true);
    h.hub.deliver(eventFrame(PAGE_HOST, "run.finished", 30, run));
    assert.equal(renders.last().items[0].isRunning, false);
    controller.stop();
  });

  test("failed chat pushes clear the opening indicator, keep unread state and allow immediate retry", async () => {
    const h = await connectedConversations();
    const pushes: Parameters<WxPageLike["navigateTo"]>[0][] = [];
    const indicators: string[] = [];
    const toasts: string[] = [];
    const runtime = createWechatPageRuntime({
      navigateTo(options) {
        pushes.push(options);
        if (pushes.length === 2) throw new Error("native navigation unavailable");
      },
      showToast: ({ title }) => toasts.push(title),
      navigateBack() {},
      reLaunch() {},
      switchTab() {},
      stopPullDownRefresh() {},
      showModal() {}
    });
    const controller = createConversationsController({
      connection: h.connection, runtime, setData() {},
      setOpeningConversation: (id) => indicators.push(id)
    });
    controller.start();
    await h.pump();
    h.stores.conversations.markUnread("c1", "message", ISOTIME);
    controller.openConversation("c1");
    controller.openConversation("c2");
    assert.deepEqual(indicators, ["c1"]);
    pushes[0].fail?.({ errMsg: "navigateTo:fail" });
    controller.openConversation("c1");
    assert.deepEqual(indicators, ["c1", "", "c1", ""]);
    assert.ok(h.stores.conversations.getState().unreadConversations?.c1);
    controller.openConversation("c1");
    controller.stop();
    controller.start();
    controller.openConversation("c2");
    pushes[2].fail?.({ errMsg: "late failure" });
    controller.openConversation("c2");
    assert.equal(indicators.at(-1), "c2");
    assert.equal(toasts.length, 2);
    assert.deepEqual(pushes.map(({ url }) => url), ["c1", "c1", "c1", "c2"].map((id) => chatRoute(id)));
    controller.stop();
  });

  test("onAgentAvatarError hides a broken remote avatar and falls back cleanly", async () => {
    const h = await connectedConversations();
    h.responders["conversation.list"] = () => ({
      items: [conversationSummary({ conversationId: "c1", title: "Remote avatar" })],
      nextCursor: null,
      conversationAgents: {
        c1: { name: "Custom Agent", iconKey: "custom-remote-icon" }
      }
    });
    const { controller, renders } = conversationsFixture(h);
    controller.start();
    await h.pump();

    assert.match(renders.last().items[0].agent.iconSrc, /custom-remote-icon\.webp$/);
    controller.onAgentAvatarError("custom-remote-icon");
    assert.equal(renders.last().items[0].agent.iconSrc, "");
  });

  test("a page that resolves after unmount never writes to the dead page", async () => {
    const h = await connectedConversations();
    const { controller, renders } = conversationsFixture(h);
    controller.start();
    const outstanding = h.unanswered("conversation.list");
    assert.equal(outstanding.length, 1);

    controller.stop();
    const before = renders.count();

    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, outstanding[0].id as string, {
        items: [conversationSummary({ conversationId: "late", title: "Late" })],
        nextCursor: null
      })
    );
    await settle();

    assert.equal(renders.count(), before, "卸载后晚到的分页不得写页面");
    // The App still owns the cache, which is what makes a re-open cheap.
    assert.deepEqual(
      h.stores.conversations.getState().items.map((item) => item.conversationId),
      ["late"]
    );
  });

  test("a page for the previous host is dropped after a host switch", async () => {
    const h = await connectedConversations();
    const { controller, renders } = conversationsFixture(h);
    controller.start();
    const outstanding = h.unanswered("conversation.list");
    assert.equal(outstanding.length, 1);

    h.connection.setHostId(PAGE_HOST_2);
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, outstanding[0].id as string, {
        items: [conversationSummary({ conversationId: "other-host" })],
        nextCursor: null
      })
    );
    await settle();

    assert.equal(h.stores.conversations.getState().items.length, 0, "上一台主机的分页必须丢弃");
    assert.ok(!renders.all.some((data) => data.items.some((item) => item.id === "other-host")));
  });

  test("a reconnect re-reads the list", async () => {
    const h = await connectedConversations();
    h.responders["conversation.list"] = () => ({
      items: [conversationSummary({ conversationId: "c1" })],
      nextCursor: null
    });
    const { controller } = conversationsFixture(h);
    controller.start();
    await h.pump();
    assert.equal(h.requests("conversation.list").length, 1);

    h.dropSocket();
    h.advance(5_000);
    assert.equal(h.hub.tasks.length, 2, "断线后必须重连");
    h.open();
    await h.pump();

    assert.equal(h.requests("conversation.list").length, 1, "新连接上重新读取一次");
  });

  test("recovers conversations, projects, and computer status automatically when baseline snapshot arrives after initial host_offline", async () => {
    const h = createPageHarness();
    h.connection.setToken(PAGE_TOKEN);
    h.connection.setHostId(PAGE_HOST);
    h.connection.connect("test");

    let listCalls = 0;
    let hostOnline = false;
    const { controller, renders } = conversationsFixture(h, async () => {
      listCalls += 1;
      return {
        ok: true,
        value: { hosts: [{ hostId: PAGE_HOST, displayName: "Desktop", online: hostOnline }] }
      };
    });

    controller.start();
    h.open();
    await settle();

    const snap1 = h.requests("sync.snapshot").at(-1);
    const conv1 = h.requests("conversation.list").at(-1);
    const proj1 = h.requests("project.list").at(-1);
    assert.ok(snap1 && conv1 && proj1);
    h.hub.deliver(requestErrorFrame(snap1.id as string, "host_offline", PAGE_HOST));
    h.hub.deliver(requestErrorFrame(conv1.id as string, "host_offline", PAGE_HOST));
    h.hub.deliver(requestErrorFrame(proj1.id as string, "host_offline", PAGE_HOST));
    await settle();
    assert.match(renders.last().error ?? "", /主机离线/);

    hostOnline = true;
    h.advance(250);
    const snaps = h.requests("sync.snapshot");
    assert.equal(snaps.length, 2);
    const snap2 = snaps.at(-1)!;
    h.hub.deliver(
      rpcResponseFrame(
        PAGE_HOST,
        snap2.id as string,
        snapshotPayload(PAGE_HOST, 0, {
          projects: [{ projectId: "p1", name: "Proj 1", updatedAt: ISOTIME }],
          conversations: [conversationSummary({ conversationId: "c1", projectId: "p1", title: "Alpha" })]
        })
      )
    );
    await settle();

    const convRequests = h.requests("conversation.list");
    const projRequests = h.requests("project.list");
    assert.equal(convRequests.length, 2, "recovering snapshot must re-read conversation.list");
    assert.equal(projRequests.length, 2, "recovering snapshot must re-read project.list");
    const conv2 = convRequests.at(-1)!;
    const proj2 = projRequests.at(-1)!;
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, conv2.id as string, {
        items: [conversationSummary({ conversationId: "c1", projectId: "p1", title: "Alpha" })],
        nextCursor: null
      })
    );
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, proj2.id as string, {
        items: [{ projectId: "p1", name: "Proj 1", updatedAt: ISOTIME }],
        nextCursor: null
      })
    );
    await settle();

    assert.equal(listCalls, 2);
    assert.equal(renders.last().error, null);
    assert.equal(renders.last().hostOnline, true);
    assert.equal(renders.last().items.length, 1);
  });

  test("supports project toggle, showAllInProject, loadMoreInProject, showAll toggles, reconnect, and host reset", async () => {
    const h = await connectedConversations();
    const projectA = { projectId: "p-a", name: "Alpha Project", updatedAt: "2026-09-14T10:00:00.000Z" };
    const projectB = { projectId: "p-b", name: "Beta Project", updatedAt: "2026-09-14T09:00:00.000Z" };
    const extraProjects = Array.from({ length: 6 }, (_, index) => ({
      projectId: `p-extra-${index}`,
      name: `Extra ${index}`,
      updatedAt: "2026-09-14T08:00:00.000Z"
    }));
    h.responders["project.list"] = () => ({
      items: [projectA, projectB, ...extraProjects],
      nextCursor: null
    });
    h.responders["conversation.list"] = (params) => {
      if (params.projectId === "p-b") {
        return {
          items: [
            conversationSummary({
              conversationId: "c-b-extra",
              projectId: "p-b",
              title: "Loaded project B row",
              updatedAt: "2026-09-14T08:30:00.000Z"
            })
          ],
          nextCursor: null
        };
      }
      return {
        items: [
          ...Array.from({ length: 6 }, (_, idx) =>
            conversationSummary({
              conversationId: `c-a-${idx}`,
              projectId: "p-a",
              title: `A ${idx}`,
              updatedAt: new Date(Date.parse("2026-09-14T10:00:00.000Z") - idx * 60_000).toISOString()
            })
          ),
          conversationSummary({
            conversationId: "c-b-1",
            projectId: "p-b",
            title: "B 1",
            updatedAt: "2026-09-14T09:00:00.000Z"
          }),
          ...Array.from({ length: 10 }, (_, idx) =>
            conversationSummary({
              conversationId: `c-recent-${idx}`,
              title: `Recent ${idx}`,
              updatedAt: new Date(Date.parse("2026-09-14T07:00:00.000Z") - idx * 60_000).toISOString()
            })
          )
        ],
        nextCursor: "global-page-2"
      };
    };

    const { controller, renders } = conversationsFixture(h);
    controller.start();
    await h.pump();

    assert.equal(renders.last().projectGroups.length, 8);
    assert.equal(renders.last().projectGroups[0].expanded, true);
    assert.equal(renders.last().projectGroups[0].hiddenCount, 1);
    assert.equal(renders.last().hiddenProjectCount, 2);
    assert.equal(renders.last().hiddenRecentCount, 2);

    controller.toggleProject("p-a");
    assert.equal(renders.last().projectGroups[0].expanded, false);
    controller.toggleProject("p-a");
    assert.equal(renders.last().projectGroups[0].expanded, true);

    controller.showAllInProject("p-a");
    assert.equal(renders.last().projectGroups[0].hiddenCount, 0);
    assert.equal(renders.last().projectGroups[0].visibleItems.length, 6);

    controller.toggleProject("p-b");
    assert.equal(renders.last().projectGroups[1].expanded, true);
    assert.equal(renders.last().projectGroups[1].canLoadMore, true);

    controller.loadMoreInProject("p-b");
    await h.pump();

    const pB = renders.last().projectGroups.find((g) => g.projectId === "p-b");
    assert.ok(pB);
    assert.equal(pB.totalCount, 2);
    assert.equal(pB.canLoadMore, false);
    assert.equal(renders.last().cursor, "global-page-2", "project load more must keep global cursor");

    controller.toggleShowAllProjects();
    assert.equal(renders.last().hiddenProjectCount, 0);
    controller.toggleShowAllRecent();
    assert.equal(renders.last().hiddenRecentCount, 0);

    h.dropSocket();
    assert.equal(renders.last().banner.canReconnect, true);
    controller.reconnect();
    assert.equal(h.hub.tasks.length, 2);
    h.open();
    await h.pump();

    h.connection.setHostId(PAGE_HOST_2);
    await h.pump();
    assert.equal(renders.last().showAllProjects, false);
    assert.equal(renders.last().showAllRecent, false);
  });

  test("new chat keeps this computer's choices during a timeout and preserves selections by ID on recovery", async () => {
    const h = createPageHarness({ canWrite: () => true });
    const projects = Array.from({ length: 18 }, (_, i) => ({
      projectId: "p-" + i, name: "Project " + i, updatedAt: ISOTIME
    }));
    const agents = [
      { agentId: "a1", name: "Agent 1", available: true },
      { agentId: "off", name: "Disabled", available: false },
      { agentId: "a2", name: "Agent 2", available: true }
    ];
    h.responders["sync.snapshot"] = () => snapshotPayload(PAGE_HOST, 7, { projects, agents });
    h.responders["project.list"] = () => ({ items: projects, nextCursor: null });
    await h.boot();
    const { controller, renders } = conversationsFixture(h);
    controller.start();
    await h.pump();
    controller.openCreate("p-3");
    controller.setCreateTitle("未提交");
    for (const method of ["project.list", "agent.list"]) {
      h.hub.deliver(requestErrorFrame(h.requests(method).at(-1)!.id as string, "rpc_timeout", PAGE_HOST));
    }
    await settle();
    const cached = renders.last().createForm!;
    assert.equal(renders.last().hostOnline, false);
    assert.match(cached.agents.error, /请求超时.*上次同步/);
    assert.equal(cached.projects.items.length, 18);
    assert.equal(cached.projectIndex, 3);
    assert.deepEqual(cached.agentNames, ["选择 Agent", "Agent 1", "Agent 2"]);
    controller.selectChoice("agents", "2");
    assert.equal(renders.last().canSubmitCreate, true);
    h.responders["project.list"] = () => ({ items: projects.slice().reverse(), nextCursor: null });
    h.responders["agent.list"] = () => ({ items: agents.slice().reverse(), nextCursor: null });
    h.hub.deliver(snapshotFrame(PAGE_HOST, 8, { projects, agents }));
    await h.pump();
    const updated = renders.last().createForm!;
    assert.equal(renders.last().hostOnline, true);
    assert.equal(h.requests("agent.list").length, 2);
    assert.equal(updated.title, "未提交");
    assert.equal(updated.projects.items[updated.projectIndex].id, "p-3");
    assert.equal(updated.agents.items[updated.agentIndex].id, "a2");
    assert.ok(!updated.agents.error && !updated.projects.error);
    assert.equal(h.requests("conversation.create").length, 0);
    h.connection.setHostId(PAGE_HOST_2);
    assert.equal(renders.last().createForm, null);
    controller.stop();
  });

  test("an offline desktop blocks creation until recovery, without retrying a denied list", async () => {
    const h = createPageHarness({ canWrite: () => true });
    const projects = [{ projectId: "p1", name: "P", updatedAt: ISOTIME }];
    const agents = [{ agentId: "a1", name: "A", available: true }];
    h.responders["sync.snapshot"] = () => snapshotPayload(PAGE_HOST, 7, { projects, agents });
    h.responders["project.list"] = () => ({ items: projects, nextCursor: null });
    await h.boot();
    const { controller, renders } = conversationsFixture(h);
    controller.start();
    await h.pump();
    controller.openCreate();
    h.hub.deliver(requestErrorFrame(h.requests("project.list").at(-1)!.id as string, "host_offline", PAGE_HOST));
    h.hub.deliver(rpcFailureFrame(PAGE_HOST, h.requests("agent.list").at(-1)!.id as string, "method_not_allowed"));
    await settle();
    assert.equal(renders.last().hostOnline, false);
    assert.equal(renders.last().createForm!.agents.items.length, 0);
    assert.equal(renders.last().canSubmitCreate, false);
    const status = h.stores.host.getState().host!;
    h.stores.host.setHostStatus({ ...status, serverTime: "2026-09-14T11:00:00.000Z" }, Date.now());
    await h.pump();
    assert.equal(h.requests("project.list").length, 3);
    assert.equal(h.requests("agent.list").length, 1);
    assert.equal(renders.last().hostOnline, true);
    controller.stop();
  });

  test("openCreate presets project, auto-selects sole agent, and dismissCreateError clears idle error", async () => {
    const h = createPageHarness({
      canWrite: () => true,
      entropy: { randomBytes: async (n) => new Uint8Array(n).fill(7) }
    });
    h.responders["project.list"] = () => ({
      items: [
        { projectId: "p-1", name: "First", updatedAt: ISOTIME },
        { projectId: "p-2", name: "Second", updatedAt: ISOTIME }
      ],
      nextCursor: null
    });
    h.responders["agent.list"] = () => ({
      items: [{ agentId: "a-sole", name: "Sole Agent", available: true }],
      nextCursor: null
    });
    await h.boot(7);

    const { controller, renders } = conversationsFixture(h);
    controller.start();
    await h.pump();

    controller.openCreate("p-2");
    await h.pump();

    assert.equal(renders.last().createForm?.projectIndex, 1);
    assert.equal(renders.last().createForm?.agentIndex, 0);
    assert.equal(renders.last().canSubmitCreate, true);

    controller.closeCreate();
    assert.equal(renders.last().createForm, null);

    // Trigger an idle create error and verify dismissCreateError clears it.
    controller.openCreate("p-2");
    await h.pump();
    controller.submitCreate();
    await settle();
    const createReq = h.unanswered("conversation.create")[0];
    assert.ok(createReq);
    h.hub.deliver(
      rpcFailureFrame(PAGE_HOST, createReq.id as string, "invalid_request")
    );
    await settle();
    assert.ok(renders.last().createError);
    controller.dismissCreateError();
    assert.equal(renders.last().createError, null);
    controller.closeCreate();
    assert.equal(renders.last().createForm, null);
  });

  test("prefers live host status displayName over cached computers list and opens the home tab", async () => {
    const h = await connectedConversations();
    const { controller, runtime, renders } = conversationsFixture(h, async () => ({
      ok: true,
      value: {
        hosts: [
          { hostId: PAGE_HOST_2, displayName: "Home Mini", online: false },
          { hostId: PAGE_HOST, displayName: "Office Mac", online: true }
        ]
      }
    }));
    controller.start();
    assert.equal(renders.last().hostName, "当前电脑");
    await h.pump();
    assert.equal(renders.last().hostName, "Office Mac");
    assert.equal(renders.last().hostOnline, true);

    const host = h.stores.host.getState().host;
    assert.ok(host);
    h.stores.host.setHostStatus({
      ...host,
      displayName: "Office MacBook",
      serverTime: "2026-09-14T10:00:05.000Z"
    }, Date.now());
    assert.equal(renders.last().hostName, "Office MacBook");

    h.connection.setHostId(PAGE_HOST_2);
    assert.equal(renders.last().hostName, "Home Mini");

    controller.openHome();
    assert.deepEqual(runtime.tabSwitches, [ROUTES.home]);
  });
});

describe("settings page controller", () => {
  test("shows the mini program version independently of login, connected computer and relay environment", () => {
    for (const [channel, version, expected] of [
      ["release", "1.2.3", "v1.2.3"],
      ["release", "v1.2.4", "v1.2.4"],
      ["release", "", ""],
      ["trial", "", "体验版"],
      ["develop", "", "开发版"]
    ] as const) {
      const { h, dev, auth, authApi, runtime } = loginFixture(channel, "prod");
      const renders = recorder<SettingsPageData>();
      const controller = createSettingsController({
        connection: h.connection,
        dev,
        auth,
        runtime,
        environmentName: "prod",
        environment: resolveEnvironment({ envVersion: channel }),
        api: { ...authApi, getMiniProgramVersion: () => version },
        setData: (data) => renders.all.push(data)
      });
      controller.start();
      assert.equal(renders.last().miniProgramVersionLabel, expected);
      controller.stop();
    }
  });

  test("switches computers, removes the confirmed target, and preserves pairing and logout", async () => {
    const authApi = createFakeAuthApi();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("settings", 600, 3_600) });
    const devSession = createOperatorTokenSession();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment: env,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    h.connection.setHostId(PAGE_HOST_2);
    const dev = createDevConnectController({
      target: h.connection,
      envName: "local",
      envVersion: "develop",
      httpBaseUrl: env.httpBaseUrl,
      wsBaseUrl: env.wsBaseUrl
    });
    const runtime = createRecordingPageRuntime();
    const renders = recorder<SettingsPageData>();
    const listedComputers: PairingOutcome<OwnedHostsResponse> = {
      ok: true,
      value: {
        hosts: [
          { hostId: PAGE_HOST, displayName: "Office Mac", online: true },
          { hostId: PAGE_HOST_2, displayName: "Home Mini", online: false }
        ]
      }
    };
    let computerList = Promise.resolve<PairingOutcome<OwnedHostsResponse>>(listedComputers);
    const revokeUrl = `${env.httpBaseUrl}/v1/hosts/revoke`;
    const revokeRequests = () => authApi.requests.filter((request) => request.url === revokeUrl);

    const controller = createSettingsController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: () => computerList,
      setData: (data) => renders.all.push(data)
    });

    controller.start();
    await settle();

    const first = renders.last();
    assert.equal(first.identityLabel, "微信已登录");
    assert.equal(first.identityDetail, "已授权管理名下电脑 · 仅本人可控制");
    assert.equal(first.identityTone, "ok");
    assert.equal(first.needsRelogin, false);
    assert.equal(first.canOpenDevConnect, true);
    assert.equal(first.environmentLabel, "本机环境");
    assert.equal(first.computerCount, 2);
    assert.equal(first.canRevokeHost, true);

    controller.openDevConnect();
    assert.deepEqual(runtime.navigations, [`${ROUTES.login}?dev=1`]);
    runtime.navigations.length = 0;

    controller.openComputers();
    assert.deepEqual(runtime.navigations, [ROUTES.computers]);
    runtime.navigations.length = 0;

    assert.equal(controller.selectComputer(PAGE_HOST), true);
    h.open();
    await h.pump();
    assert.equal(h.connection.getHostId(), PAGE_HOST);

    controller.openPairing();
    assert.deepEqual(runtime.navigations, [ROUTES.pairing]);

    await controller.deleteComputer(undefined);
    await controller.deleteComputer("unknown-host");
    assert.equal(runtime.confirms.length, 0);

    runtime.confirmResult = false;
    await controller.deleteComputer(PAGE_HOST_2);
    assert.match(runtime.confirms[0].content, /Home Mini/);
    assert.equal(revokeRequests().length, 0);
    assert.equal(renders.last().computerCount, 2);

    runtime.confirmResult = true;
    authApi.route(revokeUrl, { networkError: "timeout" });
    await controller.deleteComputer(PAGE_HOST_2);
    assert.ok(renders.last().revokeError);
    assert.equal(renders.last().computerCount, 2);

    let resolveStaleList!: (result: PairingOutcome<OwnedHostsResponse>) => void;
    computerList = new Promise((resolve) => { resolveStaleList = resolve; });
    controller.refresh();
    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST_2, revoked: true } });
    await controller.deleteComputer(PAGE_HOST_2);
    resolveStaleList(listedComputers);
    await settle();
    assert.deepEqual(revokeRequests().at(-1)?.data, { hostId: PAGE_HOST_2 });
    assert.deepEqual(renders.last().computers.map((computer) => computer.hostId), [PAGE_HOST]);
    assert.equal(renders.last().computerCount, 1);
    assert.match(renders.last().revokeNotice, /已删除「Home Mini」/);
    assert.equal(h.connection.getHostId(), PAGE_HOST);
    assert.equal(h.connection.getSnapshot().status, "online");

    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST, revoked: true } });
    await controller.deleteComputer(PAGE_HOST);
    assert.deepEqual(revokeRequests().at(-1)?.data, { hostId: PAGE_HOST });
    assert.equal(h.connection.getHostId(), null);
    assert.equal(h.connection.getSnapshot().status, "signedOut");
    assert.equal(renders.last().computerCount, 0);
    assert.equal(renders.last().canOpenPairing, true);
    assert.equal(auth.getState().mode, "wechat");

    controller.logout();
    await settle();
    assert.equal(runtime.relaunches.includes(ROUTES.login), true);
  });

  test("manage mode blocks switching and exits when last computer is deleted or page stops", async () => {
    const authApi = createFakeAuthApi();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("settings-manage", 600, 3_600) });
    const devSession = createOperatorTokenSession();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment: env,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    h.connection.setHostId(PAGE_HOST);
    const dev = devFor(h);
    const runtime = createRecordingPageRuntime();
    const renders = recorder<SettingsPageData>();
    const revokeUrl = `${env.httpBaseUrl}/v1/hosts/revoke`;

    const controller = createSettingsController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: () =>
        Promise.resolve({
          ok: true,
          value: {
            hosts: [
              { hostId: PAGE_HOST, displayName: "Office Mac", online: true },
              { hostId: PAGE_HOST_2, displayName: "Home Mini", online: true }
            ]
          }
        }),
      setData: (data) => renders.all.push(data)
    });

    controller.start();
    await settle();
    assert.equal(renders.last().manageComputersMode, false);

    controller.toggleManageComputers();
    assert.equal(renders.last().manageComputersMode, true);
    assert.equal(controller.selectComputer(PAGE_HOST_2), false);
    assert.equal(h.connection.getHostId(), PAGE_HOST);

    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST_2, revoked: true } });
    await controller.deleteComputer(PAGE_HOST_2);
    assert.equal(renders.last().computerCount, 1);
    assert.equal(renders.last().manageComputersMode, true);

    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST, revoked: true } });
    await controller.deleteComputer(PAGE_HOST);
    assert.equal(renders.last().computerCount, 0);
    assert.equal(renders.last().canRevokeHost, false);
    assert.equal(renders.last().manageComputersMode, false);

    controller.stop();

    // Also verify stop() resets manage mode when leaving the page with computers still present.
    h.connection.setHostId(PAGE_HOST);
    controller.start();
    await settle();
    controller.toggleManageComputers();
    assert.equal(renders.last().manageComputersMode, true);
    controller.stop();
    controller.start();
    assert.equal(renders.last().manageComputersMode, false);
    controller.stop();
  });

  test("tracks computer list loading/errors, waits on pull-down refresh, and clears revoke feedback", async () => {
    const authApi = createFakeAuthApi();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("settings-loading", 600, 3_600) });
    const devSession = createOperatorTokenSession();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment: env,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    h.connection.setHostId(PAGE_HOST);
    const dev = devFor(h);
    const runtime = createRecordingPageRuntime();
    const renders = recorder<SettingsPageData>();
    const revokeUrl = `${env.httpBaseUrl}/v1/hosts/revoke`;

    let nextList: () => Promise<PairingOutcome<OwnedHostsResponse>> = () => Promise.resolve({
      ok: false,
      failure: {
        kind: "network",
        code: null,
        message: "网络不可用，无法读取电脑列表。",
        retryable: true,
        statusCode: null
      }
    });

    const controller = createSettingsController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: () => nextList(),
      setData: (data) => renders.all.push(data)
    });

    let resolveInitial!: (result: PairingOutcome<OwnedHostsResponse>) => void;
    nextList = () => new Promise((resolve) => { resolveInitial = resolve; });

    controller.start();
    assert.equal(renders.last().computersLoading, true);
    assert.equal(renders.last().computersError, "");

    resolveInitial({
      ok: false,
      failure: {
        kind: "network",
        code: null,
        message: "网络不可用，无法读取电脑列表。",
        retryable: true,
        statusCode: null
      }
    });
    await settle();
    assert.equal(renders.last().computersLoading, false);
    assert.equal(renders.last().computersError, "网络不可用，无法读取电脑列表。");

    nextList = () =>
      Promise.resolve({
        ok: true,
        value: {
          hosts: [
            { hostId: PAGE_HOST, displayName: "Office Mac", online: true },
            { hostId: PAGE_HOST_2, displayName: "Home Mini", online: true }
          ]
        }
      });
    controller.reloadComputers();
    assert.equal(renders.last().computersLoading, true);
    assert.equal(renders.last().computersError, "");
    await settle();
    assert.equal(renders.last().computersLoading, false);
    assert.equal(renders.last().computersError, "");
    assert.equal(renders.last().computerCount, 2);

    // Pull-down refresh waits for listComputers() before calling stopPullDownRefresh().
    let resolveRefresh!: (result: PairingOutcome<OwnedHostsResponse>) => void;
    nextList = () => new Promise((resolve) => { resolveRefresh = resolve; });
    controller.refresh();
    await settle();
    assert.equal(runtime.pullDownStops(), 0);
    resolveRefresh({
      ok: true,
      value: {
        hosts: [
          { hostId: PAGE_HOST, displayName: "Office Mac", online: true },
          { hostId: PAGE_HOST_2, displayName: "Home Mini", online: true }
        ]
      }
    });
    await settle();
    assert.equal(runtime.pullDownStops(), 1);

    // Revoke feedback clears on selectComputer(), refresh(), reloadComputers(), and stop()/start().
    authApi.route(revokeUrl, { networkError: "timeout" });
    await controller.deleteComputer(PAGE_HOST_2);
    assert.ok(renders.last().revokeError);
    assert.equal(controller.selectComputer(PAGE_HOST_2), true);
    assert.equal(renders.last().revokeError, "");

    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST_2, revoked: true } });
    await controller.deleteComputer(PAGE_HOST_2);
    assert.match(renders.last().revokeNotice, /已删除「Home Mini」/);
    controller.refresh();
    await settle();
    assert.equal(renders.last().revokeNotice, "");

    authApi.route(revokeUrl, { networkError: "timeout" });
    await controller.deleteComputer(PAGE_HOST);
    assert.ok(renders.last().revokeError);
    controller.reloadComputers();
    await settle();
    assert.equal(renders.last().revokeError, "");

    authApi.route(revokeUrl, { networkError: "timeout" });
    await controller.deleteComputer(PAGE_HOST);
    assert.ok(renders.last().revokeError);
    controller.stop();
    controller.start();
    await settle();
    assert.equal(renders.last().revokeError, "");
    controller.stop();
  });

  test("ignores non-host store churn and omits unused home-only fields from setData", async () => {
    const authApi = createFakeAuthApi();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("settings-slim", 600, 3_600) });
    const devSession = createOperatorTokenSession();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment: env,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    h.connection.setHostId(PAGE_HOST);
    const dev = devFor(h);
    const runtime = createRecordingPageRuntime();
    const renders = recorder<SettingsPageData>();

    const controller = createSettingsController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: () =>
        Promise.resolve({
          ok: true,
          value: { hosts: [{ hostId: PAGE_HOST, displayName: "Office Mac", online: true }] }
        }),
      setData: (data) => renders.all.push(data)
    });

    controller.start();
    await settle();

    const latestRecord = renders.last() as unknown as Record<string, unknown>;
    for (const unusedKey of [
      "activeRuns",
      "unreadConversations",
      "projects",
      "pendingDecisions",
      "activeTasks",
      "metrics",
      "usage"
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(latestRecord, unusedKey), false, `SettingsPageData 不应包含 ${unusedKey}`);
    }

    const countBefore = renders.count();
    h.stores.conversations.upsert({
      conversationId: "c1",
      title: "Alpha",
      archived: false,
      updatedAt: ISOTIME
    });
    h.stores.messages.upsert({
      messageId: "m1",
      conversationId: "c1",
      role: "user",
      content: "hi",
      createdAt: ISOTIME
    });
    h.stores.runs.onRunStarted({ runId: "r1", conversationId: "c1" });
    await settle();
    assert.equal(renders.count(), countBefore);

    controller.stop();
  });
});

describe("computers page controller", () => {
  test("lists, switches, toggles manage mode, retries failed loads, awaits pull-down refresh, and opens pairing", async () => {
    const authApi = createFakeAuthApi();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("computers-page", 600, 3_600) });
    const devSession = createOperatorTokenSession();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment: env,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    h.connection.setHostId(PAGE_HOST);
    const dev = devFor(h);
    const runtime = createRecordingPageRuntime();
    const renders = recorder<ComputersPageData>();
    const revokeUrl = `${env.httpBaseUrl}/v1/hosts/revoke`;

    let nextList: () => Promise<PairingOutcome<OwnedHostsResponse>> = () =>
      Promise.resolve({
        ok: false,
        failure: {
          kind: "network",
          code: null,
          message: "网络不可用，无法读取电脑列表。",
          retryable: true,
          statusCode: null
        }
      });

    const controller = createComputersController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: () => nextList(),
      setData: (data) => renders.all.push(data)
    });

    controller.start();
    await settle();
    assert.equal(renders.last().computersError, "网络不可用，无法读取电脑列表。");
    assert.equal(renders.last().computerCount, 0);

    nextList = () =>
      Promise.resolve({
        ok: true,
        value: {
          hosts: [
            { hostId: PAGE_HOST, displayName: "Office Mac", online: true },
            { hostId: PAGE_HOST_2, displayName: "Home Mini", online: true }
          ]
        }
      });
    controller.reloadComputers();
    await settle();
    assert.equal(renders.last().computersError, "");
    assert.equal(renders.last().computerCount, 2);

    // Switch computer while not in manage mode.
    assert.equal(controller.selectComputer(PAGE_HOST_2), true);
    h.open();
    await h.pump();
    assert.equal(h.connection.getHostId(), PAGE_HOST_2);

    // Manage mode blocks selectComputer() and auto-exits after deleting the last computer.
    controller.toggleManageComputers();
    assert.equal(renders.last().manageComputersMode, true);
    assert.equal(controller.selectComputer(PAGE_HOST), false);
    assert.equal(h.connection.getHostId(), PAGE_HOST_2);

    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST, revoked: true } });
    await controller.deleteComputer(PAGE_HOST);
    assert.equal(renders.last().computerCount, 1);
    assert.equal(renders.last().manageComputersMode, true);

    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST_2, revoked: true } });
    await controller.deleteComputer(PAGE_HOST_2);
    assert.equal(renders.last().computerCount, 0);
    assert.equal(renders.last().canRevokeHost, false);
    assert.equal(renders.last().manageComputersMode, false);

    // Pull-down refresh waits for listComputers() before stopping refresh indicator.
    let resolveRefresh!: (result: PairingOutcome<OwnedHostsResponse>) => void;
    nextList = () => new Promise((resolve) => { resolveRefresh = resolve; });
    controller.refresh();
    await settle();
    assert.equal(runtime.pullDownStops(), 0);
    resolveRefresh({ ok: true, value: { hosts: [] } });
    await settle();
    assert.equal(runtime.pullDownStops(), 1);

    controller.openPairing();
    assert.deepEqual(runtime.navigations, [ROUTES.pairing]);

    controller.stop();
  });
});

describe("chat page controller", () => {
  function chatFixture(h: PageHarness) {
    const runtime = createRecordingPageRuntime();
    const renders = recorder<ChatPageData>();
    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: "c1",
      setData: (data) => renders.all.push(data)
    });
    return { runtime, controller, renders };
  }

  test("the same desktop coming back online recovers failed messages and models without replaying writes", async () => {
    const h = createPageHarness({ canWrite: () => true });
    await h.boot();
    const { controller, renders } = chatFixture(h);
    controller.start();
    const requests = h.framesSent().map(frame => (frame.payload as { method?: string }).method);
    assert.ok(requests.indexOf("message.list") < requests.indexOf("conversation.models"));
    for (const method of ["message.list", "conversation.models"]) {
      h.hub.deliver(requestErrorFrame(h.requests(method).at(-1)!.id as string, "host_offline", PAGE_HOST));
    }
    await settle();
    assert.match(renders.last().error ?? "", /主机离线/);
    h.stores.host.setProjects([]);
    assert.equal(h.requests("message.list").length, 1);
    h.responders["message.list"] = () => ({ items: [messageSummary({ content: "恢复" })], nextCursor: null });
    h.responders["conversation.models"] = () => ({ models: [] });
    h.hub.deliver(snapshotFrame(PAGE_HOST, 8, { conversations: [conversationSummary()] }));
    await h.pump();
    assert.equal(h.requests("message.list").length, 2);
    assert.equal(h.requests("conversation.models").length, 2);
    assert.equal(renders.last().messages[0]?.text, "恢复");
    assert.equal(renders.last().error, null);
    assert.equal(renders.last().modelPicker.error, "");
    assert.equal(h.requests("conversation.send").length, 0);
    controller.stop();
  });

  test("tapping retry twice reloads the chat once without sending anything", async () => {
    const h = await connectedConversations();
    const { controller, renders } = chatFixture(h);
    controller.start();
    h.hub.deliver(requestErrorFrame(h.requests("message.list").at(-1)!.id as string, "rpc_timeout", PAGE_HOST));
    await settle();
    assert.match(renders.last().error ?? "", /请求超时/);
    h.responders["message.list"] = () => ({ items: [messageSummary({ content: "重试成功" })], nextCursor: null });
    controller.retryMessages();
    controller.retryMessages();
    await h.pump();
    assert.equal(h.requests("message.list").length, 2);
    assert.equal(renders.last().messages[0]?.text, "重试成功");
    assert.equal(renders.last().error, null);
    assert.equal(h.requests("conversation.send").length, 0);
    controller.stop();
  });

  test("a snapshot racing the first message page triggers one fresh read on the same desktop", async () => {
    const h = await connectedConversations();
    const { controller, renders } = chatFixture(h);
    h.responders["message.list"] = () => ({ items: [messageSummary({ content: "最新" })], nextCursor: null });
    controller.start();
    h.hub.deliver(snapshotFrame(PAGE_HOST, 9, { conversations: [conversationSummary()] }));
    await h.pump();
    assert.equal(h.requests("message.list").length, 2);
    assert.equal(renders.last().messages[0]?.text, "最新");
    controller.stop();
  });

  test("start reads the newest window and renders messages as plain text", async () => {
    const h = await connectedConversations();
    h.responders["message.list"] = () => ({
      items: [
        messageSummary({ messageId: "m1", role: "assistant", content: "<b>hi</b>\u0000\u0007" }),
        messageSummary({ messageId: "m2", role: "user", content: "hello" })
      ],
      nextCursor: null
    });
    const { controller, renders } = chatFixture(h);

    controller.start();
    await h.pump();

    const data = renders.last();
    assert.equal(data.title, "Alpha");
    assert.equal(data.canSend, false);
    assert.deepEqual(
      data.messages.map((message) => message.text),
      ["<b>hi</b>", "hello"]
    );
    assert.equal(data.messages[0].roleLabel, "助手");
    assert.match(data.readonlyNotice, /只读/);
    assert.equal(data.conversationId, "c1");
  });

  test("loadOlder follows the cursor and appends history", async () => {
    const h = await connectedConversations();
    h.responders["message.list"] = (params) =>
      params.cursor === "page-2"
        ? { items: [messageSummary({ messageId: "m0", content: "older" })], nextCursor: null }
        : { items: [messageSummary({ messageId: "m1", content: "newest" })], nextCursor: "page-2" };
    const { controller, renders } = chatFixture(h);

    controller.start();
    await h.pump();
    assert.equal(renders.last().hasMore, true);
    assert.equal(renders.last().loadOlderEnabled, true);

    controller.loadOlder();
    await h.pump();

    const requests = h.requests("message.list");
    assert.equal(requests.length, 2);
    assert.equal(paramsOf(requests[1]).cursor, "page-2");
    assert.equal(paramsOf(requests[1]).conversationId, "c1");
    assert.deepEqual(
      renders.last().messages.map((message) => message.text),
      ["older", "newest"]
    );
  });

  test("onToggleMessageExpand toggles historical long messages and ignores unknown IDs", async () => {
    const h = await connectedConversations();
    const longHistory = "详情行\n".repeat(40);
    h.responders["message.list"] = () => ({
      items: [
        messageSummary({ messageId: "m-long", role: "assistant", content: longHistory, createdAt: "2026-09-14T10:00:00.000Z" }),
        messageSummary({ messageId: "m-tail", role: "user", content: "收到", createdAt: "2026-09-14T10:01:00.000Z" })
      ],
      nextCursor: null
    });
    const { controller, renders, runtime } = chatFixture(h);

    controller.start();
    await h.pump();
    const initial = renders.last();
    assert.equal(initial.messages[0].collapsed, true);
    assert.equal(initial.messages[0].expandLabel, "展开全文");
    const scrollsAfterLoad = runtime.scrollToBottomCount();

    controller.onToggleMessageExpand("m-long");
    const expanded = renders.last();
    assert.equal(expanded.messages[0].collapsed, false);
    assert.equal(expanded.messages[0].expandLabel, "收起");
    assert.equal(expanded.messages[0].text, longHistory);
    assert.equal(runtime.scrollToBottomCount(), scrollsAfterLoad);

    controller.onToggleMessageExpand("unknown-id");
    controller.onToggleMessageExpand("m-long");
    assert.equal(renders.last().messages[0].collapsed, true);
  });

  test("messageStore clears cursor and hasMore once the 200-message local window truncates", () => {
    const store = createMessageStore();
    const items = Array.from({ length: MAX_MESSAGES_PER_THREAD + 5 }, (_, idx) =>
      messageSummary({
        messageId: `m-${idx}`,
        conversationId: "c1",
        createdAt: new Date(Date.parse("2026-09-14T10:00:00.000Z") + idx * 1000).toISOString()
      }) as unknown as MessageSummary
    );
    const seq = store.beginFetch("c1", true);
    store.applyPage("c1", seq, { items, nextCursor: "before:1:2026-09-14T09:00:00.000Z" }, true);
    const thread = store.thread("c1");
    assert.equal(thread.items.length, MAX_MESSAGES_PER_THREAD);
    assert.equal(thread.truncated, true);
    assert.equal(thread.cursor, null);
    assert.equal(thread.hasMore, false);
  });

  test("refresh stops the pull-down spinner", async () => {
    const h = await connectedConversations();
    const { controller, runtime } = chatFixture(h);
    controller.start();
    await h.pump();

    controller.refresh();
    await h.pump();
    await settle();
    assert.equal(runtime.pullDownStops(), 1);
  });

  test("a message page that lands after unmount never writes to the dead page", async () => {
    const h = await connectedConversations();
    const { controller, renders } = chatFixture(h);
    controller.start();
    const outstanding = h.unanswered("message.list");
    assert.equal(outstanding.length, 1);

    controller.stop();
    const before = renders.count();

    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, outstanding[0].id as string, {
        items: [messageSummary({ messageId: "m-late", content: "late" })],
        nextCursor: null
      })
    );
    await settle();

    assert.equal(renders.count(), before);
    assert.equal(h.stores.messages.thread("c1").items.length, 1, "App 缓存仍然更新");
  });

  test("a live message event updates a mounted page but not an unmounted one", async () => {
    const h = await connectedConversations();
    const { controller, renders } = chatFixture(h);
    controller.start();
    await h.pump();
    const mounted = renders.count();

    h.hub.deliver(eventFrame(PAGE_HOST, "message.created", 8, messageSummary({ messageId: "m1", content: "live" })));
    assert.equal(renders.count() > mounted, true, "挂载中的页面必须看到实时事件");
    assert.equal(renders.last().messages[0].text, "live");

    controller.stop();
    const afterStop = renders.count();
    h.hub.deliver(eventFrame(PAGE_HOST, "message.created", 9, messageSummary({ messageId: "m2", content: "after" })));
    assert.equal(renders.count(), afterStop, "卸载后不得再写页面");
  });

  test("the controller exposes no write surface at all", () => {
    const { controller } = chatFixture(createPageHarness());
    // `start`/`stop` are lifecycle, not actions. Everything that would send, stop, approve or open
    // a terminal must not exist as a method on a read-only controller.
    for (const forbidden of ["send", "respond", "decide", "approve", "terminal", "stopRun", "createTerminal"]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(controller, forbidden),
        false,
        `只读页面不得提供 ${forbidden}`
      );
    }
  });

  test("chat usage refreshes forcefully on open sheet, manual refresh, pull-down refresh, and run end", async () => {
    const h = await connectedConversations();
    const { controller, renders, runtime } = chatFixture(h);

    const makeSummary = (leftPercent: number) => ({
      fetchedAt: ISOTIME,
      providers: [
        {
          provider: "codex",
          status: "ok",
          agentIds: ["cli-codex-acp"],
          windows: [{ windowSeconds: 18_000, leftPercent }]
        }
      ]
    });

    const deliverPending = (leftPercent: number) => {
      for (const req of h.unanswered("message.list")) {
        h.hub.deliver(
          rpcResponseFrame(PAGE_HOST, req.id as string, {
            items: [messageSummary({ messageId: "m1", role: "assistant", content: "hi" })],
            nextCursor: null,
            conversationAgent: { agentId: "cli-codex-acp", name: "Codex", iconKey: "openai" }
          })
        );
      }
      for (const req of h.unanswered("usage.summary")) {
        h.hub.deliver(rpcResponseFrame(PAGE_HOST, req.id as string, makeSummary(leftPercent)));
      }
    };

    controller.start();
    assert.equal(h.requests("usage.summary").length, 1);
    deliverPending(80);
    await settle();
    assert.equal(renders.last().usagePill?.text, "5h 剩 80%");

    controller.onOpenUsage();
    assert.equal(h.requests("usage.summary").length, 2, "opening usage sheet should force refresh within reuse window");
    deliverPending(76);
    await settle();
    assert.equal(renders.last().usagePill?.text, "5h 剩 76%");
    assert.equal(renders.last().usageSheetOpen, true);

    controller.onRefreshUsage();
    assert.equal(h.requests("usage.summary").length, 3, "manual usage refresh should force refresh");
    deliverPending(74);
    await settle();
    assert.equal(renders.last().usagePill?.text, "5h 剩 74%");

    controller.refresh();
    assert.equal(h.requests("usage.summary").length, 4, "pull-down refresh should force usage refresh");
    deliverPending(72);
    await settle();
    assert.equal(runtime.pullDownStops(), 1);
    assert.equal(renders.last().usagePill?.text, "5h 剩 72%");

    h.hub.deliver(
      eventFrame(PAGE_HOST, "run.started", 8, {
        runId: "r-usage-1",
        conversationId: "c1",
        agentId: "cli-codex-acp"
      })
    );
    h.hub.deliver(eventFrame(PAGE_HOST, "run.finished", 9, { runId: "r-usage-1", conversationId: "c1" }));
    assert.equal(h.requests("usage.summary").length, 5, "run end should force usage refresh");
    deliverPending(68);
    await settle();
    assert.equal(renders.last().usagePill?.text, "5h 剩 68%");

    controller.stop();
  });
});

describe("computers page controller", () => {
  test("lists, switches, toggles manage mode, retries failed loads, awaits pull-down refresh, and opens pairing", async () => {
    const authApi = createFakeAuthApi();
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("computers-page", 600, 3_600) });
    const devSession = createOperatorTokenSession();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment: env,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    h.connection.setHostId(PAGE_HOST);
    const dev = devFor(h);
    const runtime = createRecordingPageRuntime();
    const renders = recorder<ComputersPageData>();
    const revokeUrl = `${env.httpBaseUrl}/v1/hosts/revoke`;

    let nextList: () => Promise<PairingOutcome<OwnedHostsResponse>> = () =>
      Promise.resolve({
        ok: false,
        failure: {
          kind: "network",
          code: null,
          message: "网络不可用，无法读取电脑列表。",
          retryable: true,
          statusCode: null
        }
      });

    const controller = createComputersController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: () => nextList(),
      setData: (data) => renders.all.push(data)
    });

    controller.start();
    await settle();
    assert.equal(renders.last().computersError, "网络不可用，无法读取电脑列表。");
    assert.equal(renders.last().computerCount, 0);

    nextList = () =>
      Promise.resolve({
        ok: true,
        value: {
          hosts: [
            { hostId: PAGE_HOST, displayName: "Office Mac", online: true },
            { hostId: PAGE_HOST_2, displayName: "Home Mini", online: true }
          ]
        }
      });
    controller.reloadComputers();
    await settle();
    assert.equal(renders.last().computersError, "");
    assert.equal(renders.last().computerCount, 2);

    // Switch computer while not in manage mode.
    assert.equal(controller.selectComputer(PAGE_HOST_2), true);
    h.open();
    await h.pump();
    assert.equal(h.connection.getHostId(), PAGE_HOST_2);

    // Manage mode blocks selectComputer() and auto-exits after deleting the last computer.
    controller.toggleManageComputers();
    assert.equal(renders.last().manageComputersMode, true);
    assert.equal(controller.selectComputer(PAGE_HOST), false);
    assert.equal(h.connection.getHostId(), PAGE_HOST_2);

    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST, revoked: true } });
    await controller.deleteComputer(PAGE_HOST);
    assert.equal(renders.last().computerCount, 1);
    assert.equal(renders.last().manageComputersMode, true);

    authApi.route(revokeUrl, { statusCode: 200, data: { hostId: PAGE_HOST_2, revoked: true } });
    await controller.deleteComputer(PAGE_HOST_2);
    assert.equal(renders.last().computerCount, 0);
    assert.equal(renders.last().canRevokeHost, false);
    assert.equal(renders.last().manageComputersMode, false);

    // Pull-down refresh waits for listComputers() before stopping refresh indicator.
    let resolveRefresh!: (result: PairingOutcome<OwnedHostsResponse>) => void;
    nextList = () => new Promise((resolve) => { resolveRefresh = resolve; });
    controller.refresh();
    await settle();
    assert.equal(runtime.pullDownStops(), 0);
    resolveRefresh({ ok: true, value: { hosts: [] } });
    await settle();
    assert.equal(runtime.pullDownStops(), 1);

    controller.openPairing();
    assert.deepEqual(runtime.navigations, [ROUTES.pairing]);

    controller.stop();
  });
});
