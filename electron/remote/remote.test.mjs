import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import {
  RemoteCredentialsUnavailableError,
  RelayClient,
  ReadOnlyRemoteService,
  RemoteAttachmentInvalidError,
  RemoteAttachmentNotFoundError,
  RemoteAttachmentService,
  parseSvgDimensions,
  HostStatusPublisher,
  buildHostStatusChangedFrame,
  cancelPairing,
  calculateReconnectDelay,
  createFetchHostOwnerProfilePoster,
  createFetchPairingCancelPoster,
  createFetchPairingStartPoster,
  createPairingStartSession,
  hostOwnerProfileUrl,
  PairingOperationGuard,
  RemotePairingError,
  pairingSecretHash,
  pairingCancelUrl,
  pairingStartUrl,
  refreshPairing,
  signHostOwnerProfileRequest,
  signPairingCancel,
  signHostChallenge,
  startPairing,
  visiblePendingPairingId,
  validateRelayEndpoint
} from "../../dist-electron/remote/index.js";

class MemoryStorage {
  constructor(available = true) { this.available = available; }
  isEncryptionAvailable() { return this.available; }
  encryptString(value) { return Buffer.from(value); }
  decryptString(value) { return value.toString(); }
}

class FakeSocket extends EventEmitter {
  static OPEN = 1;
  readyState = FakeSocket.OPEN;
  sent = [];
  send(value) { this.sent.push(JSON.parse(value)); }
  close() { this.readyState = 3; this.emit("close", 1000, Buffer.from("closed")); }
}

test("credentials fail closed and sign the protocol golden canonical payload", () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const signature = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/valid-signature.json", "utf8"));
  const canonical = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/canonical.json", "utf8"));
  const privateKeyPkcs8 = keys.privateKeyPkcs8DerBase64;
  const record = {
    hostId: canonical.hostId,
    keyId: "key_fixture_001",
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(privateKeyPkcs8).toString("base64")
  };
  assert.throws(() => signHostChallenge(new MemoryStorage(false), record, canonical), RemoteCredentialsUnavailableError);
  const frame = signHostChallenge(new MemoryStorage(), record, canonical, Date.parse(canonical.issuedAt));
  assert.equal(frame.payload.signature, signature.signatureBase64url);
  assert.equal(frame.hostId, canonical.hostId);

  const pairingCancel = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/pairing-cancel-canonical.json", "utf8"));
  const cancelRequest = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.cancel.request.json", "utf8"));
  assert.deepEqual(
    signPairingCancel(new MemoryStorage(), record, pairingCancel),
    cancelRequest.body,
    "the host proof must use the frozen pairing-cancel canonical payload"
  );
});

test("pairing start signs only the v1 secret hash and generates the QR locally once", async () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const signing = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/pairing-start-canonical.json", "utf8"));
  const httpRequest = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.start.request.json", "utf8"));
  const httpResponse = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.start.response.json", "utf8"));
  const credentials = {
    hostId: signing.hostId,
    keyId: signing.keyId,
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  const session = createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac", {
    randomBytes: () => Buffer.from(signing.secret, "base64url")
  });
  assert.deepEqual(session.request, httpRequest.body);
  assert.equal(pairingSecretHash(signing.secret), signing.secretHash);
  assert.equal(JSON.stringify(session.request).includes(signing.secret), false);
  let posted;
  const material = await startPairing(
    "wss://relay.example/v1/ws/host",
    session,
    async (url, body) => {
      posted = { url: url.toString(), body };
      return httpResponse.body;
    },
    () => Date.parse("2026-09-01T10:00:00.000Z")
  );
  assert.deepEqual(posted, { url: "https://relay.example/v1/pairings/start", body: httpRequest.body });
  assert.deepEqual(material, {
    pairingId: "pair_fixture_001",
    displayCode: "AB12CD34",
    expiresAt: "2026-09-01T10:05:00.000Z",
    qrPayload: `freebuddy-remote://pair/v1?pairingId=pair_fixture_001&secret=${signing.secret}`
  });
  assert.equal(session.active, false);
  assert.throws(() => session.complete(httpResponse.body, Date.parse("2026-09-01T10:00:00.000Z")));

  const failed = createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac", {
    randomBytes: () => Buffer.from(signing.secret, "base64url")
  });
  await assert.rejects(() => startPairing("wss://relay.example/v1/ws/host", failed, async () => {
    throw new Error("simulated transport failure");
  }));
  assert.equal(failed.active, false);
  assert.throws(() => failed.begin());

  const malformed = createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac", {
    randomBytes: () => Buffer.from(signing.secret, "base64url")
  });
  malformed.begin();
  assert.throws(() => malformed.complete({ pairingId: "pair_fixture_001" }));
  assert.equal(malformed.active, false);
  assert.throws(() => malformed.begin());
  assert.throws(() => malformed.complete(httpResponse.body, Date.parse("2026-09-01T10:00:00.000Z")));
});

test("pairing start checks expiry against the response completion time", async () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const signing = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/pairing-start-canonical.json", "utf8"));
  const response = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.start.response.json", "utf8"));
  const credentials = {
    hostId: signing.hostId,
    keyId: signing.keyId,
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  const session = createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac", {
    randomBytes: () => Buffer.from(signing.secret, "base64url")
  });
  let now = Date.parse("2026-09-01T10:00:00.000Z");
  let resolveResponse;
  const responsePromise = new Promise(resolve => { resolveResponse = resolve; });
  const starting = startPairing("wss://relay.example/v1/ws/host", session, () => responsePromise, () => now);

  now = Date.parse(response.body.expiresAt);
  resolveResponse(response.body);
  await assert.rejects(starting, /expired pairing response/);
  assert.equal(session.active, false);
  assert.throws(() => session.takeUnclaimedPairing(), /No unclaimed pairing/);
});

test("pairing start requires a production WSS endpoint and never follows its configured path", () => {
  assert.equal(pairingStartUrl("wss://relay.example/v1/ws/host?ignored=true").toString(), "https://relay.example/v1/pairings/start");
  assert.equal(pairingCancelUrl("wss://relay.example/v1/ws/host?ignored=true").toString(), "https://relay.example/v1/pairings/cancel");
  assert.throws(() => pairingStartUrl("ws://127.0.0.1:8080/v1/ws/host"));
  assert.throws(() => pairingCancelUrl("ws://127.0.0.1:8080/v1/ws/host"));
  assert.throws(() => pairingStartUrl("wss://secret@relay.example/v1/ws/host"));
});

test("pairing cancellation posts only a host proof and retains its local handle on failure", async () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const signing = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/pairing-start-canonical.json", "utf8"));
  const startResponse = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.start.response.json", "utf8"));
  const cancelRequest = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.cancel.request.json", "utf8"));
  const cancelResponse = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.cancel.response.json", "utf8"));
  const credentials = {
    hostId: signing.hostId,
    keyId: signing.keyId,
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  const session = createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac", {
    randomBytes: () => Buffer.from(signing.secret, "base64url")
  });
  await startPairing(
    "wss://relay.example/v1/ws/host",
    session,
    async () => startResponse.body,
    () => Date.parse("2026-09-01T10:00:00.000Z")
  );
  const pending = session.takeUnclaimedPairing();
  assert.deepEqual(pending, {
    pairingId: "pair_fixture_001",
    secretHash: signing.secretHash,
    expiresAt: startResponse.body.expiresAt
  });
  assert.equal(JSON.stringify(session).includes(signing.secret), false, "the session must not retain the raw secret");
  assert.throws(() => session.takeUnclaimedPairing(), /No unclaimed pairing/);

  await assert.rejects(
    () => cancelPairing("wss://relay.example/v1/ws/host", new MemoryStorage(), credentials, pending, async () => {
      throw new Error("simulated transport failure");
    }),
    /simulated transport failure/
  );
  assert.deepEqual(pending, {
    pairingId: "pair_fixture_001",
    secretHash: signing.secretHash,
    expiresAt: startResponse.body.expiresAt
  }, "a failed cancellation must retain the handle for an explicit retry");

  let posted;
  await cancelPairing("wss://relay.example/v1/ws/host", new MemoryStorage(), credentials, pending, async (url, body) => {
    posted = { url: url.toString(), body };
    return cancelResponse.body;
  });
  assert.deepEqual(posted, { url: "https://relay.example/v1/pairings/cancel", body: cancelRequest.body });
  assert.equal(Object.hasOwn(posted.body, "secret"), false, "the raw pairing secret must never be sent");

  await assert.rejects(
    () => cancelPairing("wss://relay.example/v1/ws/host", new MemoryStorage(), credentials, pending, async () => ({ pairingId: "pair_other", cancelled: true })),
    /invalid pairing cancellation response/
  );
});

