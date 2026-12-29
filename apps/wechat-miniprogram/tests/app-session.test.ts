/**
 * App session tests.
 *
 * The session is what makes the singleton promises real: one socket, one network listener, one
 * place that reacts to foreground/background. These tests drive the *production* adapter over a
 * recording fake `wx` host, so "exactly one listener" and "no HTTP request" are observed rather
 * than asserted by convention.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import { HOST_TARGET_STORAGE_KEY } from "../miniprogram/config/hostTarget";
import { createPairingController } from "../miniprogram/pages/pairing/controller";
import {
  createWechatApi,
  type RequestOptions,
  type RequestResult,
  type WechatApi
} from "../miniprogram/platform/wechatApi";
import { resetWechatApi, setWechatApi } from "../miniprogram/platform/wechatApiProvider";
import { createAppSession, getAppSession, resetAppSession } from "../miniprogram/services/appSession";
import { ROUTES } from "../miniprogram/services/pageViews";
import { AUTH_SESSION_STORAGE_KEY, type AuthSessionRecord } from "../miniprogram/services/tokenStore";
import { adminAuthOkFrame, createManualScheduler, createSocketHub, sentFrames } from "./helpers/fakeTransport";
import { AUTH_PATHS, authResponse, createFakeAuthApi, tokenPair } from "./helpers/fakeAuthApi";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { createFakeWechatHost } from "./helpers/fakeWechatHost";

const TOKEN = "dev-operator-token-abcdefghijklmnop";
const HOST_ID = "host-1";

function sessionFixture(override: "local" | "dev" = "local") {
  const host = createFakeWechatHost({ envVersion: "develop" });
  const api = createWechatApi(host);
  const scheduler = createManualScheduler();
  const session = createAppSession({
    api,
    environment: resolveEnvironment({ envVersion: "develop", override }),
    clientVersion: "0.9.10",
    scheduler
  });
  return { host, api, scheduler, session };
}

describe("session assembly", () => {
  test("the admin socket URL is derived from the environment, never from input", () => {
    const { session } = sessionFixture();
    assert.equal(session.environment.name, "local");
    assert.equal(session.environment.wsBaseUrl, "ws://127.0.0.1:8080");
    assert.equal(session.dev.getState().socketUrl, "ws://127.0.0.1:8080/v1/ws/admin");
  });

  test("a non-local environment has no DEV entry", () => {
    const { session } = sessionFixture("dev");
    assert.equal(session.environment.name, "dev");
    assert.equal(session.dev.getState().visible, false);
  });

  test("nothing connects before a credential exists", () => {
    const { host, session } = sessionFixture();
    session.onShow();
    assert.equal(host.sockets.length, 0, "无凭证时不得建连");
    assert.equal(session.connection.stores.connection.getState().status, "signedOut");
    session.dispose();
  });
});

describe("lifecycle", () => {
  test("the network listener is registered once and released on dispose", () => {
    const { host, session } = sessionFixture();
    session.start();
    session.start();
    session.onShow();
    assert.equal(host.listenerCount(), 1, "重复 start 不得叠加监听");

    session.dispose();
    assert.equal(host.listenerCount(), 0);
  });

  test("onShow connects once a DEV credential and host are configured", () => {
    const { host, session } = sessionFixture();
    session.dev.arm();
    assert.equal(session.dev.setToken(TOKEN).accepted, true);
    assert.equal(session.dev.setHostId(HOST_ID).accepted, true);
    assert.equal(session.dev.connect().connected, true);

    session.onShow();
    assert.equal(host.sockets.length, 1);
    assert.equal(host.sockets[0].url, "ws://127.0.0.1:8080/v1/ws/admin");

    // A second onShow while the socket is still connecting must not open a second one.
    session.onShow();
    assert.equal(host.sockets.length, 1, "不得并发建连");
    session.dispose();
  });

  test("onHide suspends the socket and onShow resumes it", () => {
    const { host, session } = sessionFixture();
    session.dev.arm();
    session.dev.setToken(TOKEN);
    session.dev.setHostId(HOST_ID);
    session.dev.connect();
    session.onShow();
    assert.equal(host.sockets.length, 1);

    session.onHide();
    assert.equal(session.connection.stores.connection.getState().suspended, true);
    session.dispose();
  });

  test("a network change is forwarded to the socket exactly once per event", () => {
    const { host, session } = sessionFixture();
    session.dev.arm();
    session.dev.setToken(TOKEN);
    session.dev.setHostId(HOST_ID);
    session.dev.connect();
    session.start();
    session.onShow();
    assert.equal(host.sockets.length, 1);

    host.emitNetworkStatus({ isConnected: false, networkType: "none" });
    const offline = session.connection.stores.connection.getState().status;
    assert.notEqual(offline, "online");
    assert.equal(offline, "backoff", "断网后进入退避而不是假装在线");

    host.emitNetworkStatus({ isConnected: true, networkType: "wifi" });
    assert.equal(host.sockets.length, 2, "网络恢复后重新建连");
    session.dispose();
  });
});

describe("credential containment", () => {
  test("a DEV session writes no token to WeChat storage and issues no HTTP request", () => {
    const { host, session } = sessionFixture();
    session.dev.arm();
    session.dev.setToken(TOKEN);
    session.dev.setHostId(HOST_ID);
    session.dev.connect();
    session.onShow();
    session.onHide();
    session.dispose();

    const storageDump = JSON.stringify([...host.storage.entries()]);
    assert.ok(!storageDump.includes(TOKEN), "令牌不得进入存储");
    const storageWrites = host.calls.filter((call) => call.method === "setStorageSync");
    for (const call of storageWrites) {
      assert.ok(!JSON.stringify(call.args).includes(TOKEN), "setStorageSync 不得收到令牌");
    }
    assert.ok(
      !host.calls.some((call) => call.method === "request"),
      "不得通过 HTTP 私造主机发现接口"
    );
    assert.ok(
      !host.calls.some((call) => call.method === "login"),
      "本阶段不得调用 wx.login"
    );
  });

  test("sign-out leaves nothing reusable behind", () => {
    const { host, session } = sessionFixture();
    session.dev.arm();
    session.dev.setToken(TOKEN);
    session.dev.setHostId(HOST_ID);
    session.dev.connect();
    session.onShow();

    session.dev.signOut();

    assert.equal(session.connection.hasToken(), false);
    assert.equal(session.connection.getHostId(), null);
    assert.equal(session.dev.getState().hasToken, false);
    // With no credential, a later foreground event must not open a socket.
    const socketsBefore = host.sockets.length;
    session.onShow();
    assert.equal(host.sockets.length, socketsBefore, "注销后不得复用旧凭证重连");
    session.dispose();
  });
});

/**
 * The auth integration: a persisted WeChat session must reach the single socket, and a session
 * whose access token expired while the mini program was in the background must be rotated
 * *before* the reconnect — presenting an expired token would only earn a `forbidden`.
 *
 * The clock is the real one here; the seeded record is simply already expired.
 */
