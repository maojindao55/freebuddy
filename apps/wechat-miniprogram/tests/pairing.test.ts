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

import { redactText } from "../miniprogram/utils/redact";
import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import type { RequestOptions, RequestResult } from "../miniprogram/platform/wechatApi";
import { buildPairingQrPayload, buildWeChatPairingQrPayload } from "../miniprogram/protocol/index";
import { createProfileClient } from "../miniprogram/services/profileClient";
import { createAuthSession } from "../miniprogram/services/authSession";
import { createDevConnectController } from "../miniprogram/services/devConnect";
import { createOperatorTokenSession } from "../miniprogram/services/adminSession";
import { createWechatAuthTokenStore } from "../miniprogram/services/tokenStore";
import { createHomeController, type HomePageData } from "../miniprogram/pages/home/controller";
import {
  createPairingController,
  MAX_PAIRING_QR_CHARS,
  type PairingPageData
} from "../miniprogram/pages/pairing/controller";
import { ROUTES } from "../miniprogram/services/pageViews";
import { AUTH_PATHS, authResponse, createFakeAuthApi } from "./helpers/fakeAuthApi";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import {
  conversationSummary,
  requestErrorFrame,
  rpcResponseFrame,
  snapshotPayload
} from "./helpers/fakeTransport";
import { PAGE_HOST, createPageHarness, settle } from "./helpers/pageHarness";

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