test("pairing refresh cancels the old relay pairing before it creates a new local secret", async () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const signing = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/pairing-start-canonical.json", "utf8"));
  const startResponse = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.start.response.json", "utf8"));
  const cancelResponse = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.cancel.response.json", "utf8"));
  const credentials = {
    hostId: signing.hostId,
    keyId: signing.keyId,
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  const previous = {
    relayEndpoint: "wss://old-relay.example/v1/ws/host",
    pairing: { pairingId: "pair_fixture_001", secretHash: signing.secretHash, expiresAt: startResponse.body.expiresAt }
  };
  let created = 0;
  await assert.rejects(
    () => refreshPairing(
      "wss://new-relay.example/v1/ws/host",
      previous,
      new MemoryStorage(),
      credentials,
      () => { created += 1; return createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac"); },
      async () => startResponse.body,
      async () => { throw new Error("old pairing remains active"); }
    ),
    /old pairing remains active/
  );
  assert.equal(created, 0, "a failed cancel must not create a new secret or pairing");
  assert.deepEqual(previous, {
    relayEndpoint: "wss://old-relay.example/v1/ws/host",
    pairing: { pairingId: "pair_fixture_001", secretHash: signing.secretHash, expiresAt: startResponse.body.expiresAt }
  });

  const calls = [];
  let previousCancelled = false;
  const flow = await refreshPairing(
    "wss://new-relay.example/v1/ws/host",
    previous,
    new MemoryStorage(),
    credentials,
    () => {
      created += 1;
      return createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac", {
        randomBytes: () => Buffer.from(signing.secret, "base64url")
      });
    },
    async (url) => {
      calls.push(url.toString());
      return startResponse.body;
    },
    async (url) => {
      calls.push(url.toString());
      return cancelResponse.body;
    },
    () => Date.parse("2026-09-01T10:00:00.000Z"),
    () => { previousCancelled = true; }
  );
  assert.equal(created, 1);
  assert.equal(previousCancelled, true, "local state is cleared only after Relay confirms the old cancellation");
  assert.deepEqual(calls, [
    "https://old-relay.example/v1/pairings/cancel",
    "https://new-relay.example/v1/pairings/start"
  ]);
  assert.deepEqual(flow.pending, {
    relayEndpoint: "wss://new-relay.example/v1/ws/host",
    pairing: { pairingId: "pair_fixture_001", secretHash: signing.secretHash, expiresAt: startResponse.body.expiresAt }
  });

  let oldHandleCleared = false;
  await assert.rejects(
    () => refreshPairing(
      "wss://new-relay.example/v1/ws/host",
      previous,
      new MemoryStorage(),
      credentials,
      () => createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac"),
      async () => { throw new Error("new pairing did not start"); },
      async () => cancelResponse.body,
      () => Date.parse("2026-09-01T10:00:00.000Z"),
      () => { oldHandleCleared = true; }
    ),
    /new pairing did not start/
  );
  assert.equal(oldHandleCleared, true, "a later start failure must not imply the confirmed old cancellation failed");
});

test("expired pairing not_found clears the stale handle and allows a fresh QR", async () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const signing = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/pairing-start-canonical.json", "utf8"));
  const startResponse = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.start.response.json", "utf8"));
  const credentials = {
    hostId: signing.hostId,
    keyId: signing.keyId,
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  const previous = {
    relayEndpoint: "wss://old-relay.example/v1/ws/host",
    pairing: { pairingId: "pair_fixture_001", secretHash: signing.secretHash, expiresAt: "2026-09-01T10:05:00.000Z" }
  };
  const cancel = createFetchPairingCancelPoster(async () => new Response(JSON.stringify({
    code: "not_found",
    message: "Pairing is unavailable",
    retryable: false
  }), { status: 404, headers: { "content-type": "application/json" } }));
  const resolutions = [];
  const flow = await refreshPairing(
    "wss://new-relay.example/v1/ws/host",
    previous,
    new MemoryStorage(),
    credentials,
    () => createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac", {
      randomBytes: () => Buffer.from(signing.secret, "base64url")
    }),
    async () => startResponse.body,
    cancel,
    () => Date.parse("2026-09-01T10:00:00.000Z"),
    resolution => resolutions.push(resolution)
  );
  assert.deepEqual(resolutions, ["not_found"]);
  assert.equal(flow.material.pairingId, "pair_fixture_001");
  assert.equal(visiblePendingPairingId(flow.pending, Date.parse("2026-09-01T10:04:59.999Z")), "pair_fixture_001");
  assert.equal(visiblePendingPairingId(flow.pending, Date.parse("2026-09-01T10:05:00.000Z")), null);
});

test("a claimed pairing clears the stale handle without starting another pairing", async () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const signing = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/pairing-start-canonical.json", "utf8"));
  const credentials = {
    hostId: signing.hostId,
    keyId: signing.keyId,
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  let startCalls = 0;
  const resolutions = [];
  await assert.rejects(() => refreshPairing(
    "wss://relay.example/v1/ws/host",
    {
      relayEndpoint: "wss://relay.example/v1/ws/host",
      pairing: { pairingId: "pair_fixture_001", secretHash: signing.secretHash, expiresAt: "2026-09-01T10:05:00.000Z" }
    },
    new MemoryStorage(),
    credentials,
    () => { startCalls += 1; return createPairingStartSession(new MemoryStorage(), credentials, "Fixture Mac"); },
    async () => { startCalls += 1; return {}; },
    async () => { throw new RemotePairingError("conflict", "conflict", 409); },
    () => Date.parse("2026-09-01T10:00:00.000Z"),
    resolution => resolutions.push(resolution)
  ), /already claimed/);
  assert.deepEqual(resolutions, ["claimed"]);
  assert.equal(startCalls, 0);
});

test("pairing operation guard rejects overlap and releases idempotently", () => {
  const guard = new PairingOperationGuard();
  const release = guard.enter("start");
  assert.equal(guard.busy, true);
  assert.throws(() => guard.enter("cancel"), /already in progress/);
  release();
  release();
  assert.equal(guard.busy, false);
  const releaseCancel = guard.enter("cancel");
  assert.equal(guard.busy, true);
  releaseCancel();
  assert.equal(guard.busy, false);
});

test("the default pairing-cancel transport sends no admin Bearer credential", async () => {
  const cancelRequest = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.cancel.request.json", "utf8"));
  const cancelResponse = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.cancel.response.json", "utf8"));
  let init;
  const post = createFetchPairingCancelPoster(async (_url, request) => {
    init = request;
    return new Response(JSON.stringify(cancelResponse.body), { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.deepEqual(
    await post(new URL("https://relay.example/v1/pairings/cancel"), cancelRequest.body),
    cancelResponse.body
  );
  assert.deepEqual(init.headers, { "content-type": "application/json" });
  assert.equal(Object.hasOwn(init.headers, "authorization"), false);
  assert.equal(init.redirect, "error");
});

test("pairing HTTP enforces a total deadline and streamed response byte limit", async () => {
  const request = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.start.request.json", "utf8")).body;
  const stalledFetch = createFetchPairingStartPoster((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("request aborted")), { once: true });
  }), 10);
  await assert.rejects(stalledFetch(new URL("https://relay.example/v1/pairings/start"), request), /timed out/);

  const stalledBody = new ReadableStream({ pull() {}, cancel() {} });
  const stalledRead = createFetchPairingStartPoster(async () => new Response(stalledBody), 10);
  await assert.rejects(stalledRead(new URL("https://relay.example/v1/pairings/start"), request), /timed out/);

  const oversizedBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(262145));
      controller.close();
    }
  });
  const oversizedRead = createFetchPairingStartPoster(async () => new Response(oversizedBody), 1000);
  await assert.rejects(oversizedRead(new URL("https://relay.example/v1/pairings/start"), request), /size limit/);

  let responseCancelled = false;
  let requestSignal;
  const oversizedHeader = createFetchPairingStartPoster((_url, init) => {
    requestSignal = init.signal;
    return Promise.resolve(new Response(new ReadableStream({ cancel() { responseCancelled = true; } }), {
      headers: { "content-length": "262145" }
    }));
  }, 1000);
  await assert.rejects(oversizedHeader(new URL("https://relay.example/v1/pairings/start"), request), /size limit/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(responseCancelled, true, "rejecting by Content-Length must close the unread response body");
  assert.equal(requestSignal.aborted, false, "the size error must not be replaced by the request timeout");
});