function wechatSessionFixture(
  options: { readonly accessExpired?: boolean; readonly override?: "dev" | "local" } = {}
) {
  const pair = tokenPair("seeded");
  const now = Date.now();
  const api = createFakeAuthApi({
    storage: {
      [AUTH_SESSION_STORAGE_KEY]: {
        accessToken: pair.accessToken,
        refreshToken: pair.refreshToken,
        accessExpiresAtMs: options.accessExpired === true ? now - 1_000 : now + 3_600_000,
        refreshExpiresAtMs: now + 7_200_000
      } satisfies AuthSessionRecord
    }
  });
  const hub = createSocketHub();
  const wired: WechatApi = {
    ...api,
    connectSocket: (socketOptions) => hub.createSocket(socketOptions.url)
  };
  const session = createAppSession({
    api: wired,
    environment: resolveEnvironment({ envVersion: "develop", override: options.override ?? "dev" }),
    clientVersion: "0.9.10",
    scheduler: createManualScheduler()
  });
  return { api, hub, session };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("wechat credential wiring", () => {
  test("a valid stored session authenticates the socket without any HTTP round trip", async () => {
    const { api, hub, session } = wechatSessionFixture();
    session.onShow();
    await settle();

    assert.equal(hub.tasks.length, 1, "有会话时前台必须建连");
    hub.last().fireOpen();
    const auth = sentFrames(hub.last()).find((frame) => frame.type === "admin.auth");
    assert.equal(
      (auth?.payload as { accessToken?: string }).accessToken,
      tokenPair("seeded").accessToken
    );
    assert.deepEqual(api.pathsRequested(), [], "有效会话不得触发刷新");
    session.dispose();
  });

  test("a session that expired in the background is rotated before the reconnect", async () => {
    const { api, hub, session } = wechatSessionFixture({ accessExpired: true });
    api.route(AUTH_PATHS.refresh, { statusCode: 200, data: authResponse("rotated", 600, 7_200) });

    session.onShow();
    await settle();
    assert.deepEqual(api.pathsRequested(), [AUTH_PATHS.refresh], "过期访问令牌必须先轮换");
    assert.equal(hub.tasks.length, 1);
    hub.last().fireOpen();

    const auth = sentFrames(hub.last()).find((frame) => frame.type === "admin.auth");
    assert.equal(
      (auth?.payload as { accessToken?: string }).accessToken,
      tokenPair("rotated").accessToken,
      "重连必须携带轮换后的令牌，而不是已过期的令牌"
    );
    assert.equal(session.connection.hasCredential(), true);
    session.dispose();
  });

  test("an expired session whose refresh is refused does not open a socket", async () => {
    const { api, hub, session } = wechatSessionFixture({ accessExpired: true });
    api.route(AUTH_PATHS.refresh, {
      statusCode: 401,
      data: { code: "unauthorized", message: "invalid or expired refresh token", retryable: false }
    });

    session.onShow();
    await settle();

    assert.equal(hub.tasks.length, 0, "无可刷新凭证时不得建连");
    assert.equal(session.auth.getAccessToken(), null);
    assert.equal(session.connection.hasCredential(), false);
    session.dispose();
  });

  test("a wechat login supersedes a DEV credential and enables the transport", async () => {
    // The DEV panel is only reachable in the local named environment.
    const { api, hub, session } = wechatSessionFixture({ override: "local" });
    // A DEV token may only exist in a local, operator-armed build; this proves precedence.
    session.dev.arm();
    assert.equal(session.dev.setToken(TOKEN).accepted, true);
    assert.equal(session.connection.hasCredential(), true);

    api.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("login", 600, 3_600) });
    const outcome = await session.auth.loginWithWeChat();

    assert.equal(outcome.ok, true);
    assert.equal(session.connection.hasToken(), false, "微信登录必须取代 DEV 令牌");
    assert.equal(session.connection.hasCredential(), true);
    session.connection.connect("微信管理员登录");
    hub.last().fireOpen();
    const auth = sentFrames(hub.last()).find((frame) => frame.type === "admin.auth");
    assert.equal(
      (auth?.payload as { accessToken?: string }).accessToken,
      tokenPair("login").accessToken
    );
    session.dispose();
  });

  test("logout clears the local session and the socket credential", async () => {
    const { api, session } = wechatSessionFixture();
    api.route(AUTH_PATHS.logout, { statusCode: 200, data: {} });
    const outcome = await session.auth.logout();
    assert.equal(outcome.localCleared, true);
    assert.equal(session.auth.getAccessToken(), null);
    assert.equal(session.connection.hasCredential(), false);
    session.dispose();
  });

  test("onHide cancels a background reconnect that was waiting on foreground refresh", async () => {
    const pair = tokenPair("seeded");
    const now = Date.now();
    const baseApi = createFakeAuthApi({
      storage: {
        [AUTH_SESSION_STORAGE_KEY]: {
          accessToken: pair.accessToken,
          refreshToken: pair.refreshToken,
          accessExpiresAtMs: now - 1_000,
          refreshExpiresAtMs: now + 7_200_000
        } satisfies AuthSessionRecord
      }
    });
    const gate: { release?: () => void } = {};
    const hub = createSocketHub();
    const wired: WechatApi = {
      ...baseApi,
      request<T>(req: RequestOptions): Promise<RequestResult<T>> {
        if (req.url.endsWith(AUTH_PATHS.refresh)) {
          return new Promise<RequestResult<T>>((resolve) => {
            gate.release = () =>
              resolve({ statusCode: 200, data: authResponse("rotated", 600, 7_200) as T });
          });
        }
        return baseApi.request<T>(req);
      },
      connectSocket: (socketOptions) => hub.createSocket(socketOptions.url)
    };
    const session = createAppSession({
      api: wired,
      environment: resolveEnvironment({ envVersion: "develop", override: "dev" }),
      clientVersion: "0.9.10",
      scheduler: createManualScheduler()
    });

    session.onShow();
    session.onHide();
    gate.release?.();
    await settle();

    assert.equal(hub.tasks.length, 0, "切后台后不得在刷新完成时偷偷建连");
    session.dispose();
  });

  test("restores the claimed host after restart without opening the console first", async () => {
    const pair = tokenPair("persisted-host");
    const now = Date.now();
    const sharedApi = createFakeAuthApi({
      storage: {
        [AUTH_SESSION_STORAGE_KEY]: {
          accessToken: pair.accessToken,
          refreshToken: pair.refreshToken,
          accessExpiresAtMs: now + 3_600_000,
          refreshExpiresAtMs: now + 7_200_000
        } satisfies AuthSessionRecord
      }
    });
    const hub1 = createSocketHub();
    const first = createAppSession({
      api: { ...sharedApi, connectSocket: (opts) => hub1.createSocket(opts.url) },
      environment: resolveEnvironment({ envVersion: "develop", override: "dev" }),
      clientVersion: "0.9.10",
      scheduler: createManualScheduler()
    });

    sharedApi.route(`${first.environment.httpBaseUrl}/v1/pairings/preview`, {
      statusCode: 200,
      data: {
        hostId: "host-wechat-1",
        displayName: "Fixture Mac",
        expiresAt: "2026-12-03T15:00:00.000Z"
      }
    });
    sharedApi.route(`${first.environment.httpBaseUrl}/v1/pairings/claim`, {
      statusCode: 200,
      data: { hostId: "host-wechat-1", displayName: "Fixture Mac" }
    });
    const runtime = createRecordingPageRuntime();
    const pairing = createPairingController({
      api: first.api,
      environment: first.environment,
      auth: first.auth,
      connection: first.connection,
      runtime,
      setData: () => undefined
    });
    pairing.start();
    assert.equal(pairing.submitManual("pair_fixture_001", "A".repeat(43)), true);
    await pairing.claim();

    assert.equal(pairing.getState().stage, "claimed");
    assert.equal(sharedApi.storage.get(HOST_TARGET_STORAGE_KEY), "host-wechat-1");
    assert.deepEqual(runtime.relaunches, [ROUTES.home]);
    pairing.dispose();
    first.dispose();

    const hub2 = createSocketHub();
    const restored = createAppSession({
      api: { ...sharedApi, connectSocket: (opts) => hub2.createSocket(opts.url) },
      environment: resolveEnvironment({ envVersion: "develop", override: "dev" }),
      clientVersion: "0.9.10",
      scheduler: createManualScheduler()
    });

    assert.equal(restored.connection.getHostId(), "host-wechat-1");
    restored.connection.signOut("logout");
    assert.equal(restored.connection.getHostId(), null);
    assert.equal(sharedApi.storage.has(HOST_TARGET_STORAGE_KEY), false);
    restored.dispose();
  });

  test("annual reviews survive a WeChat restart and credential rotation, but not logout", async () => {
    const api = createFakeAuthApi();
    const environment = resolveEnvironment({ envVersion: "develop", override: "dev" });
    api.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("year") });
    api.route(AUTH_PATHS.refresh, { statusCode: 200, data: authResponse("rotated") });
    const first = createAppSession({ api, environment });
    assert.ok((await first.auth.loginWithWeChat()).ok);
    const letter = { id: "letter-chat", runId: "letter-run", agentId: "writer" };
    first.connection.yearReviews.saveLetter(HOST_ID, 2026, letter);
    first.dispose();

    const restored = createAppSession({ api, environment });
    assert.ok(await restored.auth.refreshNow());
    assert.deepEqual(restored.connection.yearReviews.get(HOST_ID, 2026)?.letter, letter);
    await restored.auth.logout();
    assert.equal(restored.connection.yearReviews.get(HOST_ID, 2026), undefined);
    assert.doesNotMatch(JSON.stringify([...api.storage]), /letter-chat|letter-run/);
    restored.dispose();
  });

  test("DEV mode keeps its host target out of storage", () => {
    const devHost = createFakeWechatHost({ envVersion: "develop" });
    const devSession = createAppSession({
      api: createWechatApi(devHost),
      environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
      clientVersion: "0.9.10",
      scheduler: createManualScheduler()
    });
    devSession.dev.arm();
    devSession.dev.setHostId("host-dev-1");
    assert.equal(devHost.storage.has(HOST_TARGET_STORAGE_KEY), false);
    devSession.dispose();
  });
});

