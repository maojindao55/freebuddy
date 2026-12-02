/**
 * W4 pairing page controller tests.
 *
 * These drive the production controller, the production HTTP client and (in one case) the
 * production `AdminConnection` against deterministic doubles. The focus is the security boundary
 * the plan calls out explicitly:
 *
 * - a QR payload is admitted only through the frozen binding (scheme, version, length, no relay
 *   override), and a valid payload never changes the Relay endpoint;
 * - the secret is never part of the published state, even after a failure, and is dropped on
 *   success / terminal failures;
 * - expired, already-claimed, non-admin and network failures are distinguishable and have the
 *   right retry behaviour;
 * - claim is single-flight, and a successful claim can select exactly the returned host, after
 *   which the existing recovery layer requests the read-only snapshot.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import type { RequestOptions, RequestResult } from "../miniprogram/platform/wechatApi";
import { buildPairingQrPayload } from "../miniprogram/protocol/index";
import {
  createPairingController,
  MAX_PAIRING_QR_CHARS,
  type PairingPageData
} from "../miniprogram/pages/pairing/controller";
import { ROUTES } from "../miniprogram/services/pageViews";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { PAGE_HOST, createPageHarness } from "./helpers/pageHarness";

const SECRET = "cGFpcmluZy1zZWNyZXQtZml4dHVyZS1ieXRlcy0zMiE";
const PAIRING_ID = "pair_fixture_001";
const TOKEN = "admin-access-token-abcdefghijklmnopqrstuvwxyz";
const HOST_ID = "host_fixture_001";

type Responder = (options: RequestOptions) => Promise<RequestResult<unknown>>;

interface FixtureOptions {
  readonly token?: string | null;
  readonly responder?: Responder;
  readonly scanResult?: string;
  readonly scanError?: string;
}

function fixture(options: FixtureOptions = {}) {
  let token: string | null = options.token === undefined ? TOKEN : options.token;
  const authListeners = new Set<() => void>();
  const requests: RequestOptions[] = [];
  const selectedHosts: Array<string | null> = [];
  const connects: string[] = [];
  const renders: PairingPageData[] = [];

  const api = {
    request<T>(request: RequestOptions): Promise<RequestResult<T>> {
      requests.push(request);
      const responder =
        options.responder ??
        (() =>
          Promise.resolve({
            statusCode: 200,
            data: { hostId: HOST_ID, keyId: "key_fixture_001", displayName: "Fixture Mac" }
          }));
      return responder(request) as Promise<RequestResult<T>>;
    },
    async scanCode(): Promise<{ result: string }> {
      if (options.scanError !== undefined) {
        throw new Error(options.scanError);
      }
      return { result: options.scanResult ?? "" };
    }
  };

  const auth = {
    getAccessToken: () => token,
    subscribe(listener: () => void) {
      authListeners.add(listener);
      return () => {
        authListeners.delete(listener);
      };
    }
  };

  const connection = {
    setHostId(hostId: string | null) {
      selectedHosts.push(hostId);
      return { hostId, source: "explicit" };
    },
    getHostId: () => selectedHosts[selectedHosts.length - 1] ?? null,
    connect(reason: string) {
      connects.push(reason);
    }
  };

  const runtime = createRecordingPageRuntime();
  const controller = createPairingController({
    api,
    environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
    auth,
    connection,
    runtime,
    setData: (data) => renders.push(data)
  });

  return {
    auth,
    connection,
    controller,
    renders,
    requests,
    runtime,
    selectedHosts,
    connects,
    login(next: string | null) {
      token = next;
      for (const listener of [...authListeners]) {
        listener();
      }
    },
    last(): PairingPageData {
      const value = renders[renders.length - 1];
      assert.ok(value !== undefined, "controller produced no view data");
      return value;
    }
  };
}

function structuredError(statusCode: number, code: string, retryable = false): Responder {
  return () => Promise.resolve({ statusCode, data: { code, message: "server detail", retryable } });
}

describe("QR admission", () => {
  test("accepts only freebuddy-remote://pair/v1 with a bounded pairing id and secret", () => {
    const f = fixture();
    f.controller.start();

    const valid = buildPairingQrPayload(PAIRING_ID, SECRET);
    assert.equal(f.controller.submitPayload(valid), true);
    const state = f.last();
    assert.equal(state.stage, "ready");
    assert.equal(state.pairingId, PAIRING_ID);
    assert.equal(state.canClaim, true);
    assert.equal(JSON.stringify(state).includes(SECRET), false, "the secret must not enter page data");

    const rejected = [
      // Wrong scheme / version.
      `https://relay.example.com/pair/v1?pairingId=${PAIRING_ID}&secret=${SECRET}`,
      `freebuddy-remote://pair/v2?pairingId=${PAIRING_ID}&secret=${SECRET}`,
      `freebuddy-remote://other/v1?pairingId=${PAIRING_ID}&secret=${SECRET}`,
      // Extra query parameter tries to point at another Relay.
      `${valid}&relay=https://attacker.example.com`,
      // Short secret / missing fields.
      "freebuddy-remote://pair/v1?pairingId=pair_1&secret=AB12CD34",
      "freebuddy-remote://pair/v1?secret=" + SECRET,
      // Not a pairing payload at all.
      "hello",
      "x".repeat(MAX_PAIRING_QR_CHARS + 1)
    ];
    for (const payload of rejected) {
      assert.equal(f.controller.submitPayload(payload), false, payload.slice(0, 60));
      assert.equal(f.last().hasCandidate, false);
      assert.equal(f.last().stage, "error");
    }
  });

  test("a valid QR never changes the configured Relay", async () => {
    const f = fixture();
    f.controller.start();
    assert.equal(f.controller.submitPayload(buildPairingQrPayload(PAIRING_ID, SECRET)), true);
    await f.controller.claim();
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].url, "http://127.0.0.1:8080/v1/pairings/claim");
  });

  test("the scanner result goes through the same admission point", async () => {
    const f = fixture({ scanResult: buildPairingQrPayload(PAIRING_ID, SECRET) });
    f.controller.start();
    await f.controller.scan();
    assert.equal(f.last().stage, "ready");
    assert.equal(f.last().pairingId, PAIRING_ID);
  });

  test("a cancelled scanner is a warn state with a manual fallback", async () => {
    const f = fixture({ scanError: "scanCode:fail cancel" });
    f.controller.start();
    await f.controller.scan();
    assert.equal(f.last().stage, "error");
    assert.equal(f.last().tone, "warn");
    assert.equal(f.last().hasCandidate, false);
    assert.ok(f.last().message.includes("手动输入"));
  });
});

describe("manual pairing id + secret", () => {
  test("a valid pairing id + high-entropy secret is accepted", () => {
    const f = fixture();
    f.controller.start();
    assert.equal(f.controller.submitManual(PAIRING_ID, SECRET), true);
    assert.equal(f.last().stage, "ready");
    assert.equal(f.last().pairingId, PAIRING_ID);
  });

  test("a short code is not a secret and is refused locally", () => {
    const f = fixture();
    f.controller.start();
    assert.equal(f.controller.submitManual(PAIRING_ID, "AB12CD34"), false);
    assert.equal(f.last().hasCandidate, false);
    assert.equal(f.last().message.includes("AB12CD34"), false, "the input is not echoed");
  });
});

describe("claim outcomes", () => {
  test("a missing administrator credential sends nothing and explains why", async () => {
    const f = fixture({ token: null });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await f.controller.claim();
    assert.equal(f.requests.length, 0);
    assert.equal(f.last().stage, "error");
    assert.equal(f.last().hasCandidate, true, "the candidate survives so it can be retried after login");
    assert.ok(f.last().message.includes("登录"));
  });

  test("success reports the host, drops the secret and selects only the returned host", async () => {
    const f = fixture();
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await f.controller.claim();

    const state = f.last();
    assert.equal(state.stage, "claimed");
    assert.equal(state.hostId, HOST_ID);
    assert.equal(state.hostDisplayName, "Fixture Mac");
    assert.equal(state.hasCandidate, false);
    assert.equal(JSON.stringify(state).includes(SECRET), false);
    assert.deepEqual(f.selectedHosts, [HOST_ID]);
    assert.deepEqual(f.runtime.relaunches, []);

    f.controller.enterHost();
    assert.deepEqual(f.selectedHosts, [HOST_ID]);
    assert.equal(f.connects.length, 1);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);

    // A second claim cannot spend the pairing again.
    await f.controller.claim();
    assert.equal(f.requests.length, 1);
  });

  test("a claim reply after sign-out does not restore the host", async () => {
    const gate: { release?: (result: RequestResult<unknown>) => void } = {};
    const f = fixture({ responder: () => new Promise((resolve) => { gate.release = resolve; }) });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    const pending = f.controller.claim();
    assert.ok(gate.release);
    f.login(null);
    gate.release({ statusCode: 200, data: { hostId: HOST_ID, displayName: "Fixture Mac" } });
    await pending;

    assert.deepEqual(f.selectedHosts, []);
    assert.equal(f.last().canEnterHost, false);
    assert.equal(f.last().hasCandidate, false);
  });

  test("claim is single-flight", async () => {
    const gate: { release?: () => void } = {};
    const f = fixture({
      responder: () =>
        new Promise<RequestResult<unknown>>((resolve) => {
          gate.release = () =>
            resolve({
              statusCode: 200,
              data: { hostId: HOST_ID, displayName: "Fixture Mac" }
            });
        })
    });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);

    const first = f.controller.claim();
    const second = f.controller.claim();
    assert.equal(f.requests.length, 1, "a double tap must not send two claims");
    gate.release?.();
    await Promise.all([first, second]);
    assert.equal(f.requests.length, 1);
    assert.equal(f.last().stage, "claimed");
  });

  test("reset and replacement wait for the current claim to settle", async () => {
    const gate: { release?: (result: RequestResult<unknown>) => void } = {};
    const f = fixture({ responder: () => new Promise((resolve) => { gate.release = resolve; }) });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    const first = f.controller.claim();
    assert.ok(gate.release);
    assert.equal(f.last().canSubmit, false);

    const replacementId = "pair_fixture_002";
    assert.equal(f.controller.reset(), false);
    assert.equal(f.last().stage, "claiming");
    assert.equal(f.last().pairingId, PAIRING_ID);
    assert.equal(f.controller.submitManual(replacementId, SECRET), false);
    assert.equal(f.controller.submitPayload(buildPairingQrPayload(replacementId, SECRET)), false);
    await f.controller.claim();
    assert.equal(f.requests.length, 1);

    gate.release({ statusCode: 200, data: { hostId: HOST_ID, displayName: "Fixture Mac" } });
    await first;
    assert.deepEqual(f.selectedHosts, [HOST_ID]);

    assert.equal(f.controller.reset(), true);
    assert.equal(f.last().stage, "idle");
    assert.equal(f.controller.submitManual(replacementId, SECRET), true);
    const second = f.controller.claim();
    assert.deepEqual(f.requests[1].data, { pairingId: replacementId, secret: SECRET });
    gate.release({ statusCode: 200, data: { hostId: "host_fixture_002", displayName: "Second Mac" } });
    await second;
    assert.equal(f.connection.getHostId(), "host_fixture_002");
    assert.deepEqual(f.selectedHosts, [HOST_ID, "host_fixture_002"]);
  });

  test("expired pairing is terminal and requires a new QR", async () => {
    const f = fixture({ responder: structuredError(408, "request_expired") });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await f.controller.claim();
    assert.equal(f.last().stage, "error");
    assert.equal(f.last().hasCandidate, false);
    assert.equal(f.last().canRetry, false);
    assert.ok(f.last().message.includes("过期"));
  });

  test("already claimed is terminal and distinct from expiry", async () => {
    const f = fixture({ responder: structuredError(409, "conflict") });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await f.controller.claim();
    assert.equal(f.last().hasCandidate, false);
    assert.ok(f.last().message.includes("已被领取"));
  });

  test("a non-administrator is refused and no host is selected", async () => {
    const f = fixture({ responder: structuredError(403, "forbidden") });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await f.controller.claim();
    assert.equal(f.last().stage, "error");
    assert.equal(f.last().hasCandidate, false);
    assert.ok(f.last().message.includes("不是唯一管理员"));
    assert.equal(f.selectedHosts.length, 0);
  });

  test("a network failure keeps a retry path without exposing the secret", async () => {
    let attempts = 0;
    const f = fixture({
      responder: () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new Error(`offline ${SECRET}`));
        }
        return Promise.resolve({
          statusCode: 200,
          data: { hostId: HOST_ID, displayName: "Fixture Mac" }
        });
      }
    });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await f.controller.claim();

    const failed = f.last();
    assert.equal(failed.stage, "error");
    assert.equal(failed.canRetry, true);
    assert.equal(failed.hasCandidate, true);
    assert.equal(failed.tone, "warn");
    assert.ok(failed.message.includes("网络"));
    assert.equal(JSON.stringify(failed).includes(SECRET), false);

    await f.controller.claim();
    assert.equal(f.last().stage, "claimed");
    assert.equal(f.requests.length, 2);
  });

  test("refuses DEV mode and refreshes an expiring WeChat token before claiming", async () => {
    const devF = fixture();
    (devF.auth as unknown as { getState: () => { mode: string } }).getState = () => ({ mode: "dev" });
    devF.controller.start();
    devF.controller.submitManual(PAIRING_ID, SECRET);
    assert.equal(devF.last().hasCredential, false);
    assert.equal(devF.last().canClaim, false);
    await devF.controller.claim();
    assert.equal(devF.requests.length, 0);
    assert.equal(devF.last().stage, "error");

    let currentToken: string | null = null;
    let refreshCalls = 0;
    const requests: RequestOptions[] = [];
    const renders: PairingPageData[] = [];
    const controller = createPairingController({
      api: {
        request<T>(request: RequestOptions): Promise<RequestResult<T>> {
          requests.push(request);
          return Promise.resolve({
            statusCode: 200,
            data: { hostId: HOST_ID, displayName: "Refreshed Mac" }
          }) as Promise<RequestResult<T>>;
        },
        scanCode: () => Promise.resolve({ result: "" })
      },
      environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
      auth: {
        getAccessToken: () => currentToken,
        subscribe: () => () => undefined,
        getState: () => ({ mode: "wechat" }),
        needsRefresh: () => currentToken === null,
        async refreshNow() {
          refreshCalls += 1;
          currentToken = "fresh-access-token-after-rotation";
          return true;
        }
      },
      connection: {
        setHostId: () => ({ hostId: HOST_ID, source: "explicit" }),
        getHostId: () => null,
        connect: () => undefined
      },
      runtime: createRecordingPageRuntime(),
      setData: (data) => renders.push(data)
    });

    controller.start();
    controller.submitManual(PAIRING_ID, SECRET);
    assert.equal(renders[renders.length - 1].canClaim, true);
    await controller.claim();

    assert.equal(refreshCalls, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].header?.Authorization, "Bearer fresh-access-token-after-rotation");
    assert.equal(renders[renders.length - 1].stage, "claimed");
  });

  test("reset and dispose clear the candidate", () => {
    const f = fixture();
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    f.controller.reset();
    assert.equal(f.last().stage, "idle");
    assert.equal(f.last().hasCandidate, false);
    assert.equal(f.last().showReset, false);

    f.controller.submitManual(PAIRING_ID, SECRET);
    const count = f.renders.length;
    f.controller.dispose();
    assert.equal(f.renders.length, count, "a disposed page must not be written to");
    assert.equal(f.controller.getState().hasCandidate, false);
  });
});

describe("snapshot recovery after host selection", () => {
  test("selecting the claimed host makes the production recovery layer request the snapshot", async () => {
    const harness = createPageHarness();
    // The harness must have a usable credential before `connect()` will create a socket.
    harness.connection.setToken("pairing-snapshot-token");
    const renders: PairingPageData[] = [];
    const runtime = createRecordingPageRuntime();
    const auth = {
      getAccessToken: () => TOKEN,
      subscribe: () => () => undefined
    };

    const controller = createPairingController({
      api: {
        request<T>(request: RequestOptions): Promise<RequestResult<T>> {
          assert.equal(request.url, "http://127.0.0.1:8080/v1/pairings/claim");
          return Promise.resolve({
            statusCode: 200,
            data: { hostId: PAGE_HOST, displayName: "FreeBuddy 主机" }
          }) as Promise<RequestResult<T>>;
        },
        scanCode: () => Promise.resolve({ result: "" })
      },
      environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
      auth,
      connection: harness.connection,
      runtime,
      setData: (data) => renders.push(data)
    });

    controller.start();
    controller.submitManual(PAIRING_ID, SECRET);
    await controller.claim();
    assert.equal(controller.getState().stage, "claimed");

    controller.enterHost();
    assert.equal(harness.connection.getHostId(), PAGE_HOST);
    assert.deepEqual(runtime.relaunches, [ROUTES.home]);

    // The socket connects; `auth.ok` runs the normal baseline path.
    harness.open();
    await harness.pump();
    assert.equal(harness.requests("sync.snapshot").length, 1, "claim selection must recover a snapshot");
    assert.notEqual(harness.stores.host.getState().host, null);

    controller.dispose();
  });
});