test("relay client permits only explicit literal-loopback ws development endpoints", () => {
  assert.equal(validateRelayEndpoint("wss://relay.example/v1/ws/host").protocol, "wss:");
  assert.equal(validateRelayEndpoint("ws://127.0.0.1:8080/v1/ws/host", true).hostname, "127.0.0.1");
  assert.throws(() => validateRelayEndpoint("ws://localhost:8080/v1/ws/host", true));
  assert.throws(() => validateRelayEndpoint("ws://relay.example/v1/ws/host", true));
  assert.throws(() => validateRelayEndpoint("wss://relay.example/v1/ws/host", true));
  assert.throws(() => validateRelayEndpoint("wss://token@relay.example/v1/ws/host"));
});

test("development credentials fail closed before a remote wss socket can receive them", () => {
  let factoryCalls = 0;
  let factoryOptions;
  const client = new RelayClient({
    endpoint: "wss://relay.example/v1/ws/host",
    enabled: true,
    trustedHostId: "host_1",
    development: { enabled: true, hostToken: "dev-token-must-not-leave-host", hostId: "host_dev" },
    webSocketFactory: (_url, options) => {
      factoryCalls += 1;
      factoryOptions = options;
      return new FakeSocket();
    }
  });
  client.start();
  assert.equal(factoryCalls, 0);
  assert.equal(factoryOptions, undefined);
  assert.equal(client.getStatus().state, "auth_failed");
});

test("mixed DEV and production authentication options fail before a loopback socket can receive a DEV token", () => {
  let factoryCalls = 0;
  const client = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    trustedHostId: "host_production",
    development: { enabled: true, hostToken: "dev-token-must-not-leave-host", hostId: "host_dev" },
    webSocketFactory: () => { factoryCalls += 1; return new FakeSocket(); }
  });
  client.start();
  assert.equal(factoryCalls, 0);
  assert.equal(client.getStatus().state, "auth_failed");
  assert.equal(client.getStatus().recovery, "none");
});

test("production mode without a signed local credential is visibly unpaired and does not open a socket", () => {
  let factoryCalls = 0;
  const client = new RelayClient({
    endpoint: "wss://relay.example/v1/ws/host",
    enabled: true,
    webSocketFactory: () => { factoryCalls += 1; return new FakeSocket(); }
  });
  client.start();
  assert.equal(factoryCalls, 0);
  assert.deepEqual(client.getStatus(), {
    state: "unpaired",
    detail: "production relay requires a paired local host credential",
    attempt: 0,
    recovery: "start_pairing"
  });
});

test("backoff uses bounded full-jitter intervals", () => {
  assert.equal(calculateReconnectDelay(1, () => 0), 500);
  assert.equal(calculateReconnectDelay(1, () => 1), 1000);
  assert.equal(calculateReconnectDelay(99, () => 0), 30000);
  assert.equal(calculateReconnectDelay(99, () => 1), 60000);
});

test("relay client transitions online, fails authentication without fast retry, and clears on stop", () => {
  const statuses = [];
  const sockets = [];
  const client = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    development: { enabled: true, hostToken: "dev-token-not-logged", hostId: "host_dev" },
    onStatus: status => statuses.push(status.state),
    webSocketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }
  });
  client.start();
  sockets[0].emit("open");
  sockets[0].emit("message", Buffer.from(JSON.stringify({ v: 1, type: "auth.ok", id: "msg_ok", sentAt: "2026-09-01T10:00:00.000Z", payload: { connectionId: "conn_1", role: "host", hostId: "host_dev", serverTime: "2026-09-01T10:00:00.000Z", limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 } } })));
  assert.equal(client.getStatus().state, "online");
  sockets[0].emit("message", Buffer.from(JSON.stringify({ v: 1, type: "error", id: "msg_error", sentAt: "2026-09-01T10:00:00.000Z", payload: { code: "unauthorized", message: "bad token", retryable: false } })));
  assert.equal(client.getStatus().state, "auth_failed");
  client.stop();
  assert.deepEqual(statuses.slice(-2), ["auth_failed", "stopped"]);
});

test("a production challenge is answered only through the credential callback", () => {
  const socket = new FakeSocket();
  const client = new RelayClient({
    endpoint: "wss://relay.example/v1/ws/host",
    enabled: true,
    trustedHostId: "host_1",
    webSocketFactory: () => socket,
    onChallenge: challenge => ({ v: 1, type: "host.auth", id: "msg_auth", hostId: "host_1", sentAt: challenge.issuedAt, payload: { hostId: "host_1", keyId: "key_1", publicKey: "a", signature: "b", clientVersion: "0.9.10", protocolVersion: 1 } })
  });
  client.start();
  socket.emit("open");
  socket.emit("message", Buffer.from(JSON.stringify({ v: 1, type: "challenge", id: "msg_challenge", sentAt: "2026-09-01T10:00:00.000Z", payload: { connectionId: "conn_1", challenge: "a".repeat(43), issuedAt: "2026-09-01T10:00:00.000Z", expiresAt: "2026-09-01T10:01:00.000Z" } })));
  assert.equal(socket.sent[0].type, "host.auth");
  client.stop();
});

test("a retired connection's signing callback cannot change the new connection", async (t) => {
  for (const signingFails of [false, true]) {
    await t.test(signingFails ? "the retired signer throws" : "the retired signer returns", (t) => {
      const previous = new FakeSocket();
      const current = new FakeSocket();
      const sockets = [previous, current];
      const sentAt = "2026-09-01T10:00:00.000Z";
      const sendFrame = (socket, frame) => socket.emit("message", Buffer.from(JSON.stringify(frame)));
      const challenge = connectionId => ({ v: 1, type: "challenge", id: `msg_${connectionId}`, sentAt, payload: {
        connectionId, challenge: "a".repeat(43), issuedAt: sentAt, expiresAt: "2026-09-01T10:01:00.000Z"
      } });
      const client = new RelayClient({
        endpoint: "wss://relay.example/v1/ws/host", enabled: true, trustedHostId: "host_1",
        webSocketFactory: () => sockets.shift(),
        onChallenge: ({ connectionId }) => {
          if (connectionId === "conn_previous") {
            client.stop();
            client.start();
            current.emit("open");
            sendFrame(current, challenge("conn_current"));
            if (signingFails) throw new Error("fixture signer failed");
          }
          return { v: 1, type: "host.auth", id: `msg_signed_${connectionId}`, hostId: "host_1", sentAt,
            payload: { hostId: "host_1", keyId: "key_1", publicKey: "a", signature: "b", clientVersion: "0.9.10", protocolVersion: 1 } };
        }
      });
      t.after(() => client.stop());
      client.start();
      previous.emit("open");
      sendFrame(previous, challenge("conn_previous"));

      assert.deepEqual(previous.sent, []);
      assert.deepEqual(current.sent.map(frame => frame.id), ["msg_signed_conn_current"]);
      assert.equal(client.getStatus().state, "authenticating");
      sendFrame(current, { v: 1, type: "auth.ok", id: "msg_ok", sentAt, payload: {
        connectionId: "conn_current", role: "host", hostId: "host_1", serverTime: sentAt,
        limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 }
      } });
      assert.equal(client.getStatus().state, "online");
    });
  }
});

