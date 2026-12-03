/**
 * W4 host revoke HTTP client tests.
 *
 * This is the only destructive write the read-only stage performs, so the tests pin the exact
 * wire shape (fixed `/v1/hosts/revoke`, body `{hostId}` only, token only in the Authorization
 * header) and every operator-visible failure the request can produce — especially 401, 404 and a
 * transport failure.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveEnvironment, type ResolvedEnvironment } from "../miniprogram/config/runtimeConfig";
import type { RequestOptions, RequestResult } from "../miniprogram/platform/wechatApi";
import { createHostRevokeClient } from "../miniprogram/services/hostRevokeClient";

const HOST_ID = "host_fixture_001";
const TOKEN = "admin-access-token-abcdefghijklmnopqrstuvwxyz";

interface FixtureOptions {
  readonly response?: (options: RequestOptions) => Promise<RequestResult<unknown>>;
  readonly environment?: ResolvedEnvironment;
}

function fixture(options: FixtureOptions = {}) {
  const calls: RequestOptions[] = [];
  const api = {
    request<T>(request: RequestOptions): Promise<RequestResult<T>> {
      calls.push(request);
      const responder = options.response ?? (() => Promise.resolve({ statusCode: 200, data: {} }));
      return responder(request) as Promise<RequestResult<T>>;
    }
  };
  const environment =
    options.environment ?? resolveEnvironment({ envVersion: "develop", override: "local" });
  const client = createHostRevokeClient({ api, environment });
  return { calls, client };
}

function errorBody(code: string, retryable = false): unknown {
  return { code, message: "server detail", retryable };
}

describe("host revoke request shape", () => {
  test("posts exactly hostId to the configured Relay with a bearer token", async () => {
    const { calls, client } = fixture({
      response: () => Promise.resolve({ statusCode: 200, data: { hostId: HOST_ID, revoked: true } })
    });

    const outcome = await client.revoke(TOKEN, HOST_ID);
    assert.equal(outcome.ok, true);
    assert.equal(calls.length, 1);
    const request = calls[0];
    assert.equal(request.url, "http://127.0.0.1:8080/v1/hosts/revoke");
    assert.equal(request.method, "POST");
    assert.equal(request.header?.Authorization, `Bearer ${TOKEN}`);
    assert.equal(request.header?.["Content-Type"], "application/json");
    assert.deepEqual(request.data, { hostId: HOST_ID });
    assert.deepEqual(Object.keys(request.data as object), ["hostId"]);
    assert.equal(request.url.includes(TOKEN), false, "the token must never enter the URL");
  });

  test("the client has no endpoint setter and always uses the environment table", () => {
    const environment: ResolvedEnvironment = {
      ...resolveEnvironment({ envVersion: "develop", override: "local" }),
      httpBaseUrl: "http://127.0.0.1:9090"
    };
    const { client } = fixture({ environment });
    assert.equal(client.httpBaseUrl, "http://127.0.0.1:9090");
  });

  test("an invalid host id is rejected before anything is sent", async () => {
    const { calls, client } = fixture();

    const empty = await client.revoke(TOKEN, "");
    assert.equal(empty.ok, false);
    assert.equal(empty.ok === false && empty.failure.kind, "invalid_request");

    const malformed = await client.revoke(TOKEN, "-not-a-remote-id");
    assert.equal(malformed.ok, false);
    assert.equal(malformed.ok === false && malformed.failure.kind, "invalid_request");
    assert.equal(calls.length, 0, "an invalid body must never reach the Relay");
  });

  test("a missing local credential makes no request", async () => {
    const { calls, client } = fixture();
    const outcome = await client.revoke(null, HOST_ID);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.failure.kind, "missing_credential");
    assert.equal(calls.length, 0);
  });
});

describe("host revoke success handling", () => {
  test("accepts only a response that echoes the requested host and revoked:true", async () => {
    const { client } = fixture({
      response: () => Promise.resolve({ statusCode: 200, data: { hostId: HOST_ID, revoked: true } })
    });
    const outcome = await client.revoke(TOKEN, HOST_ID);
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.deepEqual(outcome.value, { hostId: HOST_ID, revoked: true });
    }
  });

  test("a 200 that echoes another host is rejected as invalid_response", async () => {
    const { client } = fixture({
      response: () =>
        Promise.resolve({ statusCode: 200, data: { hostId: "host_other_999", revoked: true } })
    });
    const outcome = await client.revoke(TOKEN, HOST_ID);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.failure.kind, "invalid_response");
  });

  test("a 200 with a non-contract body is rejected as invalid_response", async () => {
    const { client } = fixture({
      response: () => Promise.resolve({ statusCode: 200, data: { hostId: HOST_ID, revoked: false } })
    });
    const outcome = await client.revoke(TOKEN, HOST_ID);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.failure.kind, "invalid_response");
  });
});

describe("host revoke error classification", () => {
  const cases: ReadonlyArray<{
    readonly status: number;
    readonly code: string | null;
    readonly kind: string;
    readonly retryable: boolean;
  }> = [
    { status: 401, code: "unauthorized", kind: "unauthorized", retryable: false },
    { status: 404, code: "not_found", kind: "not_found", retryable: false },
    { status: 403, code: "forbidden", kind: "non_admin", retryable: false },
    { status: 400, code: "invalid_request", kind: "invalid_request", retryable: false },
    { status: 429, code: "backpressure", kind: "rate_limited", retryable: true },
    { status: 500, code: "internal_error", kind: "server_error", retryable: true }
  ];

  for (const item of cases) {
    test(`${item.status} / ${item.code} maps to ${item.kind}`, async () => {
      const { client } = fixture({
        response: () =>
          Promise.resolve({
            statusCode: item.status,
            data: errorBody(item.code ?? "internal_error", item.retryable)
          })
      });
      const outcome = await client.revoke(TOKEN, HOST_ID);
      assert.equal(outcome.ok, false);
      if (!outcome.ok) {
        assert.equal(outcome.failure.kind, item.kind);
        assert.equal(outcome.failure.statusCode, item.status);
        assert.equal(outcome.failure.retryable, item.retryable);
        // The rendered message is fixed and must never carry the credential.
        assert.equal(outcome.failure.message.includes(TOKEN), false);
      }
    });
  }

  test("a non-contract error response falls back to the status code", async () => {
    const { client } = fixture({
      response: () => Promise.resolve({ statusCode: 404, data: "<html>not found</html>" })
    });
    const outcome = await client.revoke(TOKEN, HOST_ID);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.failure.kind, "not_found");
  });

  test("a transport failure becomes a retryable network failure with no token", async () => {
    const { client } = fixture({
      response: () => Promise.reject(new Error(`connect ECONNREFUSED ${TOKEN}`))
    });
    const outcome = await client.revoke(TOKEN, HOST_ID);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.failure.kind, "network");
      assert.equal(outcome.failure.retryable, true);
      assert.equal(outcome.failure.message.includes(TOKEN), false);
      assert.equal(JSON.stringify(outcome).includes(TOKEN), false);
    }
  });
});