/**
 * Foreground socket + gated refresh. The old access token is valid long enough to bring the
 * socket online, then the stored record is expired while the HTTP response is held, and the
 * manual scheduler stands in for the Relay closing the old socket before a backoff tick.
 */
function gatedRefreshFixture() {
  const initial: AuthSessionRecord = {
    ...tokenPair("before-close"),
    accessExpiresAtMs: Date.now() + 3_600_000,
    refreshExpiresAtMs: Date.now() + 7_200_000
  };
  const baseApi = createFakeAuthApi({
    storage: { [AUTH_SESSION_STORAGE_KEY]: initial }
  });
  const gate: { release?: (response?: { statusCode: number; data: unknown }) => void } = {};
  const hub = createSocketHub();
  const api: WechatApi = {
    ...baseApi,
    request<T>(req: RequestOptions): Promise<RequestResult<T>> {
      if (req.url.endsWith(AUTH_PATHS.refresh)) {
        baseApi.requests.push(req);
        return new Promise<RequestResult<T>>((resolve) => {
          gate.release = (response) =>
            resolve(
              (response ?? {
                statusCode: 200,
                data: authResponse("after-close", 600, 7_200)
              }) as RequestResult<T>
            );
        });
      }
      return baseApi.request<T>(req);
    },
    connectSocket: (socketOptions) => hub.createSocket(socketOptions.url)
  };
  const scheduler = createManualScheduler();
  const session = createAppSession({
    api,
    environment: resolveEnvironment({ envVersion: "develop", override: "dev" }),
    clientVersion: "0.9.10",
    scheduler
  });
  return {
    api: baseApi,
    hub,
    scheduler,
    session,
    gate,
    expireAccess() {
      baseApi.storage.set(AUTH_SESSION_STORAGE_KEY, {
        ...initial,
        accessExpiresAtMs: Date.now() - 1_000
      } satisfies AuthSessionRecord);
    },
    /** Bring the singleton socket to `online` with the pre-refresh token. */
    async goOnline() {
      session.onShow();
      await settle();
      hub.last().fireOpen();
      hub.deliver(adminAuthOkFrame());
      assert.equal(session.connection.getSnapshot().status, "online");
      const auth = sentFrames(hub.last()).find((frame) => frame.type === "admin.auth");
      assert.equal(
        (auth?.payload as { accessToken?: string }).accessToken,
        tokenPair("before-close").accessToken
      );
    }
  };
}

