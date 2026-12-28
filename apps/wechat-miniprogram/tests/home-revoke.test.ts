/**
 * Computer removal via the host revoke endpoint.
 *
 * The revoke action is the only destructive write in the read-only stage. These tests drive the
 * production `AdminConnection` and assert the operator-visible contract:
 *
 * - only a WeChat-authenticated administrator is offered/allowed the action;
 * - the dangerous action always goes through a confirmation (a dismissed modal sends nothing);
 * - success clears the selected host, closes the socket and stops showing the host as online;
 * - 401 / 404 / network failures have distinct, explicit, non-secret messages;
 * - the access token appears in no page state, confirmation text or rendered output;
 * - two taps still produce exactly one request.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveEnvironment, type ResolvedEnvironment } from "../miniprogram/config/runtimeConfig";
import { createHomeController, type HomePageData } from "../miniprogram/pages/home/controller";
import { createOperatorTokenSession } from "../miniprogram/services/adminSession";
import { createAuthSession, type AuthSession } from "../miniprogram/services/authSession";
import { createDevConnectController } from "../miniprogram/services/devConnect";
import type {
  HostRevokeClient,
  HostRevokeFailure,
  HostRevokeOutcome
} from "../miniprogram/services/hostRevokeClient";
import { createWechatAuthTokenStore } from "../miniprogram/services/tokenStore";
import { createRecordingPageRuntime, type RecordedRuntime } from "./helpers/fakePageRuntime";
import { AUTH_PATHS, authResponse, createFakeAuthApi, tokenPair } from "./helpers/fakeAuthApi";
import { PAGE_HOST, createPageHarness, settle, type PageHarness } from "./helpers/pageHarness";

const ACCESS_TOKEN = tokenPair("revoke").accessToken;

interface RecordingRevokeClient extends HostRevokeClient {
  readonly calls: ReadonlyArray<{ readonly token: string; readonly hostId: string }>;
}

function successful(): HostRevokeOutcome {
  return { ok: true, value: { hostId: PAGE_HOST, revoked: true } };
}

function failed(failure: HostRevokeFailure): HostRevokeOutcome {
  return { ok: false, failure };
}

function recordingClient(
  responder: () => Promise<HostRevokeOutcome> = () => Promise.resolve(successful())
): RecordingRevokeClient {
  const calls: Array<{ token: string; hostId: string }> = [];
  return {
    httpBaseUrl: "http://127.0.0.1:8080",
    calls,
    async revoke(token: string | null, hostId: string) {
      calls.push({ token: typeof token === "string" ? token : "", hostId });
      return responder();
    }
  };
}

interface Fixture {
  readonly h: PageHarness;
  readonly auth: AuthSession;
  readonly runtime: RecordedRuntime;
  readonly client: RecordingRevokeClient;
  readonly renders: HomePageData[];
  readonly controller: ReturnType<typeof createHomeController>;
}

interface FixtureOptions {
  readonly client?: RecordingRevokeClient;
  /** Skip the WeChat login to model a DEV operator token or no credential. */
  readonly wechatLogin?: boolean;
}

function devController(h: PageHarness, environment: ResolvedEnvironment) {
  return createDevConnectController({
    target: h.connection,
    envName: "local",
    envVersion: "develop",
    httpBaseUrl: environment.httpBaseUrl,
    wsBaseUrl: environment.wsBaseUrl
  });
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
  const devSession = createOperatorTokenSession();
  const authApi = createFakeAuthApi();
  authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("revoke") });

  const auth = createAuthSession({
    api: authApi,
    environment,
    clientVersion: "0.0.0",
    tokenStore: createWechatAuthTokenStore(authApi),
    devSession
  });
  if (options.wechatLogin !== false) {
    const login = await auth.loginWithWeChat();
    assert.equal(login.ok, true, "the fixture must be a real WeChat admin session");
    assert.equal(auth.getState().mode, "wechat");
  }

  const h = createPageHarness({ credential: auth.credential, devSession });
  if (options.wechatLogin === false) {
    // A DEV operator build authenticates with the memory-only token, not a WeChat session.
    h.connection.setToken("dev-operator-token-abcdefghijklmnop");
  }
  h.connection.setHostId(PAGE_HOST);
  h.connection.connect("test");
  h.open();
  await h.pump();

  const runtime = createRecordingPageRuntime();
  const client = options.client ?? recordingClient();
  const renders: HomePageData[] = [];
  const controller = createHomeController({
    connection: h.connection,
    dev: devController(h, environment),
    auth,
    runtime,
    environmentName: "local",
    api: authApi,
    environment,
    revokeClient: client,
    setData: (data) => renders.push(data)
  });
  controller.start();
  await h.pump();
  return { h, auth, runtime, client, renders, controller };
}