test("production host authentication requires the signed challenge connection ID", () => {
  for (const challengeConnectionId of [undefined, "conn_other"]) {
    const socket = new FakeSocket();
    const client = new RelayClient({
      endpoint: "wss://relay.example/v1/ws/host",
      enabled: true,
      trustedHostId: "host_1",
      webSocketFactory: () => socket,
      onChallenge: challenge => ({ v: 1, type: "host.auth", id: "msg_auth", hostId: "host_1", sentAt: challenge.issuedAt, payload: { hostId: "host_1", keyId: "key_1", publicKey: "a", signature: "b", clientVersion: "0.9.10", protocolVersion: 1 } })
    });
    client.start();
    socket.emit("open");
    const sentAt = new Date().toISOString();
    if (challengeConnectionId) {
      socket.emit("message", Buffer.from(JSON.stringify({
        v: 1, type: "challenge", id: "msg_challenge", sentAt,
        payload: { connectionId: challengeConnectionId, challenge: "a".repeat(43), issuedAt: sentAt, expiresAt: new Date(Date.now() + 60_000).toISOString() }
      })));
      assert.equal(socket.sent[0].type, "host.auth");
    }
    socket.emit("message", Buffer.from(JSON.stringify({ v: 1, type: "auth.ok", id: "msg_ok", sentAt, payload: { connectionId: "conn_1", role: "host", hostId: "host_1", serverTime: sentAt, limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 } } })));
    assert.equal(client.getStatus().state, "auth_failed");
    assert.equal(socket.readyState, 3);
  }
});

test("production authentication rejection is unpaired until a credential has authenticated, then is revoked", () => {
  const makeClient = () => {
    const socket = new FakeSocket();
    const client = new RelayClient({
      endpoint: "wss://relay.example/v1/ws/host",
      enabled: true,
      trustedHostId: "host_1",
      webSocketFactory: () => socket,
      onChallenge: challenge => ({ v: 1, type: "host.auth", id: "msg_auth", hostId: "host_1", sentAt: challenge.issuedAt, payload: { hostId: "host_1", keyId: "key_1", publicKey: "a", signature: "b", clientVersion: "0.9.10", protocolVersion: 1 } })
    });
    client.start();
    socket.emit("open");
    return { client, socket };
  };
  const rejection = { v: 1, type: "error", id: "msg_error", sentAt: "2026-09-01T10:00:00.000Z", payload: { code: "unauthorized", message: "host credentials rejected", retryable: false } };

  const unpaired = makeClient();
  unpaired.socket.emit("message", Buffer.from(JSON.stringify(rejection)));
  assert.equal(unpaired.client.getStatus().state, "unpaired");
  assert.equal(unpaired.client.getStatus().errorCode, "unauthorized");
  assert.equal(unpaired.client.getStatus().recovery, "start_pairing");
  assert.equal(unpaired.socket.readyState, 3);

  const revoked = makeClient();
  const challenge = { v: 1, type: "challenge", id: "msg_challenge", sentAt: "2026-09-01T10:00:00.000Z", payload: { connectionId: "conn_1", challenge: "a".repeat(43), issuedAt: "2026-09-01T10:00:00.000Z", expiresAt: "2026-09-01T10:01:00.000Z" } };
  const authOk = { v: 1, type: "auth.ok", id: "msg_ok", sentAt: "2026-09-01T10:00:00.000Z", payload: { connectionId: "conn_1", role: "host", hostId: "host_1", serverTime: "2026-09-01T10:00:00.000Z", limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 } } };
  revoked.socket.emit("message", Buffer.from(JSON.stringify(challenge)));
  revoked.socket.emit("message", Buffer.from(JSON.stringify(authOk)));
  assert.equal(revoked.client.getStatus().state, "online");
  revoked.socket.emit("message", Buffer.from(JSON.stringify(rejection)));
  assert.equal(revoked.client.getStatus().state, "revoked");
  assert.equal(revoked.client.getStatus().errorCode, "unauthorized");
  assert.equal(revoked.client.getStatus().recovery, "re_pair");
  assert.equal(revoked.socket.readyState, 3);
});

test("a forbidden production relay error closes as revoked without reconnecting", () => {
  let factoryCalls = 0;
  const socket = new FakeSocket();
  const client = new RelayClient({
    endpoint: "wss://relay.example/v1/ws/host",
    enabled: true,
    trustedHostId: "host_1",
    webSocketFactory: () => { factoryCalls += 1; return socket; },
    onChallenge: challenge => ({ v: 1, type: "host.auth", id: "msg_auth", hostId: "host_1", sentAt: challenge.issuedAt, payload: { hostId: "host_1", keyId: "key_1", publicKey: "a", signature: "b", clientVersion: "0.9.10", protocolVersion: 1 } })
  });
  client.start();
  socket.emit("open");
  socket.emit("message", Buffer.from(JSON.stringify({
    v: 1,
    type: "error",
    id: "msg_forbidden",
    sentAt: "2026-09-01T10:00:00.000Z",
    payload: { code: "forbidden", message: "host revoked", retryable: false }
  })));
  assert.equal(client.getStatus().state, "revoked");
  assert.equal(client.getStatus().errorCode, "forbidden");
  assert.equal(client.getStatus().recovery, "re_pair");
  assert.equal(socket.readyState, 3);
  assert.equal(factoryCalls, 1, "the terminal revoked state must suppress reconnects");
});

test("unsupported protocol versions stop production reconnects with an upgrade recovery", () => {
  const socket = new FakeSocket();
  const client = new RelayClient({
    endpoint: "wss://relay.example/v1/ws/host",
    enabled: true,
    trustedHostId: "host_1",
    webSocketFactory: () => socket,
    onChallenge: challenge => ({ v: 1, type: "host.auth", id: "msg_auth", hostId: "host_1", sentAt: challenge.issuedAt, payload: { hostId: "host_1", keyId: "key_1", publicKey: "a", signature: "b", clientVersion: "0.9.10", protocolVersion: 1 } })
  });
  client.start();
  socket.emit("open");
  socket.emit("message", Buffer.from(JSON.stringify({ v: 2, type: "error", id: "msg_error", sentAt: "2026-09-01T10:00:00.000Z", payload: {} })));
  assert.equal(client.getStatus().state, "protocol_incompatible");
  assert.equal(client.getStatus().errorCode, "unsupported_version");
  assert.equal(client.getStatus().recovery, "upgrade_client");
  assert.equal(socket.readyState, 3);
});

test("paired read-only service binds safeStorage credentials to formal WSS challenge auth", () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const credentials = {
    hostId: "host_paired_001",
    keyId: "key_paired_001",
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  const socket = new FakeSocket();
  const service = new ReadOnlyRemoteService({
    hostId: credentials.hostId,
    allowEmptyDatabaseReadOnly: true,
    runtimeState: { activeRuns: () => [], pendingDecisions: () => [] },
    status: () => ({ hostId: credentials.hostId, online: false, appVersion: "test", protocolVersion: 1, remoteEnabled: true, activeRunCount: 0, pendingDecisionCount: 0, activeTerminalCount: 0 })
  });
  service.enablePaired(credentials, new MemoryStorage(), {
    endpoint: "wss://relay.example/v1/ws/host",
    webSocketFactory: () => socket
  });
  socket.emit("open");
  const now = Date.now();
  socket.emit("message", Buffer.from(JSON.stringify({
    v: 1,
    type: "challenge",
    id: "msg_challenge",
    sentAt: new Date(now).toISOString(),
    payload: {
      connectionId: "conn_paired_001",
      challenge: "a".repeat(43),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString()
    }
  })));
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].type, "host.auth");
  assert.equal(socket.sent[0].hostId, credentials.hostId);
  assert.equal(socket.sent[0].payload.hostId, credentials.hostId);
  assert.equal(socket.sent[0].payload.publicKey, credentials.publicKey);
  assert.equal(socket.sent[0].payload.keyId, credentials.keyId);
  service.disable();

  const mismatched = new ReadOnlyRemoteService({ hostId: "host_other", status: () => ({ hostId: "host_other", online: false, appVersion: "test", protocolVersion: 1, remoteEnabled: false, activeRunCount: 0, pendingDecisionCount: 0, activeTerminalCount: 0 }) });
  assert.throws(() => mismatched.enablePaired(credentials, new MemoryStorage(), { endpoint: "wss://relay.example/v1/ws/host" }));
});