describe("refresh landing after the old socket closed", () => {
  test("a successful rotation resumes the foreground connection once with the new token", async () => {
    const f = gatedRefreshFixture();
    await f.goOnline();

    f.expireAccess();
    const refreshing = f.session.auth.refreshNow();
    await settle();
    assert.deepEqual(f.api.pathsRequested(), [AUTH_PATHS.refresh]);

    // Relay closes the old socket normally before the HTTP 200 is released; the backoff tick
    // finds no usable credential, so the transport rests in `signedOut`.
    f.hub.last().fireClose(1000, "normal_close");
    f.scheduler.advance(60_000);
    assert.equal(f.session.connection.getSnapshot().status, "signedOut");
    assert.equal(f.session.connection.getSnapshot().signedOutForMissingCredential, true);
    assert.equal(f.hub.tasks.length, 1, "旧 socket 关闭时不得抢先建连");

    f.gate.release?.();
    assert.equal(await refreshing, true);
    await settle();

    assert.deepEqual(f.api.pathsRequested(), [AUTH_PATHS.refresh], "恢复不得额外发起刷新");
    assert.equal(f.hub.tasks.length, 2, "只建一个新 socket");
    const resumed = f.hub.last();
    resumed.fireOpen();
    const auth = sentFrames(resumed).find((frame) => frame.type === "admin.auth");
    assert.equal(
      (auth?.payload as { accessToken?: string }).accessToken,
      tokenPair("after-close").accessToken,
      "恢复连接必须携带新令牌"
    );
    f.session.dispose();
  });

  test("a refresh that lands while backgrounded does not reopen the socket", async () => {
    const f = gatedRefreshFixture();
    await f.goOnline();
    f.expireAccess();
    const refreshing = f.session.auth.refreshNow();
    await settle();

    f.hub.last().fireClose(1000, "normal_close"); // arms the backoff timer
    f.session.onHide(); // suspended before that timer fires
    f.scheduler.advance(60_000);
    assert.equal(f.session.connection.getSnapshot().status, "signedOut");
    assert.equal(f.hub.tasks.length, 1);

    f.gate.release?.();
    assert.equal(await refreshing, true);
    await settle();

    assert.equal(f.hub.tasks.length, 1, "后台完成刷新不得建连");
    f.session.dispose();
  });

  test("a refresh after an explicit close does not revive the session", async () => {
    const f = gatedRefreshFixture();
    await f.goOnline();
    f.expireAccess();
    const refreshing = f.session.auth.refreshNow();
    await settle();

    f.session.connection.close("用户主动关闭");
    assert.equal(f.session.connection.getSnapshot().status, "signedOut");
    assert.equal(f.session.connection.getSnapshot().signedOutForMissingCredential, false);

    f.gate.release?.();
    assert.equal(await refreshing, true);
    await settle();

    assert.equal(f.hub.tasks.length, 1, "主动关闭的会话不得被刷新复活");
    f.session.dispose();
  });

  test("a failed rotation after the close does not open a socket", async () => {
    const f = gatedRefreshFixture();
    await f.goOnline();
    f.expireAccess();
    const refreshing = f.session.auth.refreshNow();
    await settle();

    f.hub.last().fireClose(1000, "normal_close");
    f.scheduler.advance(60_000);
    f.gate.release?.({
      statusCode: 401,
      data: { code: "unauthorized", message: "invalid or expired refresh token", retryable: false }
    });
    assert.equal(await refreshing, false);
    await settle();

    assert.equal(f.hub.tasks.length, 1, "刷新失败不得建连");
    assert.equal(f.session.auth.getAccessToken(), null);
    f.session.dispose();
  });
});

describe("singleton", () => {
  test("the App session is created once and replaced only by an explicit reset", (t) => {
    t.after(() => {
      resetAppSession();
      resetWechatApi();
    });

    const host = createFakeWechatHost({ envVersion: "develop" });
    setWechatApi(createWechatApi(host));

    const first = getAppSession();
    assert.equal(getAppSession(), first, "同一启动周期内必须是单例");

    resetAppSession();
    const second = getAppSession();
    assert.notEqual(second, first, "reset 后必须重建");
    resetAppSession();
  });
});