function defaultResponder(options: RequestOptions): Promise<RequestResult<unknown>> {
  if (options.url.endsWith("/v1/pairings/preview")) {
    return Promise.resolve({
      statusCode: 200,
      data: {
        hostId: HOST_ID,
        displayName: "Fixture Mac",
        expiresAt: "2026-12-03T15:00:00.000Z"
      }
    });
  }
  if (options.url.endsWith("/v1/hosts")) {
    return Promise.resolve({
      statusCode: 200,
      data: { hosts: [] }
    });
  }
  return Promise.resolve({
    statusCode: 200,
    data: { hostId: HOST_ID, keyId: "key_fixture_001", displayName: "Fixture Mac" }
  });
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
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
      const responder = options.responder ?? defaultResponder;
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
  test("accepts only freebuddy-remote://pair/v1 with a bounded pairing id and secret", async () => {
    const f = fixture();
    f.controller.start();

    const valid = buildPairingQrPayload(PAIRING_ID, SECRET);
    assert.equal(f.controller.submitPayload(valid), true);
    await flush();
    const state = f.last();
    assert.equal(state.stage, "ready");
    assert.equal(state.pairingId, PAIRING_ID);
    assert.equal(state.hasCandidate, true);
    assert.equal(state.computerName, "Fixture Mac");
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
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[0].url, "http://127.0.0.1:8080/v1/pairings/preview");
    assert.equal(f.requests[1].url, "http://127.0.0.1:8080/v1/pairings/claim");
  });

  test("the scanner result goes through the same admission point", async () => {
    const f = fixture({ scanResult: buildPairingQrPayload(PAIRING_ID, SECRET) });
    f.controller.start();
    await f.controller.scan();
    assert.equal(f.last().stage, "ready");
    assert.equal(f.last().pairingId, PAIRING_ID);
    assert.equal(f.last().computerName, "Fixture Mac");
  });

  test("signed-out scan is a no-op and cancelled scanner falls back to manual input", async () => {
    const signedOut = fixture({ token: null, scanResult: buildPairingQrPayload(PAIRING_ID, SECRET) });
    signedOut.controller.start();
    await signedOut.controller.scan();
    assert.equal(signedOut.requests.length, 0);
    assert.equal(signedOut.last().stage, "idle");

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
  test("a valid pairing id + high-entropy secret is accepted", async () => {
    const f = fixture();
    f.controller.start();
    assert.equal(f.controller.submitManual(PAIRING_ID, SECRET), true);
    await flush();
    assert.equal(f.last().stage, "ready");
    assert.equal(f.last().pairingId, PAIRING_ID);
    assert.equal(f.last().computerName, "Fixture Mac");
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
    assert.equal(f.last().hasCredential, false);
    assert.equal(f.last().canScan, false);
    assert.equal(f.last().canSubmit, false);
    assert.equal(f.last().canClaim, false);
    f.controller.submitManual(PAIRING_ID, SECRET);
    await f.controller.claim();
    assert.equal(f.requests.length, 0);
    assert.equal(f.last().stage, "error");
    assert.ok(f.last().message.includes("登录"));
  });

  test("success reports the host, drops the secret and auto-enters the returned host", async () => {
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
    assert.equal(f.connects.length, 1);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);

    // enterHost is idempotent after automatic entry.
    f.controller.enterHost();
    assert.deepEqual(f.selectedHosts, [HOST_ID]);
    assert.equal(f.connects.length, 1);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);

    // A second claim cannot spend the pairing again.
    await f.controller.claim();
    assert.equal(f.requests.length, 2);
  });

  test("a claim reply after sign-out does not restore the host", async () => {
    const gate: { release?: (result: RequestResult<unknown>) => void } = {};
    const f = fixture({
      responder: (req) => {
        if (req.url.endsWith("/v1/pairings/preview")) {
          return defaultResponder(req);
        }
        return new Promise((resolve) => {
          gate.release = resolve;
        });
      }
    });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await flush();
    const pending = f.controller.claim();
    await flush();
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
      responder: (req) => {
        if (req.url.endsWith("/v1/pairings/preview")) {
          return defaultResponder(req);
        }
        return new Promise<RequestResult<unknown>>((resolve) => {
          gate.release = () =>
            resolve({
              statusCode: 200,
              data: { hostId: HOST_ID, displayName: "Fixture Mac" }
            });
        });
      }
    });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await flush();

    const first = f.controller.claim();
    const second = f.controller.claim();
    await flush();
    assert.equal(f.requests.filter((r) => r.url.endsWith("/claim")).length, 1, "a double tap must not send two claims");
    gate.release?.();
    await Promise.all([first, second]);
    assert.equal(f.requests.filter((r) => r.url.endsWith("/claim")).length, 1);
    assert.equal(f.last().stage, "claimed");
  });

  test("reset and replacement wait for the current claim to settle", async () => {
    const gate: { release?: (result: RequestResult<unknown>) => void } = {};
    const f = fixture({
      responder: (req) => {
        if (req.url.endsWith("/v1/pairings/preview")) {
          return Promise.resolve({
            statusCode: 200,
            data: {
              hostId: req.data && (req.data as { pairingId?: string }).pairingId === "pair_fixture_002" ? "host_fixture_002" : HOST_ID,
              displayName: "Fixture Mac",
              expiresAt: "2026-12-03T15:00:00.000Z"
            }
          });
        }
        return new Promise((resolve) => {
          gate.release = resolve;
        });
      }
    });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await flush();
    const first = f.controller.claim();
    await flush();
    assert.ok(gate.release);
    assert.equal(f.last().canSubmit, false);

    const replacementId = "pair_fixture_002";
    assert.equal(f.controller.reset(), false);
    assert.equal(f.last().stage, "claiming");
    assert.equal(f.last().pairingId, PAIRING_ID);
    assert.equal(f.controller.submitManual(replacementId, SECRET), false);
    assert.equal(f.controller.submitPayload(buildPairingQrPayload(replacementId, SECRET)), false);
    await f.controller.claim();
    assert.equal(f.requests.filter((r) => r.url.endsWith("/claim")).length, 1);

    gate.release({ statusCode: 200, data: { hostId: HOST_ID, displayName: "Fixture Mac" } });
    await first;
    assert.deepEqual(f.selectedHosts, [HOST_ID]);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);

    assert.equal(f.controller.reset(), true);
    assert.equal(f.last().stage, "idle");
    assert.equal(f.controller.submitManual(replacementId, SECRET), true);
    await flush();
    const second = f.controller.claim();
    await flush();
    const claimRequests = f.requests.filter((r) => r.url.endsWith("/claim"));
    assert.deepEqual(claimRequests[1].data, { pairingId: replacementId, secret: SECRET });
    gate.release({ statusCode: 200, data: { hostId: "host_fixture_002", displayName: "Second Mac" } });
    await second;
    assert.equal(f.connection.getHostId(), "host_fixture_002");
    assert.deepEqual(f.selectedHosts, [HOST_ID, "host_fixture_002"]);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home, ROUTES.home]);
  });

  test("expired pairing is terminal and requires a new QR", async () => {
    const f = fixture({ responder: structuredError(408, "request_expired") });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await flush();
    assert.equal(f.last().stage, "error");
    assert.equal(f.last().hasCandidate, false);
    assert.equal(f.last().canRetry, false);
    assert.ok(f.last().message.includes("过期"));
  });

  test("already claimed is terminal and distinct from expiry", async () => {
    const f = fixture({ responder: structuredError(409, "conflict") });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await flush();
    assert.equal(f.last().stage, "error");
    assert.equal(f.last().hasCandidate, false);
    assert.equal(f.last().canRetry, false);
    assert.ok(f.last().message.includes("已被领取"));
  });

  test("a non-administrator is refused and no host is selected", async () => {
    const f = fixture({ responder: structuredError(403, "forbidden") });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await flush();
    assert.equal(f.last().stage, "error");
    assert.equal(f.last().hasCandidate, false);
    assert.ok(f.last().message.includes("无法使用远程连接"));
    assert.equal(f.selectedHosts.length, 0);
  });

  test("network failures on preview and claim keep a retry path and recover via GET /v1/hosts", async () => {
    let previewAttempts = 0;
    let claimAttempts = 0;
    const f = fixture({
      responder: (req) => {
        if (req.url.endsWith("/v1/pairings/preview")) {
          previewAttempts += 1;
          if (previewAttempts === 1) {
            return Promise.reject(new Error(`offline ${SECRET}`));
          }
          return defaultResponder(req);
        }
        if (req.url.endsWith("/v1/pairings/claim")) {
          claimAttempts += 1;
          return Promise.reject(new Error(`claim drop ${SECRET}`));
        }
        if (req.url.endsWith("/v1/hosts")) {
          return Promise.resolve({
            statusCode: 200,
            data: { hosts: [{ hostId: HOST_ID, displayName: "Fixture Mac", online: false }] }
          });
        }
        return defaultResponder(req);
      }
    });
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await flush();

    const previewFailed = f.last();
    assert.equal(previewFailed.stage, "error");
    assert.equal(previewFailed.canRetry, true);
    assert.equal(previewFailed.hasCandidate, false);
    assert.equal(previewFailed.tone, "warn");
    assert.ok(previewFailed.message.includes("网络"));
    assert.equal(JSON.stringify(previewFailed).includes(SECRET), false);

    // Retry preview via retry().
    await f.controller.retry();
    assert.equal(f.last().stage, "ready");
    assert.equal(f.last().hasCandidate, true);

    // Claim drops on network after server accepted; GET /v1/hosts confirms the binding.
    await f.controller.claim();
    assert.equal(claimAttempts, 1);
    assert.equal(f.last().stage, "claimed");
    assert.equal(f.connection.getHostId(), HOST_ID);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);
  });

  test("401 during preview or claim invokes handleAuthRejected and retries once", async () => {
    let token = "expired-token-01234567890123456789012345";
    let rejectedCalls = 0;
    let previewCalls = 0;
    let claimCalls = 0;
    const renders: PairingPageData[] = [];
    const runtime = createRecordingPageRuntime();

    const controller = createPairingController({
      api: {
        request<T>(req: RequestOptions): Promise<RequestResult<T>> {
          const authHdr = req.header?.Authorization;
          if (req.url.endsWith("/v1/pairings/preview")) {
            previewCalls += 1;
            if (authHdr === "Bearer expired-token-01234567890123456789012345") {
              return Promise.resolve({ statusCode: 401, data: { code: "unauthorized", message: "expired", retryable: false } }) as Promise<RequestResult<T>>;
            }
            return defaultResponder(req) as Promise<RequestResult<T>>;
          }
          if (req.url.endsWith("/v1/pairings/claim")) {
            claimCalls += 1;
            if (claimCalls === 1) {
              return Promise.resolve({ statusCode: 401, data: { code: "unauthorized", message: "expired", retryable: false } }) as Promise<RequestResult<T>>;
            }
            return defaultResponder(req) as Promise<RequestResult<T>>;
          }
          return defaultResponder(req) as Promise<RequestResult<T>>;
        },
        scanCode: () => Promise.resolve({ result: "" })
      },
      environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
      auth: {
        getAccessToken: () => token,
        subscribe: () => () => undefined,
        getState: () => ({ mode: "wechat" }),
        async handleAuthRejected() {
          rejectedCalls += 1;
          token = `rotated-token-${rejectedCalls}-01234567890123456789`;
          return true;
        }
      },
      connection: {
        setHostId: () => ({ hostId: HOST_ID, source: "explicit" }),
        getHostId: () => HOST_ID,
        connect: () => undefined
      },
      runtime,
      setData: (data) => renders.push(data)
    });

    controller.start();
    controller.submitManual(PAIRING_ID, SECRET);
    await flush();
    assert.equal(previewCalls, 2);
    assert.equal(rejectedCalls, 1);
    assert.equal(controller.getState().stage, "ready");

    await controller.claim();
    assert.equal(claimCalls, 2);
    assert.equal(rejectedCalls, 2);
    assert.equal(controller.getState().stage, "claimed");
  });

  test("refuses DEV mode and refreshes an expiring WeChat token before claiming", async () => {
    const devF = fixture();
    (devF.auth as unknown as { getState: () => { mode: string } }).getState = () => ({ mode: "dev" });
    devF.controller.start();
    devF.controller.submitManual(PAIRING_ID, SECRET);
    await flush();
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
          return defaultResponder(request) as Promise<RequestResult<T>>;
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
    await flush();
    assert.equal(renders[renders.length - 1].canClaim, true);
    await controller.claim();

    assert.equal(refreshCalls, 1);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, "http://127.0.0.1:8080/v1/pairings/preview");
    assert.equal(requests[1].url, "http://127.0.0.1:8080/v1/pairings/claim");
    assert.equal(requests[1].header?.Authorization, "Bearer fresh-access-token-after-rotation");
    assert.equal(renders[renders.length - 1].stage, "claimed");
  });

  test("reset and dispose clear the candidate", async () => {
    const f = fixture();
    f.controller.start();
    f.controller.submitManual(PAIRING_ID, SECRET);
    await flush();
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
          if (request.url.endsWith("/v1/pairings/preview")) {
            return Promise.resolve({
              statusCode: 200,
              data: { hostId: PAGE_HOST, displayName: "FreeBuddy 主机", expiresAt: "2026-12-03T15:00:00.000Z" }
            }) as Promise<RequestResult<T>>;
          }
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
    await flush();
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

  test("claim while desktop is still connecting shows awaiting state without error banner and auto-recovers once host comes online", async () => {
    const devSession = createOperatorTokenSession();
    const authApi = createFakeAuthApi();
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("pair-home", 600, 3_600) });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    const runtime = createRecordingPageRuntime();
    let computerOnline = false;
    let listCalls = 0;

    const pairing = createPairingController({
      api: {
        request<T>(request: RequestOptions): Promise<RequestResult<T>> {
          if (request.url.endsWith("/v1/pairings/preview")) {
            return Promise.resolve({
              statusCode: 200,
              data: { hostId: PAGE_HOST, displayName: "FreeBuddy Mac", expiresAt: "2026-12-03T15:00:00.000Z" }
            }) as Promise<RequestResult<T>>;
          }
          return Promise.resolve({
            statusCode: 200,
            data: { hostId: PAGE_HOST, displayName: "FreeBuddy Mac" }
          }) as Promise<RequestResult<T>>;
        },
        scanCode: () => Promise.resolve({ result: "" })
      },
      environment,
      auth,
      connection: h.connection,
      runtime,
      setData: () => undefined
    });

    pairing.start();
    pairing.submitManual(PAIRING_ID, SECRET);
    await flush();
    await pairing.claim();
    assert.deepEqual(runtime.relaunches, [ROUTES.home]);
    assert.equal(h.connection.isAwaitingPairedHost(PAGE_HOST), true);

    const homeRenders: HomePageData[] = [];
    const home = createHomeController({
      connection: h.connection,
      dev: createDevConnectController({
        target: h.connection,
        envName: "local",
        envVersion: "develop",
        httpBaseUrl: "http://127.0.0.1:8080",
        wsBaseUrl: "ws://127.0.0.1:8080"
      }),
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment,
      preloadConversations: true,
      listComputers: async () => {
        listCalls += 1;
        return {
          ok: true,
          value: {
            hosts: [{ hostId: PAGE_HOST, displayName: "FreeBuddy Mac", online: computerOnline }]
          }
        };
      },
      setData: (data) => homeRenders.push(data)
    });

    home.start();
    h.open();
    await settle();

    // Desktop is not connected to Relay yet: initial snapshot, status, and conversation list all get host_offline.
    const snap1 = h.requests("sync.snapshot").at(-1);
    const status1 = h.requests("host.status").at(-1);
    const conv1 = h.requests("conversation.list").at(-1);
    assert.ok(snap1 && status1 && conv1);
    h.hub.deliver(requestErrorFrame(snap1.id as string, "host_offline", PAGE_HOST));
    h.hub.deliver(requestErrorFrame(status1.id as string, "host_offline", PAGE_HOST));
    h.hub.deliver(requestErrorFrame(conv1.id as string, "host_offline", PAGE_HOST));
    await settle();

    const waiting = homeRenders.at(-1)!;
    assert.equal(waiting.hasHost, false);
    assert.equal(waiting.awaitingPairedHost, true);
    assert.equal(waiting.hostStatusError, null, "newly paired host waiting for desktop must not flash host_offline banner");
    assert.match(waiting.hostSubtitle, /配对已成功/);

    // Advance through 250ms + 500ms + 1000ms while still offline, then desktop connects before 1500ms retry.
    for (const [idx, step] of [250, 500, 1_000].entries()) {
      h.advance(step);
      const snapshots = h.requests("sync.snapshot");
      assert.equal(snapshots.length, idx + 2);
      const pendingSnap = snapshots.at(-1)!;
      h.hub.deliver(requestErrorFrame(pendingSnap.id as string, "host_offline", PAGE_HOST));
      await settle();
    }

    computerOnline = true;
    h.advance(1_500);
    const recoveredSnaps = h.requests("sync.snapshot");
    assert.equal(recoveredSnaps.length, 5);
    const recoveredSnap = recoveredSnaps.at(-1)!;
    h.hub.deliver(
      rpcResponseFrame(
        PAGE_HOST,
        recoveredSnap.id as string,
        snapshotPayload(PAGE_HOST, 0, { conversations: [conversationSummary({ conversationId: "c1", title: "Alpha" })] })
      )
    );
    await settle();

    // Online snapshot automatically clears awaiting state and triggers fresh conversation list + computers list.
    const convRequests = h.requests("conversation.list");
    assert.equal(convRequests.length, 2, "recovery from offline must re-fetch conversations");
    const convRetry = convRequests.at(-1)!;
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, convRetry.id as string, {
        items: [conversationSummary({ conversationId: "c1", title: "Alpha" })],
        nextCursor: null,
        unreadConversations: { c1: { kind: "success", at: "2026-09-14T10:00:00.000Z" } }
      })
    );
    await settle();

    const ready = homeRenders.at(-1)!;
    assert.equal(ready.hasHost, true);
    assert.equal(ready.hostTone, "ok");
    assert.equal(ready.awaitingPairedHost, false);
    assert.equal(ready.hostStatusError, null);
    assert.equal(ready.unreadConversations.length, 1);
    assert.equal(listCalls, 2);
    assert.equal(ready.computers[0]?.online, true);

    home.stop();
    pairing.dispose();
  });

  test("exhausted pairing retries reveal hostStatusError and Home reconnect() re-requests snapshot while socket is online", async () => {
    const devSession = createOperatorTokenSession();
    const authApi = createFakeAuthApi();
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment,
      clientVersion: "0.0.0",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("pair-exhaust", 600, 3_600) });
    await auth.loginWithWeChat();

    const h = createPageHarness({ credential: auth.credential, devSession });
    const runtime = createRecordingPageRuntime();
    const pairing = createPairingController({
      api: {
        request<T>(request: RequestOptions): Promise<RequestResult<T>> {
          if (request.url.endsWith("/v1/pairings/preview")) {
            return Promise.resolve({
              statusCode: 200,
              data: { hostId: PAGE_HOST, displayName: "FreeBuddy Mac", expiresAt: "2026-12-03T15:00:00.000Z" }
            }) as Promise<RequestResult<T>>;
          }
          return Promise.resolve({
            statusCode: 200,
            data: { hostId: PAGE_HOST, displayName: "FreeBuddy Mac" }
          }) as Promise<RequestResult<T>>;
        },
        scanCode: () => Promise.resolve({ result: "" })
      },
      environment,
      auth,
      connection: h.connection,
      runtime,
      setData: () => undefined
    });

    pairing.start();
    pairing.submitManual(PAIRING_ID, SECRET);
    await flush();
    await pairing.claim();

    const homeRenders: HomePageData[] = [];
    const home = createHomeController({
      connection: h.connection,
      dev: createDevConnectController({
        target: h.connection,
        envName: "local",
        envVersion: "develop",
        httpBaseUrl: "http://127.0.0.1:8080",
        wsBaseUrl: "ws://127.0.0.1:8080"
      }),
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment,
      setData: (data) => homeRenders.push(data)
    });

    home.start();
    h.open();
    await settle();

    const initialStatus = h.requests("host.status").at(-1);
    assert.ok(initialStatus);
    h.hub.deliver(requestErrorFrame(initialStatus.id as string, "host_offline", PAGE_HOST));

    for (const delay of [250, 500, 1_000, 1_500, 2_000, 3_000, 3_000, 4_000]) {
      const snap = h.requests("sync.snapshot").at(-1);
      assert.ok(snap);
      h.hub.deliver(requestErrorFrame(snap.id as string, "host_offline", PAGE_HOST));
      await settle();
      h.advance(delay);
    }
    const finalSnap = h.requests("sync.snapshot").at(-1);
    assert.ok(finalSnap);
    h.hub.deliver(requestErrorFrame(finalSnap.id as string, "host_offline", PAGE_HOST));
    await settle();

    const exhausted = homeRenders.at(-1)!;
    assert.equal(exhausted.awaitingPairedHost, false);
    assert.equal(exhausted.hostStatusError, "主机离线");

    // Socket is still online; operator taps reconnect/retry button and desktop is now online.
    const snapsBefore = h.requests("sync.snapshot").length;
    const statusBefore = h.requests("host.status").length;
    home.reconnect();
    assert.equal(h.requests("sync.snapshot").length, snapsBefore + 1);
    assert.equal(h.requests("host.status").length, statusBefore + 1);

    const retrySnap = h.requests("sync.snapshot").at(-1)!;
    const retryStatus = h.requests("host.status").at(-1)!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, retrySnap.id as string, snapshotPayload(PAGE_HOST, 0)));
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, retryStatus.id as string, {
        hostId: PAGE_HOST,
        displayName: "FreeBuddy Mac",
        online: true,
        appVersion: "0.9.10",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: 0,
        pendingDecisionCount: 0,
        activeTerminalCount: 0,
        serverTime: "2026-09-14T10:00:05.000Z"
      })
    );
    await settle();
    const recovered = homeRenders.at(-1)!;
    assert.equal(recovered.hasHost, true);
    assert.equal(recovered.hostTone, "ok");
    assert.equal(recovered.hostStatusError, null);

    home.stop();
    pairing.dispose();
  });
});