test("unexpected disconnect enters backoff and stop clears the retry path", () => {
  const statuses = [];
  const socket = new FakeSocket();
  const client = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" },
    onStatus: status => statuses.push(status.state),
    webSocketFactory: () => socket,
    random: () => 0
  });
  client.start();
  socket.emit("close", 1006, Buffer.from("network"));
  assert.equal(client.getStatus().state, "backoff");
  client.stop();
  assert.equal(client.getStatus().state, "stopped");
  assert.deepEqual(statuses.slice(-2), ["backoff", "stopped"]);
});

test("a system resume replaces a stale online socket and reconnects immediately", (t) => {
  const statuses = [];
  const sockets = [];
  const client = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" },
    onStatus: status => statuses.push(status.state),
    webSocketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }
  });
  t.after(() => client.stop());
  client.start();
  const stale = sockets[0];
  let terminated = 0;
  let closed = 0;
  stale.terminate = () => { terminated += 1; stale.readyState = 3; };
  stale.close = () => { closed += 1; stale.readyState = 3; stale.emit("close", 1000, Buffer.from("closed")); };
  stale.emit("open");
  stale.emit("message", Buffer.from(JSON.stringify({ v: 1, type: "auth.ok", id: "msg_ok", sentAt: "2026-09-01T10:00:00.000Z", payload: { connectionId: "conn_1", role: "host", hostId: "host_dev", serverTime: "2026-09-01T10:00:00.000Z", limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 } } })));
  assert.equal(client.getStatus().state, "online");

  client.reconnectNow();
  assert.equal(terminated, 1, "resume forcibly terminates the dead socket instead of starting a 30s close handshake");
  assert.equal(closed, 0);
  assert.equal(sockets.length, 2, "resume opens a new socket instead of waiting out a heartbeat deadline");
  assert.equal(client.getStatus().state, "connecting");
  assert.equal(client.send({ v: 1, type: "ping", id: "msg_ping", sentAt: "2026-09-01T10:00:00.000Z", payload: { nonce: "n" } }), false);
  stale.emit("close", 1006, Buffer.from("late"));
  assert.equal(client.getStatus().state, "connecting", "the retired socket cannot schedule a second backoff");
});

test("a system resume resets high backoff attempts so post-wake network lag recovers quickly", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [];
  const client = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" },
    webSocketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    random: () => 0
  });
  t.after(() => {
    client.stop();
    t.mock.timers.reset();
  });
  client.start();
  for (let i = 0; i < 6; i += 1) {
    sockets.at(-1).close();
    assert.equal(client.getStatus().attempt, i + 1);
    if (i < 5) t.mock.timers.tick(32_000);
  }
  assert.equal(client.getStatus().state, "backoff");
  assert.equal(client.getStatus().attempt, 6);

  client.reconnectNow();
  assert.equal(sockets.length, 7);
  assert.equal(client.getStatus().state, "connecting");
  assert.equal(client.getStatus().attempt, 0, "resume resets accumulated backoff attempts");

  // If the first post-wake dial fails while Wi-Fi/DNS is still associating, the next
  // retry must use the initial 500ms backoff rather than jumping to 30s+.
  sockets[6].close();
  assert.equal(client.getStatus().state, "backoff");
  assert.equal(client.getStatus().attempt, 1);
  t.mock.timers.tick(499);
  assert.equal(sockets.length, 7);
  t.mock.timers.tick(1);
  assert.equal(sockets.length, 8);
});

test("a system resume skips a frozen backoff but never revives a stopped or fail-closed client", (t) => {
  const sockets = [];
  const client = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" },
    webSocketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    random: () => 0
  });
  t.after(() => client.stop());
  client.start();
  sockets[0].close();
  assert.equal(client.getStatus().state, "backoff");
  client.reconnectNow();
  assert.equal(sockets.length, 2, "a pending backoff timer is cleared and replaced by an immediate attempt");
  assert.equal(client.getStatus().state, "connecting");

  client.stop();
  client.reconnectNow();
  assert.equal(sockets.length, 2, "a stopped client stays stopped");

  const failed = [];
  const failing = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" },
    webSocketFactory: () => { const socket = new FakeSocket(); failed.push(socket); return socket; }
  });
  failing.start();
  failed[0].emit("open");
  failed[0].emit("message", Buffer.from(JSON.stringify({ v: 1, type: "error", id: "msg_error", sentAt: "2026-09-01T10:00:00.000Z", payload: { code: "unauthorized", message: "bad token", retryable: false } })));
  assert.equal(failing.getStatus().state, "auth_failed");
  failing.reconnectNow();
  assert.equal(failed.length, 1, "a fail-closed client never reconnects on resume");
});

test("retired socket callbacks cannot affect a newer authenticated connection", (t) => {
  const previous = new FakeSocket();
  const current = new FakeSocket();
  previous.close = () => { previous.readyState = 2; };
  const sockets = [previous, current];
  const delivered = [];
  const client = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host", enabled: true,
    development: { enabled: true, hostToken: "fixture", hostId: "host_dev" },
    webSocketFactory: () => sockets.shift(), onFrame: frame => delivered.push(frame.id)
  });
  t.after(() => client.stop());
  const sentAt = "2026-09-01T10:00:00.000Z";
  const auth = { v: 1, type: "auth.ok", id: "msg_ok", sentAt, payload: {
    connectionId: "conn_current", role: "host", hostId: "host_dev", serverTime: sentAt,
    limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 }
  } };
  const read = { v: 1, type: "rpc.request", id: "msg_read", hostId: "host_dev", sentAt, payload: { method: "host.status", params: {} } };
  client.start();
  client.stop();
  client.start();
  current.emit("open");
  current.emit("message", Buffer.from(JSON.stringify(auth)));
  assert.equal(client.getStatus().state, "online");

  previous.readyState = FakeSocket.OPEN;
  previous.emit("open");
  previous.emit("message", Buffer.from(JSON.stringify({ ...read, id: "msg_retired" })));
  previous.emit("close", 1000, Buffer.from("retired"));
  current.emit("message", Buffer.from(JSON.stringify(read)));
  assert.equal(client.getStatus().state, "online");
  assert.deepEqual(delivered, [read.id]);
});

test("outbound frames cannot be queued before authentication", () => {
  const socket = new FakeSocket();
  socket.readyState = 0;
  const client = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" },
    webSocketFactory: () => socket
  });
  client.start();
  const frame = { v: 1, type: "ping", id: "msg_ping", sentAt: "2026-09-01T10:00:00.000Z", payload: { nonce: "n" } };
  assert.equal(client.send(frame), false);
  client.stop();
});

test("D3 publishes only a protocol-validated host.status.changed event", () => {
  const socket = new FakeSocket();
  const relay = new RelayClient({
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    enabled: true,
    development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" },
    webSocketFactory: () => socket
  });
  relay.start();
  socket.emit("open");
  socket.emit("message", Buffer.from(JSON.stringify({ v: 1, type: "auth.ok", id: "msg_ok", sentAt: "2026-09-01T10:00:00.000Z", payload: { connectionId: "conn_1", role: "host", hostId: "host_dev", serverTime: "2026-09-01T10:00:00.000Z", limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 } } })));
  const publisher = new HostStatusPublisher(relay, () => Date.parse("2026-09-01T10:00:00.000Z"));
  assert.equal(publisher.publish({ hostId: "host_dev", online: true, appVersion: "0.9.10", protocolVersion: 1, remoteEnabled: true, activeRunCount: 0, pendingDecisionCount: 0, activeTerminalCount: 0 }), true);
  assert.equal(socket.sent[0].type, "event");
  assert.equal(socket.sent[0].payload.name, "host.status.changed");
  assert.deepEqual(Object.keys(socket.sent[0].payload.data).sort(), ["activeRunCount", "activeTerminalCount", "appVersion", "hostId", "online", "pendingDecisionCount", "protocolVersion", "remoteEnabled", "serverTime"]);
  assert.throws(() => buildHostStatusChangedFrame({ hostId: "host_dev", online: true, appVersion: "0.9.10", protocolVersion: 1, remoteEnabled: true, activeRunCount: 0, pendingDecisionCount: 0, activeTerminalCount: 0, cwd: "/tmp" }, 0));
  relay.stop();
});