function last(renders: readonly HomePageData[]): HomePageData {
  const value = renders[renders.length - 1];
  assert.ok(value !== undefined, "controller produced no view data");
  return value;
}

describe("host revoke availability", () => {
  test("is offered to the WeChat administrator for the selected host", async () => {
    const { renders, h } = await fixture();
    const data = last(renders);
    assert.equal(data.selectedHostId, PAGE_HOST);
    assert.equal(data.canRevokeHost, true);
    assert.equal(data.isDevConnection, false);
    assert.equal(h.connection.getHostId(), PAGE_HOST);
  });

  test("is not offered to a DEV operator token, and the action sends nothing", async () => {
    const { controller, runtime, client, renders } = await fixture({ wechatLogin: false });
    // The DEV fixture has no WeChat session; the transport still runs on the DEV token.
    assert.equal(last(renders).canRevokeHost, false);

    await controller.revokeHost();
    assert.equal(runtime.confirms.length, 0, "a non-admin must not even see the confirmation");
    assert.equal(client.calls.length, 0, "a non-admin must never reach the revoke endpoint");
    assert.equal(last(renders).revokeError, "请先使用微信登录，再删除电脑。");
  });

  test("is not offered without a selected host", async () => {
    const { h, controller, runtime, client, renders } = await fixture();
    h.connection.setHostId(null);
    await controller.revokeHost();
    assert.equal(last(renders).canRevokeHost, false);
    assert.equal(last(renders).selectedHostId, "");
    assert.equal(runtime.confirms.length, 0);
    assert.equal(client.calls.length, 0);
    assert.equal(last(renders).revokeError, "尚未选择电脑，无法删除。");
  });
});

describe("host revoke confirmation", () => {
  test("always asks first and sends nothing when the operator cancels", async () => {
    const { controller, runtime, client, renders, h } = await fixture();
    runtime.confirmResult = false;

    await controller.revokeHost();

    assert.equal(runtime.confirms.length, 1);
    assert.equal(runtime.confirms[0].title, "删除电脑");
    assert.match(runtime.confirms[0].content, /FreeBuddy 主机/);
    assert.ok(runtime.confirms[0].content.includes("只有重新扫码配对才能恢复"));
    assert.equal(client.calls.length, 0);
    assert.equal(h.connection.getHostId(), PAGE_HOST);
    assert.equal(h.connection.getSnapshot().status, "online");
    assert.equal(last(renders).revokeInFlight, false);
  });
});

describe("host revoke success", () => {
  test("clears the selected host, disconnects and stops showing it as online", async () => {
    const { controller, client, renders, h } = await fixture();
    const letter = { id: "letter", runId: "run", agentId: "agent" };
    h.connection.yearReviews.saveLetter(PAGE_HOST, 2026, letter);
    h.connection.yearReviews.saveLetter("another-host", 2026, letter);
    await controller.revokeHost();

    assert.equal(h.connection.yearReviews.get(PAGE_HOST, 2026), undefined);
    assert.deepEqual(h.connection.yearReviews.get("another-host", 2026)?.letter, letter);
    assert.deepEqual(client.calls, [{ token: ACCESS_TOKEN, hostId: PAGE_HOST }]);
    assert.equal(h.connection.getHostId(), null);
    assert.equal(h.connection.getSnapshot().status, "signedOut");
    assert.equal(h.stores.host.getState().host, null);

    const data = last(renders);
    assert.equal(data.hasHost, false);
    assert.equal(data.canRevokeHost, false);
    assert.equal(data.selectedHostId, "");
    assert.equal(data.revokeError, "");
    assert.match(data.revokeNotice, /FreeBuddy 主机/);
    assert.ok(data.revokeNotice.includes("重新扫码配对"));
    assert.equal(data.revokeInFlight, false);
  });

  test("the access token never enters page state, confirmation text or rendered output", async () => {
    const { controller, runtime, renders } = await fixture();
    await controller.revokeHost();

    assert.equal(JSON.stringify(renders).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(runtime.confirms).includes(ACCESS_TOKEN), false);
    assert.equal(JSON.stringify(runtime.toasts).includes(ACCESS_TOKEN), false);
  });
});