describe("WeChat ordinary-link QR and optional pairing profile", () => {
  test("admits official https://fb.okrd.cn/pair/v1 QR payload without changing configured Relay", async () => {
    const f = fixture();
    f.controller.start();

    const officialQr = buildWeChatPairingQrPayload(PAIRING_ID, SECRET);
    assert.equal(f.controller.submitPayload(officialQr), true);
    await flush();

    const state = f.last();
    assert.equal(state.stage, "ready");
    assert.equal(state.pairingId, PAIRING_ID);
    assert.equal(state.hasCandidate, true);
    assert.equal(state.computerName, "Fixture Mac");
    assert.equal(state.canClaim, true);
    assert.equal(JSON.stringify(state).includes(SECRET), false, "the secret must not enter page data");

    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].url, "http://127.0.0.1:8080/v1/pairings/preview");
  });

  test("unauthenticated external scan stays in-place and previews after loginAndContinue()", async () => {
    let token: string | null = null;
    let loggedIn = false;
    const authListeners = new Set<() => void>();
    const requests: RequestOptions[] = [];
    const renders: PairingPageData[] = [];
    const runtime = createRecordingPageRuntime();

    const controller = createPairingController({
      api: {
        request<T>(request: RequestOptions): Promise<RequestResult<T>> {
          requests.push(request);
          return defaultResponder(request) as Promise<RequestResult<T>>;
        },
        scanCode: () => Promise.resolve({ result: "" })
      },
      environment: resolveEnvironment({ envVersion: "develop", override: "local" }),
      auth: {
        getAccessToken: () => token,
        subscribe(listener) {
          authListeners.add(listener);
          return () => {
            authListeners.delete(listener);
          };
        },
        async loginWithWeChat() {
          loggedIn = true;
          token = TOKEN;
          for (const listener of [...authListeners]) {
            listener();
          }
          return { ok: true, message: "" };
        }
      },
      connection: {
        setHostId: (hostId) => ({ hostId }),
        getHostId: () => null,
        connect: () => undefined
      },
      runtime,
      setData: (data) => renders.push(data)
    });

    controller.start();
    const officialQr = buildWeChatPairingQrPayload(PAIRING_ID, SECRET);
    assert.equal(controller.submitPayload(officialQr), true);

    const beforeLogin = renders.at(-1)!;
    assert.equal(beforeLogin.hasCredential, false);
    assert.equal(beforeLogin.hasPendingScan, true);
    assert.equal(beforeLogin.hasCandidate, false);
    assert.equal(requests.length, 0);
    assert.equal(JSON.stringify(beforeLogin).includes(SECRET), false);

    await controller.loginAndContinue();
    await flush();

    assert.equal(loggedIn, true);
    assert.deepEqual(runtime.relaunches, [], "loginAndContinue must stay on pairing page without reLaunch");
    const afterLogin = renders.at(-1)!;
    assert.equal(afterLogin.hasCredential, true);
    assert.equal(afterLogin.hasPendingScan, true);
    assert.equal(afterLogin.hasCandidate, true);
    assert.equal(afterLogin.stage, "ready");
    assert.equal(afterLogin.computerName, "Fixture Mac");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "http://127.0.0.1:8080/v1/pairings/preview");

    controller.dispose();
  });

  function profileOnboardingFixture(options: {
    readonly profileGetResponse?: () => Promise<RequestResult<unknown>>;
    readonly shouldRejectSave?: () => boolean;
  } = {}) {
    const requests: RequestOptions[] = [];
    const renders: PairingPageData[] = [];
    const runtime = createRecordingPageRuntime();
    const selectedHosts: Array<string | null> = [];
    const connects: string[] = [];
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });

    const api = {
      async login() {
        return { code: "fresh-wx-code-for-moderation" };
      },
      request<T>(request: RequestOptions): Promise<RequestResult<T>> {
        requests.push(request);
        if (request.url.endsWith("/v1/profile") && request.method === "GET") {
          if (options.profileGetResponse) {
            return options.profileGetResponse() as Promise<RequestResult<T>>;
          }
          return Promise.resolve({
            statusCode: 200,
            data: { profile: null }
          }) as Promise<RequestResult<T>>;
        }
        if (request.url.endsWith("/v1/profile") && request.method === "POST") {
          if (options.shouldRejectSave?.()) {
            return Promise.resolve({
              statusCode: 400,
              data: {
                code: "invalid_request",
                message: "nickname rejected",
                retryable: false,
                details: { field: "nickname", reason: "content_rejected" }
              }
            }) as Promise<RequestResult<T>>;
          }
          return Promise.resolve({
            statusCode: 200,
            data: {
              profile: {
                nickname: "合规昵称",
                avatarStatus: "none",
                updatedAt: "2026-12-06T00:00:00.000Z"
              }
            }
          }) as Promise<RequestResult<T>>;
        }
        return defaultResponder(request) as Promise<RequestResult<T>>;
      },
      scanCode: () => Promise.resolve({ result: "" })
    };

    const controller = createPairingController({
      api,
      environment,
      auth: {
        getAccessToken: () => TOKEN,
        subscribe: () => () => undefined
      },
      connection: {
        setHostId: (hostId) => {
          selectedHosts.push(hostId);
          return { hostId };
        },
        getHostId: () => selectedHosts.at(-1) ?? null,
        connect: (reason) => {
          connects.push(reason);
        }
      },
      runtime,
      profileClient: createProfileClient({ api, environment }),
      setData: (data) => renders.push(data)
    });

    return { controller, requests, renders, runtime, selectedHosts, connects };
  }

  test("first-time user sees post-claim profile onboarding without blocking claim, validates empty/rejected input, then saves and enters", async () => {
    let rejectModeration = true;
    const f = profileOnboardingFixture({ shouldRejectSave: () => rejectModeration });

    f.controller.start();
    assert.equal(f.controller.submitPayload(buildWeChatPairingQrPayload(PAIRING_ID, SECRET)), true);
    await flush();

    assert.equal(f.renders.at(-1)!.profileEnabled, true);
    assert.equal(f.renders.at(-1)!.profileLoaded, true);
    assert.equal(f.renders.at(-1)!.showProfileOnboarding, false);

    await f.controller.claim();

    // Claim succeeds first with no /v1/profile POST, and shows focused onboarding for first-time user.
    assert.equal(f.requests.filter((r) => r.url.endsWith("/v1/pairings/claim")).length, 1);
    assert.equal(f.requests.filter((r) => r.url.endsWith("/v1/profile") && r.method === "POST").length, 0);
    const onboardingState = f.renders.at(-1)!;
    assert.equal(onboardingState.stage, "claimed");
    assert.equal(onboardingState.hasClaimedHost, true);
    assert.equal(onboardingState.hostId, HOST_ID);
    assert.equal(onboardingState.hostDisplayName, "Fixture Mac");
    assert.equal(onboardingState.showProfileOnboarding, true);
    assert.deepEqual(f.selectedHosts, [HOST_ID]);
    assert.deepEqual(f.connects, []);
    assert.deepEqual(f.runtime.relaunches, []);

    // Empty save asks user to enter nickname/avatar or skip.
    await f.controller.saveProfileAndEnter("   ");
    assert.equal(f.requests.filter((r) => r.url.endsWith("/v1/profile") && r.method === "POST").length, 0);
    assert.equal(f.renders.at(-1)!.showProfileOnboarding, true);
    assert.equal(f.renders.at(-1)!.profileError, "请先选择头像或填写昵称，或点击下方跳过。");
    assert.deepEqual(f.runtime.relaunches, []);

    // Moderation rejection preserves claimed host on onboarding screen.
    await f.controller.saveProfileAndEnter("违规测试词");
    const rejectedState = f.renders.at(-1)!;
    assert.equal(rejectedState.stage, "claimed");
    assert.equal(rejectedState.hasClaimedHost, true);
    assert.equal(rejectedState.hostId, HOST_ID);
    assert.equal(rejectedState.showProfileOnboarding, true);
    assert.match(rejectedState.profileError, /未通过安全审核/);
    assert.deepEqual(f.runtime.relaunches, []);

    // Fix nickname and save+enter.
    rejectModeration = false;
    await f.controller.saveProfileAndEnter("合规昵称");

    const profilePost = f.requests.filter((r) => r.url.endsWith("/v1/profile") && r.method === "POST").at(-1);
    assert.deepEqual(profilePost?.data, {
      nickname: "合规昵称",
      wechatCode: "fresh-wx-code-for-moderation"
    });
    assert.equal(f.renders.at(-1)!.showProfileOnboarding, false);
    assert.equal(f.connects.length, 1);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);

    f.controller.dispose();
  });

  test("first-time user can skip post-claim profile onboarding and enter immediately", async () => {
    const f = profileOnboardingFixture();

    f.controller.start();
    assert.equal(f.controller.submitPayload(buildWeChatPairingQrPayload(PAIRING_ID, SECRET)), true);
    await flush();
    await f.controller.claim();

    assert.equal(f.renders.at(-1)!.showProfileOnboarding, true);
    assert.deepEqual(f.runtime.relaunches, []);

    f.controller.enterHost();
    assert.equal(f.renders.at(-1)!.showProfileOnboarding, false);
    assert.equal(f.requests.filter((r) => r.url.endsWith("/v1/profile") && r.method === "POST").length, 0);
    assert.equal(f.connects.length, 1);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);

    f.controller.dispose();
  });

  test("returning user with saved profile skips post-claim onboarding and enters host directly", async () => {
    const f = profileOnboardingFixture({
      profileGetResponse: () =>
        Promise.resolve({
          statusCode: 200,
          data: {
            profile: {
              nickname: "老用户",
              avatarStatus: "none",
              updatedAt: "2026-12-06T00:00:00.000Z"
            }
          }
        })
    });

    f.controller.start();
    assert.equal(f.controller.submitPayload(buildWeChatPairingQrPayload(PAIRING_ID, SECRET)), true);
    await flush();
    await f.controller.claim();

    const state = f.renders.at(-1)!;
    assert.equal(state.stage, "claimed");
    assert.equal(state.showProfileOnboarding, false);
    assert.equal(f.connects.length, 1);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);

    f.controller.dispose();
  });

  test("transient GET /v1/profile failure does not block user in onboarding after claim", async () => {
    const f = profileOnboardingFixture({
      profileGetResponse: () =>
        Promise.resolve({
          statusCode: 500,
          data: {
            code: "internal_error",
            message: "temporary failure",
            retryable: true
          }
        })
    });

    f.controller.start();
    assert.equal(f.controller.submitPayload(buildWeChatPairingQrPayload(PAIRING_ID, SECRET)), true);
    await flush();
    await f.controller.claim();

    const state = f.renders.at(-1)!;
    assert.equal(state.stage, "claimed");
    assert.equal(state.showProfileOnboarding, false);
    assert.equal(f.requests.filter((r) => r.url.endsWith("/v1/profile") && r.method === "POST").length, 0);
    assert.equal(f.connects.length, 1);
    assert.deepEqual(f.runtime.relaunches, [ROUTES.home]);

    f.controller.dispose();
  });
});