test("relay client rejects malformed, unauthenticated, and identity-changing inbound frames", () => {
  const makeClient = () => {
    const socket = new FakeSocket();
    const client = new RelayClient({ endpoint: "ws://127.0.0.1:8080/v1/ws/host", enabled: true, development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" }, webSocketFactory: () => socket });
    client.start(); socket.emit("open");
    return { client, socket };
  };
  for (const invalid of [null, [], { v: 1, type: "ping", id: "msg_1", sentAt: "2026-09-01T10:00:00.000Z", payload: null }, { v: 1, type: "unknown", id: "msg_1", sentAt: "2026-09-01T10:00:00.000Z", payload: {} }, { v: 1, type: "ping", id: "msg_1", sentAt: "2026-09-01T10:00:00.000Z", payload: {}, extra: true }]) {
    const { client, socket } = makeClient();
    socket.emit("message", Buffer.from(JSON.stringify(invalid)));
    assert.equal(client.getStatus().state, "auth_failed");
  }
  const incompatible = makeClient();
  incompatible.socket.emit("message", Buffer.from(JSON.stringify({ v: 2, type: "ping", id: "msg_1", sentAt: "2026-09-01T10:00:00.000Z", payload: {} })));
  assert.equal(incompatible.client.getStatus().state, "protocol_incompatible");
  const { client, socket } = makeClient();
  socket.emit("message", Buffer.from(JSON.stringify({ v: 1, type: "ping", id: "msg_ping", sentAt: "2026-09-01T10:00:00.000Z", payload: {} })));
  assert.equal(client.getStatus().state, "auth_failed", "traffic before auth must close");

  const { client: authenticated, socket: authenticatedSocket } = makeClient();
  authenticatedSocket.emit("message", Buffer.from(JSON.stringify({ v: 1, type: "auth.ok", id: "msg_ok", sentAt: "2026-09-01T10:00:00.000Z", payload: { connectionId: "conn_1", role: "host", hostId: "host_other", serverTime: "2026-09-01T10:00:00.000Z", limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 } } })));
  assert.equal(authenticated.getStatus().state, "auth_failed", "auth.ok must bind the configured host ID");
});

test("relay authentication timeout clears the unauthenticated connection", async () => {
  const socket = new FakeSocket();
  const client = new RelayClient({ endpoint: "ws://127.0.0.1:8080/v1/ws/host", enabled: true, development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" }, authTimeoutMs: 5, webSocketFactory: () => socket });
  client.start(); socket.emit("open");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(client.getStatus().state, "auth_failed");
  assert.equal(client.send({ v: 1, type: "ping", id: "msg_ping", sentAt: "2026-09-01T10:00:00.000Z", payload: {} }), false);
});

test("oversized and duplicate authentication frames fail closed after unified cleanup", () => {
  const authOk = { v: 1, type: "auth.ok", id: "msg_ok", sentAt: "2026-09-01T10:00:00.000Z", payload: { connectionId: "conn_1", role: "host", hostId: "host_dev", serverTime: "2026-09-01T10:00:00.000Z", limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 } } };
  const makeClient = () => {
    const socket = new FakeSocket();
    const client = new RelayClient({ endpoint: "ws://127.0.0.1:8080/v1/ws/host", enabled: true, development: { enabled: true, hostToken: "not-logged", hostId: "host_dev" }, webSocketFactory: () => socket });
    client.start(); socket.emit("open");
    return { client, socket };
  };
  const oversized = makeClient();
  oversized.socket.emit("message", Buffer.alloc(262145, 0x61));
  assert.equal(oversized.client.getStatus().state, "auth_failed");
  assert.equal(oversized.socket.readyState, 3);

  const duplicate = makeClient();
  duplicate.socket.emit("message", Buffer.from(JSON.stringify(authOk)));
  assert.equal(duplicate.client.getStatus().state, "online");
  duplicate.socket.emit("message", Buffer.from(JSON.stringify(authOk)));
  assert.equal(duplicate.client.getStatus().state, "auth_failed");
  assert.equal(duplicate.socket.readyState, 3);
});

test("relay client refuses a second pre-authentication challenge", () => {
  const socket = new FakeSocket();
  const client = new RelayClient({
    endpoint: "wss://relay.example/v1/ws/host",
    enabled: true,
    trustedHostId: "host_1",
    webSocketFactory: () => socket,
    onChallenge: challenge => ({ v: 1, type: "host.auth", id: "msg_auth", hostId: "host_1", sentAt: challenge.issuedAt, payload: { hostId: "host_1", keyId: "key_1", publicKey: "a", signature: "b", clientVersion: "0.9.10", protocolVersion: 1 } })
  });
  const frame = { v: 1, type: "challenge", id: "msg_challenge", sentAt: new Date().toISOString(), payload: { connectionId: "conn_1", challenge: "a".repeat(43), issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() } };
  client.start();
  socket.emit("open");
  socket.emit("message", Buffer.from(JSON.stringify(frame)));
  socket.emit("message", Buffer.from(JSON.stringify({ ...frame, id: "msg_challenge_2" })));
  assert.equal(client.getStatus().state, "auth_failed");
  assert.equal(socket.readyState, 3);
});

test("host status publisher enforces v1 ID, text, count, timestamp, and allowlist bounds", () => {
  const valid = { hostId: "host_dev", online: true, appVersion: "0.9.10", protocolVersion: 1, remoteEnabled: true, activeRunCount: 0, pendingDecisionCount: 0, activeTerminalCount: 0 };
  assert.throws(() => buildHostStatusChangedFrame({ ...valid, hostId: "bad id" }, 0));
  assert.throws(() => buildHostStatusChangedFrame({ ...valid, displayName: "" }, 0));
  assert.throws(() => buildHostStatusChangedFrame({ ...valid, appVersion: "" }, 0));
  assert.throws(() => buildHostStatusChangedFrame({ ...valid, activeRunCount: 10_001 }, 0));
  assert.throws(() => buildHostStatusChangedFrame({ ...valid, activeTerminalCount: 1_001 }, 0));
  assert.throws(() => buildHostStatusChangedFrame({ ...valid, serverTime: "2026-09-01T10:00:00Z", token: "must-not-leak" }, 0));
  assert.throws(() => buildHostStatusChangedFrame({ ...valid, serverTime: "not-a-timestamp" }, 0));
});

test("official relay generates WeChat link QR and host owner-profile request signs canonical payload", async () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const signing = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/pairing-start-canonical.json", "utf8"));
  const httpResponse = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/http/valid/pairing.start.response.json", "utf8"));
  const credentials = {
    hostId: signing.hostId,
    keyId: signing.keyId,
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };

  const session = createPairingStartSession(new MemoryStorage(), credentials, "Official Mac", {
    randomBytes: () => Buffer.from(signing.secret, "base64url")
  });
  const material = await startPairing(
    "wss://fb.okrd.cn/v1/ws/host",
    session,
    async () => httpResponse.body,
    () => Date.parse("2026-09-01T10:00:00.000Z")
  );
  assert.equal(
    material.qrPayload,
    `https://fb.okrd.cn/pair/v1?pairingId=pair_fixture_001&secret=${signing.secret}`
  );
  assert.equal(hostOwnerProfileUrl("wss://fb.okrd.cn/v1/ws/host").toString(), "https://fb.okrd.cn/v1/hosts/owner-profile");

  const req = signHostOwnerProfileRequest(new MemoryStorage(), credentials, {
    now: Date.parse("2026-09-01T10:00:00.000Z"),
    nonce: "nonce_0123456789abcdef"
  });
  const canonical = `freebuddy-remote-host-owner-profile-v1\nhostId:${req.hostId}\nkeyId:${req.keyId}\ntimestamp:${req.timestamp}\nnonce:${req.nonce}\n`;
  const publicKey = createPublicKey({
    key: Buffer.from(keys.publicKeySpkiDerBase64, "base64"),
    format: "der",
    type: "spki"
  });
  assert.equal(verify(null, Buffer.from(canonical, "utf8"), publicKey, Buffer.from(req.proof, "base64url")), true);

  const poster = createFetchHostOwnerProfilePoster(async (url, init) => {
    assert.equal(url.toString(), "https://fb.okrd.cn/v1/hosts/owner-profile");
    assert.equal(init.method, "POST");
    return new Response(JSON.stringify({ profile: { nickname: "Alice", updatedAt: "2026-09-01T10:00:00.000Z" } }), {
      status: 200,
      headers: { "content-type": "application/json", "X-FreeBuddy-UID": "123456789ABC" }
    });
  });
  let uid;
  const res = await poster(hostOwnerProfileUrl("wss://fb.okrd.cn/v1/ws/host"), req, value => { uid = value; });
  assert.equal(uid, "123456789ABC");
  assert.equal(res.profile.nickname, "Alice");
});

test("paired read-only service publishes host.status.changed with displayName once authenticated online", () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const credentials = {
    hostId: "host_paired_001",
    keyId: "key_paired_001",
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  const socket = new FakeSocket();
  const service = new ReadOnlyRemoteService({
    hostId: credentials.hostId,
    allowEmptyDatabaseReadOnly: true,
    runtimeState: { activeRuns: () => [], pendingDecisions: () => [] },
    status: () => ({
      hostId: credentials.hostId,
      displayName: "mac-book-dev",
      online: true,
      appVersion: "0.11.5",
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: 0,
      pendingDecisionCount: 0,
      activeTerminalCount: 0
    })
  });
  service.enablePaired(credentials, new MemoryStorage(), {
    endpoint: "wss://relay.example/v1/ws/host",
    webSocketFactory: () => socket
  });
  socket.emit("open");
  const now = Date.now();
  const sentAt = new Date(now).toISOString();
  socket.emit("message", Buffer.from(JSON.stringify({
    v: 1,
    type: "challenge",
    id: "msg_challenge",
    sentAt,
    payload: {
      connectionId: "conn_paired_001",
      challenge: "a".repeat(43),
      issuedAt: sentAt,
      expiresAt: new Date(now + 60_000).toISOString()
    }
  })));
  socket.emit("message", Buffer.from(JSON.stringify({
    v: 1,
    type: "auth.ok",
    id: "msg_ok",
    sentAt,
    payload: {
      connectionId: "conn_paired_001",
      role: "host",
      hostId: credentials.hostId,
      serverTime: sentAt,
      limits: {
        maxFrameBytes: 262144,
        maxChunkBytes: 32768,
        maxConcurrentRpcs: 8,
        rpcReadTimeoutMs: 15000,
        rpcWriteTimeoutMs: 30000,
        heartbeatIntervalMs: 30000,
        challengeTtlMs: 60000
      }
    }
  })));

  const statusEvent = socket.sent.find(frame => frame.type === "event" && frame.payload?.name === "host.status.changed");
  assert.ok(statusEvent, "expected host.status.changed event immediately after online auth.ok");
  assert.equal(statusEvent.seq, 0);
  assert.equal(statusEvent.payload.data.hostId, credentials.hostId);
  assert.equal(statusEvent.payload.data.displayName, "mac-book-dev");
  service.disable();
});

test("RelayClient advertises att1 capability and replies method_not_allowed to unknown post-auth RPC without closing", () => {
  const keys = JSON.parse(fs.readFileSync("protocol/remote/v1/fixtures/signing/keys.json", "utf8"));
  const credentials = {
    hostId: "host_att_cap_01",
    keyId: "key_att_cap_01",
    publicKey: keys.publicKeyRawBase64url,
    encryptedPrivateKey: Buffer.from(keys.privateKeyPkcs8DerBase64).toString("base64")
  };
  let capturedHeaders;
  const socket = new FakeSocket();
  const client = new RelayClient({
    endpoint: "wss://relay.example/v1/ws/host",
    enabled: true,
    trustedHostId: credentials.hostId,
    webSocketFactory: (_url, wsOpts) => {
      capturedHeaders = wsOpts.headers;
      return socket;
    },
    onChallenge: challenge => ({
      v: 1,
      type: "host.auth",
      id: "msg_auth_att",
      hostId: credentials.hostId,
      sentAt: challenge.issuedAt,
      payload: {
        hostId: credentials.hostId,
        keyId: credentials.keyId,
        publicKey: credentials.publicKey,
        signature: "b",
        clientVersion: "0.9.10+att1",
        protocolVersion: 1
      }
    })
  });
  client.start();
  assert.equal(capturedHeaders?.["X-FreeBuddy-Capabilities"], "att1");
  socket.emit("open");
  const now = new Date().toISOString();
  socket.emit("message", Buffer.from(JSON.stringify({
    v: 1, type: "challenge", id: "msg_ch", sentAt: now,
    payload: { connectionId: "conn_att", challenge: "a".repeat(43), issuedAt: now, expiresAt: new Date(Date.now() + 60_000).toISOString() }
  })));
  socket.emit("message", Buffer.from(JSON.stringify({
    v: 1, type: "auth.ok", id: "msg_ok", sentAt: now,
    payload: {
      connectionId: "conn_att", role: "host", hostId: credentials.hostId, serverTime: now,
      limits: { maxFrameBytes: 262144, maxChunkBytes: 32768, maxConcurrentRpcs: 8, rpcReadTimeoutMs: 15000, rpcWriteTimeoutMs: 30000, heartbeatIntervalMs: 30000, challengeTtlMs: 60000 }
    }
  })));
  assert.equal(client.getStatus().state, "online");

  // Unknown future RPC method after auth must receive method_not_allowed rpc.response instead of failClosed
  socket.emit("message", Buffer.from(JSON.stringify({
    v: 1, type: "rpc.request", id: "req_future_1", hostId: credentials.hostId, sentAt: now,
    payload: { method: "future.method", params: {} }
  })));
  assert.equal(client.getStatus().state, "online");
  const resp = socket.sent.find(f => f.type === "rpc.response" && f.payload?.requestId === "req_future_1");
  assert.ok(resp);
  assert.equal(resp.payload.ok, false);
  assert.equal(resp.payload.error.code, "method_not_allowed");
  client.stop();
});

test("RemoteAttachmentService streams upload and download transfers over Relay transfer endpoints", async (t) => {
  const managedDir = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-att-svc-"));
  t.after(() => fs.rmSync(managedDir, { recursive: true, force: true }));
  const service = new RemoteAttachmentService({ managedDir });

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
  let receivedDownload = { bytes: Buffer.alloc(0), headers: {} };

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/transfers/upload") {
      assert.equal(req.headers["x-transfer-id"], "xfer_up_1");
      assert.equal(req.headers["x-transfer-token"], "tok_up_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(pngBytes);
      return;
    }
    if (req.method === "POST" && req.url === "/v1/transfers/download") {
      assert.equal(req.headers["x-transfer-id"], "xfer_down_1");
      assert.equal(req.headers["x-transfer-token"], "tok_down_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      const chunks = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        receivedDownload = { bytes: Buffer.concat(chunks), headers: req.headers };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const endpoint = `ws://127.0.0.1:${port}/v1/ws/host`;

  const uploadRes = await service.executeAttachmentTransfer({
    relayEndpoint: endpoint,
    development: true,
    params: {
      direction: "upload",
      transferId: "xfer_up_1",
      transferToken: "tok_up_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      name: "photo.png",
      mimeType: "image/png",
      declaredSize: pngBytes.byteLength
    }
  });
  assert.equal(uploadRes.direction, "upload");
  assert.equal(uploadRes.attachment.kind, "image");
  assert.equal(uploadRes.attachment.mimeType, "image/png");
  assert.equal(uploadRes.attachment.size, pngBytes.byteLength);

  const downRes = await service.executeAttachmentTransfer({
    relayEndpoint: endpoint,
    development: true,
    params: {
      direction: "download",
      transferId: "xfer_down_1",
      transferToken: "tok_down_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      attachmentId: uploadRes.attachment.attachmentId
    }
  });
  assert.deepEqual(downRes, { direction: "download", streamed: true });
  assert.deepEqual(receivedDownload.bytes, pngBytes);
  assert.equal(receivedDownload.headers["content-type"], "image/png");
  assert.equal(receivedDownload.headers["x-content-length"], String(pngBytes.byteLength));

  await assert.rejects(
    () => service.executeAttachmentTransfer({
      relayEndpoint: endpoint,
      development: true,
      params: {
        direction: "download",
        transferId: "xfer_down_2",
        transferToken: "tok_down_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        attachmentId: "att_does_not_exist"
      }
    }),
    RemoteAttachmentNotFoundError
  );

  assert.throws(
    () => service.stageUploadedBuffer({ name: "fake.png", mimeType: "image/png", data: Buffer.from("not-a-png") }),
    RemoteAttachmentInvalidError
  );

  // Remote attachment limit is 5 MiB
  assert.throws(
    () => service.stageUploadedBuffer({
      name: "oversize.png",
      mimeType: "image/png",
      data: Buffer.concat([pngBytes, Buffer.alloc(5 * 1024 * 1024)])
    }),
    /5 MiB/
  );

  // Extensionless chat images and compressed PNG->JPG uploads normalize cleanly
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const normalizedPng = service.stageUploadedBuffer({
    name: "screenshot.png",
    mimeType: "image/png",
    data: jpgBytes
  });
  assert.equal(normalizedPng.kind, "image");
  assert.equal(normalizedPng.name, "screenshot.jpg");
  assert.equal(normalizedPng.mimeType, "image/jpeg");

  const normalizedChat = service.stageUploadedBuffer({
    name: "mmexport171234",
    mimeType: "application/octet-stream",
    data: jpgBytes
  });
  assert.equal(normalizedChat.kind, "image");
  assert.equal(normalizedChat.name, "mmexport171234.jpg");
  assert.equal(normalizedChat.mimeType, "image/jpeg");

  assert.throws(
    () => service.stageUploadedBuffer({ name: "fake.pdf", mimeType: "application/octet-stream", data: jpgBytes }),
    RemoteAttachmentInvalidError
  );
  assert.throws(
    () => service.stageUploadedBuffer({ name: "photo.jpg", mimeType: "text/html", data: jpgBytes }),
    RemoteAttachmentInvalidError
  );
});

test("RemoteAttachmentService rasterizes SVG downloads to cached PNG for Mini Program inline display", async (t) => {
  assert.deepEqual(
    parseSvgDimensions('<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"></svg>'),
    { width: 1280, height: 720 }
  );
  assert.deepEqual(
    parseSvgDimensions('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2560 1280"></svg>'),
    { width: 1280, height: 640 }
  );

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-svg-ws-"));
  const managedDir = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-svg-managed-"));
  t.after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(managedDir, { recursive: true, force: true });
  });

  const svgPath = path.join(workDir, "simple-anime-snow.svg");
  fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#1b2a5e"/></svg>');
  const renderedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);

  let rasterCalls = 0;
  const service = new RemoteAttachmentService({
    managedDir,
    rasterizeSvg: async () => {
      rasterCalls += 1;
      return { data: renderedPng, ext: "png", mimeType: "image/png" };
    }
  });

  const projected = service.projectMessageAttachments(
    {
      id: "m_svg_1",
      conversationId: "c_svg_1",
      role: "assistant",
      status: "done",
      content: JSON.stringify([{ kind: "text", role: "assistant", content: svgPath }]),
      createdAt: new Date().toISOString()
    },
    { cwd: workDir, workspaceRoots: [workDir] }
  );
  assert.equal(projected.length, 1);
  assert.equal(projected[0].kind, "image");
  assert.equal(projected[0].mimeType, "image/svg+xml");

  const downloads = [];
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/transfers/download") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        downloads.push({ headers: req.headers, bytes: Buffer.concat(chunks) });
        res.writeHead(200);
        res.end("ok");
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const endpoint = `ws://127.0.0.1:${port}/v1/ws/host`;

  await service.executeAttachmentTransfer({
    relayEndpoint: endpoint,
    development: true,
    params: {
      direction: "download",
      transferId: "xfer_svg_1",
      transferToken: "tok_svg_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      attachmentId: projected[0].attachmentId
    }
  });
  await service.executeAttachmentTransfer({
    relayEndpoint: endpoint,
    development: true,
    params: {
      direction: "download",
      transferId: "xfer_svg_2",
      transferToken: "tok_svg_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      attachmentId: projected[0].attachmentId
    }
  });

  // Second download hits the SHA-256 disk cache without re-rasterizing.
  assert.equal(rasterCalls, 1);
  assert.equal(downloads.length, 2);
  for (const dl of downloads) {
    assert.equal(dl.headers["content-type"], "image/png");
    assert.equal(dl.headers["x-file-name"], encodeURIComponent("simple-anime-snow.png"));
    assert.deepEqual(dl.bytes, renderedPng);
  }
});