describe("host revoke failures", () => {
  const cases: ReadonlyArray<{
    readonly kind: "unauthorized" | "not_found" | "network";
    readonly message: string;
    readonly needle: string;
    readonly statusCode: number | null;
    readonly retryable: boolean;
  }> = [
    {
      kind: "unauthorized",
      message: "登录状态已失效（401），请重新登录后再删除电脑。",
      needle: "401",
      statusCode: 401,
      retryable: false
    },
    {
      kind: "not_found",
      message: "这台电脑不存在或已解除绑定（404），请刷新电脑列表。",
      needle: "404",
      statusCode: 404,
      retryable: false
    },
    {
      kind: "network",
      message: "网络异常，暂时无法确认删除结果。请检查网络后重试。",
      needle: "网络",
      statusCode: null,
      retryable: true
    }
  ];

  for (const item of cases) {
    test(`${item.kind} is shown explicitly and leaves the host selected`, async () => {
      const client = recordingClient(() =>
        Promise.resolve(
          failed({
            kind: item.kind,
            code: item.kind === "network" ? null : item.kind === "not_found" ? "not_found" : "unauthorized",
            message: item.message,
            retryable: item.retryable,
            statusCode: item.statusCode
          })
        )
      );
      const { controller, renders, h } = await fixture({ client });

      await controller.revokeHost();

      const data = last(renders);
      assert.equal(data.revokeError, item.message);
      assert.ok(data.revokeError.includes(item.needle));
      assert.equal(data.revokeNotice, "");
      assert.equal(data.revokeInFlight, false);
      // A failed revoke must not silently drop the binding or disconnect.
      assert.equal(h.connection.getHostId(), PAGE_HOST);
      assert.equal(h.connection.getSnapshot().status, "online");
      assert.equal(h.stores.host.getState().host?.hostId, PAGE_HOST);
    });
  }
});

describe("host revoke single-flight", () => {
  test("two taps produce exactly one request", async () => {
    let resolveOutcome: (outcome: HostRevokeOutcome) => void = () => undefined;
    const client = recordingClient(
      () =>
        new Promise<HostRevokeOutcome>((resolve) => {
          resolveOutcome = resolve;
        })
    );
    const { controller, runtime } = await fixture({ client });

    const first = controller.revokeHost();
    const second = controller.revokeHost();
    await settle();

    assert.equal(runtime.confirms.length, 1, "the second tap must not open a second modal");
    assert.equal(client.calls.length, 1);

    resolveOutcome(successful());
    await first;
    await second;
    assert.equal(client.calls.length, 1);
  });

  test("refreshes an expiring access token before calling revoke", async () => {
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const devSession = createOperatorTokenSession();
    const authApi = createFakeAuthApi();
    let now = 1_700_000_000_000;
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("initial", 60, 3_600) });
    authApi.route(AUTH_PATHS.refresh, { statusCode: 200, data: authResponse("refreshed", 600, 3_600) });

    const auth = createAuthSession({
      api: authApi,
      environment,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession,
      nowMs: () => now
    });
    assert.equal((await auth.loginWithWeChat()).ok, true);
    // Advance past the 60s expiry window while refresh token remains valid.
    now += 65_000;
    assert.equal(auth.getAccessToken(), null);
    assert.equal(auth.needsRefresh(), true);

    const h = createPageHarness({ credential: auth.credential, devSession });
    h.connection.setHostId(PAGE_HOST);
    const runtime = createRecordingPageRuntime();
    const client = recordingClient();
    const renders: HomePageData[] = [];
    const controller = createHomeController({
      connection: h.connection,
      dev: devController(h, environment),
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment,
      revokeClient: client,
      setData: (data) => renders.push(data)
    });
    controller.start();

    await controller.revokeHost();
    assert.deepEqual(client.calls, [{ token: tokenPair("refreshed").accessToken, hostId: PAGE_HOST }]);
    assert.equal(last(renders).revokeError, "");
    assert.ok(last(renders).revokeNotice.includes(PAGE_HOST));
  });
});
