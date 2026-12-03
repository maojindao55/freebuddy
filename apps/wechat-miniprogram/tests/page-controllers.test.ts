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
import { describe, test } from "node:test";

import type { EnvironmentName } from "../miniprogram/config/environments";
import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import type { MiniProgramEnvVersion } from "../miniprogram/platform/wechatApi";
import { createAuthSession, type AuthSession } from "../miniprogram/services/authSession";
import { createDevConnectController } from "../miniprogram/services/devConnect";
import { createWechatAuthTokenStore } from "../miniprogram/services/tokenStore";
import { ROUTES, chatRoute } from "../miniprogram/services/pageViews";
import { SECRET_MASK } from "../miniprogram/utils/view";
import { createLoginController, type LoginPageData } from "../miniprogram/pages/index/controller";
import { createHomeController, type HomePageData } from "../miniprogram/pages/home/controller";
import {
  createConversationsController,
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

function loginFixture(envVersion: MiniProgramEnvVersion = "develop", envName: EnvironmentName = "local") {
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
    setData: (data) => renders.all.push(data)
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
  test("the WeChat login button starts the real login and enables the console", async () => {
    const { controller, renders, runtime, h, authApi } = loginFixture();
    controller.start();
    assert.equal(renders.last().wechatActionEnabled, true);
    assert.equal(renders.last().wechatTone, "neutral");
    assert.equal(renders.last().hasCredential, false);

    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("login", 600, 3_600) });
    controller.wechatLogin();
    await settle();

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
    assert.match(renders.last().message, /管理员/);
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

  test("entering the console navigates to the fixed home route", () => {
    const { controller, runtime } = loginFixture();
    controller.start();
    controller.openHome();
    controller.openHome();

    assert.deepEqual(runtime.navigations, [ROUTES.home, ROUTES.home]);
    // The route is a constant: operator input cannot redirect it elsewhere.
    assert.ok(!runtime.navigations.some((url) => /\/\/|http|ws:/.test(url)));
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
});

describe("home page controller", () => {
  function homeControllerFor(h: PageHarness) {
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
      setData: (data) => renders.all.push(data)
    });
    return { h, dev, auth, runtime, controller, renders };
  }

  async function homeFixture() {
    return homeControllerFor(await connectedConversations());
  }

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

  test("openConversations navigates to the fixed conversations route", async () => {
    const { controller, runtime } = await homeFixture();
    controller.start();
    controller.openConversations();
    assert.deepEqual(runtime.navigations, [ROUTES.conversations]);
  });

  test("openPairing navigates to pairing and openLogin relaunches connect", async () => {
    const { controller, runtime } = await homeFixture();
    controller.start();
    controller.openPairing();
    controller.openLogin();
    assert.deepEqual(runtime.navigations, [ROUTES.pairing]);
    assert.deepEqual(runtime.relaunches, [ROUTES.login]);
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
});

describe("conversations page controller", () => {
  function conversationsFixture(h: PageHarness) {
    const runtime = createRecordingPageRuntime();
    const renders = recorder<ConversationsPageData>();
    const controller = createConversationsController({
      connection: h.connection,
      runtime,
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

    controller.openConversation("c/1 a");
    assert.deepEqual(runtime.navigations, [chatRoute("c/1 a")]);

    controller.openConversation("");
    assert.equal(runtime.navigations.length, 1, "空 id 不得导航");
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
});