test("RemoteAttachmentService streams cached thumbnails for variant=thumb and originals otherwise", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-thumb-work-"));
  const managedDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-thumb-managed-"));
  t.after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(managedDir, { recursive: true, force: true });
  });

  // > 48 KB PNG payload so thumbnailing activates
  const bigPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64 * 1024, 0x42)
  ]);
  const thumbJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const imgPath = path.join(workDir, "hero.png");
  fs.writeFileSync(imgPath, bigPng);

  let thumbCalls = 0;
  const service = new RemoteAttachmentService({
    managedDir,
    createThumbnail: async () => {
      thumbCalls += 1;
      return { data: thumbJpg, ext: "jpg", mimeType: "image/jpeg" };
    }
  });
  const projected = service.projectMessageAttachments(
    {
      id: "m_big_png",
      role: "assistant",
      status: "done",
      content: JSON.stringify([{ kind: "text", role: "assistant", content: imgPath }]),
      createdAt: new Date().toISOString()
    },
    { cwd: workDir, workspaceRoots: [workDir] }
  );
  assert.equal(projected.length, 1);

  const downloads = [];
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/transfers/download") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        downloads.push({ headers: req.headers, bytes: Buffer.concat(chunks) });
        res.writeHead(200);
        res.end("ok");
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const endpoint = `ws://127.0.0.1:${server.address().port}/v1/ws/host`;

  await service.executeAttachmentTransfer({
    relayEndpoint: endpoint,
    development: true,
    params: {
      direction: "download",
      transferId: "xfer_thumb_1",
      transferToken: "tok_thumb_aaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      attachmentId: projected[0].attachmentId,
      variant: "thumb"
    }
  });
  await service.executeAttachmentTransfer({
    relayEndpoint: endpoint,
    development: true,
    params: {
      direction: "download",
      transferId: "xfer_thumb_2",
      transferToken: "tok_thumb_bbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      attachmentId: projected[0].attachmentId,
      variant: "thumb"
    }
  });
  await service.executeAttachmentTransfer({
    relayEndpoint: endpoint,
    development: true,
    params: {
      direction: "download",
      transferId: "xfer_orig_1",
      transferToken: "tok_orig_cccccccccccccccccccccccccccccc",
      attachmentId: projected[0].attachmentId
    }
  });

  assert.equal(thumbCalls, 1);
  assert.equal(downloads.length, 3);
  assert.equal(downloads[0].headers["content-type"], "image/jpeg");
  assert.deepEqual(downloads[0].bytes, thumbJpg);
  assert.equal(downloads[1].headers["content-type"], "image/jpeg");
  assert.deepEqual(downloads[1].bytes, thumbJpg);
  assert.equal(downloads[2].headers["content-type"], "image/png");
  assert.deepEqual(downloads[2].bytes, bigPng);
});
