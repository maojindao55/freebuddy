/**
 * W4 pairing HTTP client tests.
 *
 * The client is the boundary between an untrusted scan payload and the configured Relay. These
 * tests prove the two properties that matter most:
 *
 * - the request target is always the environment table's Relay (`/v1/pairings/claim`), and the
 *   body is exactly `{ pairingId, secret }` — no display code, no endpoint, no extra field;
 * - every failure the operator must distinguish (expired / already claimed / non-admin / network)
 *   maps to its own kind and a message that contains no secret or token.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveEnvironment, type ResolvedEnvironment } from "../miniprogram/config/runtimeConfig";
import type { RequestOptions, RequestResult } from "../miniprogram/platform/wechatApi";
import { createPairingClient } from "../miniprogram/services/pairingClient";

const SECRET = "cGFpcmluZy1zZWNyZXQtZml4dHVyZS1ieXRlcy0zMiE";
const PAIRING_ID = "pair_fixture_001";
const TOKEN = "admin-access-token-abcdefghijklmnopqrstuvwxyz";

interface Call {
  readonly options: RequestOptions;
}

interface FixtureOptions {
  readonly response?: (options: RequestOptions) => Promise<RequestResult<unknown>>;
  readonly environment?: ResolvedEnvironment;
}

function fixture(options: FixtureOptions = {}) {
  const calls: Call[] = [];
  const api = {
    request<T>(request: RequestOptions): Promise<RequestResult<T>> {
      calls.push({ options: request });
      const responder = options.response ?? (() => Promise.resolve({ statusCode: 200, data: {} }));
      return responder(request) as Promise<RequestResult<T>>;
    }
  };
  const environment =
    options.environment ?? resolveEnvironment({ envVersion: "develop", override: "local" });
  const client = createPairingClient({ api, environment });
  return { api, calls, client };
}

function errorBody(code: string, retryable = false): unknown {
  return { code, message: "server detail", retryable };
}

describe("pairing claim request shape", () => {
  test("posts exactly pairingId + secret to the configured Relay with a bearer token", async () => {
    const { calls, client } = fixture({
      response: () =>
        Promise.resolve({
          statusCode: 200,
          data: { hostId: "host_fixture_001", keyId: "key_fixture_001", displayName: "Fixture Mac" }
        })
    });

    const outcome = await client.claim(TOKEN, PAIRING_ID, SECRET);
    assert.equal(outcome.ok, true);
    assert.equal(calls.length, 1);
    const request = calls[0].options;
    assert.equal(request.url, "http://127.0.0.1:8080/v1/pairings/claim");
    assert.equal(request.method, "POST");
    assert.equal(request.header?.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(request.data, { pairingId: PAIRING_ID, secret: SECRET });
    assert.deepEqual(Object.keys(request.data as object).sort(), ["pairingId", "secret"]);
  });

  test("a display code never substitutes for a pairing id + high-entropy secret", async () => {
    const { calls, client } = fixture();

    const shortSecret = await client.claim(TOKEN, PAIRING_ID, "AB12CD34");
    assert.equal(shortSecret.ok, false);
    assert.equal(shortSecret.ok === false && shortSecret.failure.kind, "invalid_request");

    const codeOnly = await client.claim(TOKEN, "", "AB12CD34");
    assert.equal(codeOnly.ok, false);
    assert.equal(calls.length, 0, "an invalid body must never reach the Relay");
  });

  test("a missing local credential makes no request", async () => {
    const { calls, client } = fixture();
    const outcome = await client.claim(null, PAIRING_ID, SECRET);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.failure.kind, "missing_credential");
    assert.equal(calls.length, 0);
  });
});

describe("pairing claim error classification", () => {
  const cases: ReadonlyArray<{
    readonly status: number;
    readonly code: string;
    readonly kind: string;
    readonly retryable: boolean;
  }> = [
    { status: 400, code: "invalid_request", kind: "invalid_request", retryable: false },
    { status: 401, code: "unauthorized", kind: "unauthorized", retryable: false },
    { status: 403, code: "forbidden", kind: "non_admin", retryable: false },
    { status: 404, code: "not_found", kind: "not_found", retryable: false },
    { status: 408, code: "request_expired", kind: "expired", retryable: false },
    { status: 409, code: "conflict", kind: "already_claimed", retryable: false },
    { status: 409, code: "duplicate_request", kind: "already_claimed", retryable: false },
    { status: 426, code: "unsupported_version", kind: "unsupported_version", retryable: false },
    { status: 429, code: "backpressure", kind: "rate_limited", retryable: true },
    { status: 500, code: "internal_error", kind: "server_error", retryable: true }
  ];

  for (const item of cases) {
    test(`${item.code} (HTTP ${item.status}) -> ${item.kind}`, async () => {
      const { client } = fixture({
        response: () =>
          Promise.resolve({ statusCode: item.status, data: errorBody(item.code, item.retryable) })
      });
      const outcome = await client.claim(TOKEN, PAIRING_ID, SECRET);
      assert.equal(outcome.ok, false);
      if (outcome.ok) {
        return;
      }
      assert.equal(outcome.failure.kind, item.kind);
      assert.equal(outcome.failure.code, item.code);
      assert.equal(outcome.failure.statusCode, item.status);
      assert.equal(outcome.failure.retryable, item.retryable);
      assert.equal(outcome.failure.message.includes(SECRET), false);
      assert.equal(outcome.failure.message.includes(TOKEN), false);
      assert.equal(outcome.failure.message.includes("server detail"), false, "server text is not echoed");
    });
  }

  test("a non-contract error body falls back to the status class", async () => {
    const { client } = fixture({
      response: () => Promise.resolve({ statusCode: 403, data: "<html>forbidden</html>" })
    });
    const outcome = await client.claim(TOKEN, PAIRING_ID, SECRET);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.failure.kind, "non_admin");
  });

  test("an unparsable success body is rejected as invalid_response", async () => {
    const { client } = fixture({
      response: () => Promise.resolve({ statusCode: 200, data: { hostId: "host", displayName: "" } })
    });
    const outcome = await client.claim(TOKEN, PAIRING_ID, SECRET);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.failure.kind, "invalid_response");
  });

  test("a transport failure is a retryable network failure and leaks nothing", async () => {
    const { client } = fixture({
      response: () => Promise.reject(new Error(`request failed ${SECRET} ${TOKEN}`))
    });
    const outcome = await client.claim(TOKEN, PAIRING_ID, SECRET);
    assert.equal(outcome.ok, false);
    if (outcome.ok) {
      return;
    }
    assert.equal(outcome.failure.kind, "network");
    assert.equal(outcome.failure.retryable, true);
    assert.equal(outcome.failure.message.includes(SECRET), false);
    assert.equal(outcome.failure.message.includes(TOKEN), false);
  });
});

describe("pairing client endpoint", () => {
  test("a plaintext prod base URL is refused at construction", () => {
    const prod = resolveEnvironment({ envVersion: "release" });
    const insecure: ResolvedEnvironment = { ...prod, name: "prod", httpBaseUrl: "http://relay.example.com" };
    assert.throws(
      () =>
        createPairingClient({
          api: {
            request<T>(): Promise<RequestResult<T>> {
              return Promise.resolve({ statusCode: 200, data: {} }) as Promise<RequestResult<T>>;
            }
          },
          environment: insecure
        }),
      /prod pairing base URL must use https/
    );
  });
});