describe("desktop account sign-in", () => {
  const scan = "aB89cD" + "k".repeat(37);
  const link = "https://fb.okrd.cn/pair/v1?login=" + scan;

  test("requires explicit confirmation, never pairs or exposes the scan value", async () => {
    const f = fixture({ token: null, responder: async () => ({ statusCode: 204, data: "" }) });
    f.controller.start();
    assert.equal(f.controller.submitPayload(link), true);
    assert.equal(f.last().desktopLoginCheck, "aB89cD");
    assert.ok(!redactText(link + " " + JSON.stringify({ scan })).includes(scan));
    await f.controller.confirmDesktopLogin();
    f.login(TOKEN);
    assert.equal(f.requests.length, 0);
    assert.equal(f.last().canClaim, false);
    await Promise.all([f.controller.confirmDesktopLogin(), f.controller.confirmDesktopLogin()]);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0]?.url, "http://127.0.0.1:8080/v1/account/confirm");
    assert.deepEqual(f.requests[0]?.data, { scan });
    assert.equal(f.last().desktopLoginDone, true);
    assert.ok(!JSON.stringify(f.renders).includes(scan));
    assert.deepEqual(f.selectedHosts, []);
    assert.deepEqual(f.connects, []);
  });

  test("rejects modified links, clears on cancel and reports expiry", async () => {
    const f = fixture({ responder: structuredError(409, "conflict") });
    f.controller.start();
    for (const bad of [link + "&relay=bad", link.replace("fb.okrd.cn", "example.com"), link.slice(0, -1)]) {
      assert.equal(f.controller.submitPayload(bad), false);
    }
    f.controller.submitPayload(link);
    f.controller.reset();
    await f.controller.confirmDesktopLogin();
    assert.equal(f.requests.length, 0);
    f.controller.submitPayload(link);
    await f.controller.confirmDesktopLogin();
    assert.match(f.last().loginError, /已过期/);
    assert.equal(f.last().desktopLoginDone, false);
  });

  function desktopProfileFixture(initialProfile: Record<string, unknown> | null) {
    const requests: RequestOptions[] = [];
    const renders: PairingPageData[] = [];
    const runtime = createRecordingPageRuntime();
    const selectedHosts: Array<string | null> = [];
    const connects: string[] = [];
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const api = {
      async login() {
        return { code: "fresh-wx-code-for-desktop-profile" };
      },
      request<T>(request: RequestOptions): Promise<RequestResult<T>> {
        requests.push(request);
        if (request.url.endsWith("/v1/account/confirm") && request.method === "POST") {
          return Promise.resolve({ statusCode: 204, data: "" }) as Promise<RequestResult<T>>;
        }
        if (request.url.endsWith("/v1/profile") && request.method === "GET") {
          return Promise.resolve({ statusCode: 200, data: { profile: initialProfile } }) as Promise<RequestResult<T>>;
        }
        if (request.url.endsWith("/v1/profile") && request.method === "POST") {
          const body = (request.data ?? {}) as { nickname?: string; avatarDataUrl?: string };
          return Promise.resolve({
            statusCode: 200,
            data: {
              profile: {
                nickname: body.nickname ?? "",
                avatarDataUrl: body.avatarDataUrl,
                avatarStatus: body.avatarDataUrl ? "approved" : "none",
                updatedAt: "2026-12-21T00:00:00.000Z"
              }
            }
          }) as Promise<RequestResult<T>>;
        }
        return Promise.resolve({ statusCode: 404, data: "" }) as Promise<RequestResult<T>>;
      },
      scanCode: () => Promise.resolve({ result: "" })
    };
    const controller = createPairingController({
      api,
      environment,
      auth: {
        getAccessToken: () => TOKEN,
        subscribe: () => () => undefined
      },
      connection: {
        setHostId: (hostId) => {
          selectedHosts.push(hostId);
          return { hostId };
        },
        getHostId: () => selectedHosts.at(-1) ?? null,
        connect: (reason) => {
          connects.push(reason);
        }
      },
      runtime,
      profileClient: createProfileClient({ api, environment }),
      setData: (data) => renders.push(data)
    });
    return { controller, requests, renders, runtime, selectedHosts, connects };
  }

  test("first-time user gets avatar and nickname onboarding after desktop login confirmation without pairing a host", async () => {
    const avatarDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const f = desktopProfileFixture(null);
    f.controller.start();
    assert.equal(f.controller.submitPayload(link), true);
    await flush();
    await f.controller.confirmDesktopLogin();

    const onboarding = f.renders.at(-1)!;
    assert.equal(onboarding.desktopLoginDone, true);
    assert.equal(onboarding.showProfileOnboarding, true);
    assert.deepEqual(f.selectedHosts, []);
    assert.deepEqual(f.connects, []);
    assert.deepEqual(f.runtime.relaunches, []);

    f.controller.setProfileDraft({ avatarDataUrl });
    await f.controller.saveProfileAndEnter("新用户");

    const profilePost = f.requests.filter((r) => r.url.endsWith("/v1/profile") && r.method === "POST");
    assert.equal(profilePost.length, 1);
    assert.deepEqual((profilePost[0].data as Record<string, unknown>).nickname, "新用户");
    assert.deepEqual((profilePost[0].data as Record<string, unknown>).avatarDataUrl, avatarDataUrl);

    const finished = f.renders.at(-1)!;
    assert.equal(finished.desktopLoginDone, true);
    assert.equal(finished.showProfileOnboarding, false);
    assert.equal(finished.profileNickname, "新用户");
    assert.equal(finished.profileAvatarUrl, avatarDataUrl);
    assert.deepEqual(f.selectedHosts, []);
    assert.deepEqual(f.connects, []);
    assert.deepEqual(f.runtime.relaunches, []);
    f.controller.dispose();
  });

  test("returning user skips onboarding after desktop login, and skipProfileOnboarding dismisses without posting", async () => {
    const returning = desktopProfileFixture({
      nickname: "老用户",
      avatarStatus: "none",
      updatedAt: "2026-12-20T00:00:00.000Z"
    });
    returning.controller.start();
    assert.equal(returning.controller.submitPayload(link), true);
    await flush();
    await returning.controller.confirmDesktopLogin();
    assert.equal(returning.renders.at(-1)!.desktopLoginDone, true);
    assert.equal(returning.renders.at(-1)!.showProfileOnboarding, false);
    returning.controller.dispose();

    const firstTime = desktopProfileFixture(null);
    firstTime.controller.start();
    assert.equal(firstTime.controller.submitPayload(link), true);
    await flush();
    await firstTime.controller.confirmDesktopLogin();
    assert.equal(firstTime.renders.at(-1)!.showProfileOnboarding, true);
    firstTime.controller.skipProfileOnboarding();
    assert.equal(firstTime.renders.at(-1)!.desktopLoginDone, true);
    assert.equal(firstTime.renders.at(-1)!.showProfileOnboarding, false);
    assert.equal(firstTime.requests.filter((r) => r.url.endsWith("/v1/profile") && r.method === "POST").length, 0);
    assert.deepEqual(firstTime.selectedHosts, []);
    assert.deepEqual(firstTime.connects, []);
    assert.deepEqual(firstTime.runtime.relaunches, []);
    firstTime.controller.dispose();
  });
});
