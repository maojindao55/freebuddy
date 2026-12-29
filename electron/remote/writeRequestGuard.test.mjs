import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { HOST_IDEMPOTENCY_TTL_MS, installHostIdempotencySchema, pruneHostIdempotencyResults } from "@freebuddy/storage-sqlite";
import { createRemoteWriteGuard } from "../../dist-electron/remote/writeRequestGuard.js";

const HOST_ID = "host_guard_test";
const ADMIN_ID = "admin_guard_test";
const KEY = "idem_aaaaaaaaaaaaaaaaaaaaaa";
const replayFixture = JSON.parse(readFileSync(path.join(process.cwd(), "protocol/remote/v1/fixtures/runtime/write-idempotency-replay.json"), "utf8"));

function request(options = {}) {
  const hostId = options.hostId ?? HOST_ID;
  const method = options.method ?? "conversation.send";
  const idempotencyKey = Object.hasOwn(options, "idempotencyKey") ? options.idempotencyKey : KEY;
  const expiresAt = Object.hasOwn(options, "expiresAt") ? options.expiresAt : "2026-09-01T10:00:30.000Z";
  const id = options.id ?? "msg_guard_test";
  const params = options.params ?? (method === "conversation.send"
    ? { conversationId: "conv_guard_test", content: "test write" }
    : method === "run.stop" ? { runId: "run_guard_test" } : {});
  return {
    v: 1,
    type: "rpc.request",
    id,
    hostId,
    sentAt: "2026-09-01T10:00:00.000Z",
    expiresAt,
    idempotencyKey,
    payload: { method, params }
  };
}

function setup(database, scope = {}) {
  return createRemoteWriteGuard({
    database,
    hostId: scope.hostId ?? HOST_ID,
    authenticatedAdminId: scope.adminId ?? ADMIN_ID,
    now: scope.now ?? (() => Date.parse("2026-09-01T10:00:00.000Z"))
  });
}

function newDatabase() {
  const database = new Database(":memory:");
  installHostIdempotencySchema(database);
  return database;
}

test("write guard reserves before callback and atomically rejects concurrent duplicates", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const firstGuard = setup(database);
  const secondGuard = setup(database);
  let startCallback;
  const started = new Promise(resolve => { startCallback = resolve; });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let callbackCount = 0;
  const first = firstGuard.execute(request(), async () => {
    callbackCount += 1;
    startCallback();
    await blocked;
    return "executed";
  });
  await started;
  const duplicate = await secondGuard.execute(request({ id: "msg_other_request" }), () => {
    callbackCount += 1;
    return "must-not-run";
  });
  release();
  assert.deepEqual(duplicate, {
    ok: false,
    error: { code: "duplicate_request", message: "Write already reserved for this idempotency key", retryable: false }
  });
  assert.deepEqual(await first, { ok: true, value: "executed" });
  assert.equal(callbackCount, 1);
});

test("write guard persists reservations across guard and database restart", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "freebuddy-write-guard-"));
  const dbPath = path.join(temp, "host.sqlite");
  let database = new Database(dbPath);
  t.after(async () => { if (database.open) database.close(); await fs.rm(temp, { recursive: true, force: true }); });
  installHostIdempotencySchema(database);
  const observer = new Database(dbPath, { readonly: true });
  let receipt;
  const first = await setup(database).execute(request(), () => {
    receipt = observer.prepare("SELECT key, result_json FROM host_idempotency_keys").get();
    return "first result";
  });
  observer.close();
  assert.deepEqual(first, { ok: true, value: "first result" });
  assert.match(receipt.key, /^remote-write:v1:[a-f0-9]{64}$/);
  assert.equal(receipt.result_json, "null");
  database.close();

  database = new Database(dbPath);
  let callbackCount = 0;
  const replay = await setup(database).execute(request({ id: "msg_after_restart" }), () => {
    callbackCount += 1;
    return "must-not-run";
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, "duplicate_request");
  assert.equal(callbackCount, 0);
});

test("write callback failure keeps the reservation for a later replay", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const result = await setup(database).execute(request(), () => { throw new Error("injected callback failure"); });
  assert.deepEqual(result, {
    ok: false,
    error: { code: "internal_error", message: "Write action did not complete", retryable: false }
  });
  let callbackCount = 0;
  const replay = await setup(database).execute(request(), () => { callbackCount += 1; });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, "duplicate_request");
  assert.equal(callbackCount, 0);
});

test("conversation creation rolls back with its receipt and replays a committed result", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  database.exec("CREATE TABLE created_conversations (id TEXT PRIMARY KEY)");
  const insert = database.prepare("INSERT INTO created_conversations (id) VALUES (?)");
  const frame = request({ method: "conversation.create", params: { projectId: "project_1", agentId: "agent_1" } });
  const guard = setup(database);
  const failed = await guard.executeWithReceipt(frame, () => {
    insert.run("rolled_back");
    throw new Error("injected failure");
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(database.prepare("SELECT id FROM created_conversations").all(), []);

  const created = await guard.executeWithReceipt(frame, () => {
    insert.run("created_once");
    return { conversationId: "created_once" };
  });
  const replay = await setup(database).executeWithReceipt(frame, () => assert.fail("create executed twice"));
  assert.deepEqual(created, { ok: true, value: { conversationId: "created_once" } });
  assert.deepEqual(replay, created);
  assert.deepEqual(database.prepare("SELECT id FROM created_conversations").all(), [{ id: "created_once" }]);
});

test("write guard isolates reservations by authenticated admin, host, method, and key", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const cases = [
    [setup(database), request()],
    [setup(database, { adminId: "admin_other" }), request()],
    [setup(database, { hostId: "host_other" }), request({ hostId: "host_other" })],
    [setup(database), request({ method: "run.stop" })],
    [setup(database), request({ idempotencyKey: "idem_bbbbbbbbbbbbbbbbbbbbbb" })]
  ];
  for (const [guard, frame] of cases) {
    const result = await guard.execute(frame, () => "ok");
    assert.deepEqual(result, { ok: true, value: "ok" });
  }
  const duplicate = await setup(database).execute(request({ id: "msg_different" }), () => "must-not-run");
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, "duplicate_request");
});

test("write guard rejects expired requests at the boundary before reserving or invoking", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  let callbackCount = 0;
  const guard = setup(database, { now: () => Date.parse("2026-09-01T10:00:00.000Z") });
  for (const expiresAt of ["2026-09-01T09:59:59.999Z", "2026-09-01T10:00:00.000Z"]) {
    const result = await guard.execute(request({ expiresAt }), () => { callbackCount += 1; });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "request_expired");
  }
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM host_idempotency_keys").get().count, 0);
  assert.equal(callbackCount, 0);
});

test("write guard preserves protocol sub-millisecond expiry precision", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const nowMs = Date.parse("2026-09-01T10:00:00.000Z");
  let callbackCount = 0;
  const result = await setup(database, { now: () => nowMs }).execute(
    request({ idempotencyKey: "idem_cccccccccccccccccccccc", expiresAt: "2026-09-01T10:00:00.000000001Z" }),
    () => { callbackCount += 1; return "valid-submillisecond"; }
  );
  assert.deepEqual(result, { ok: true, value: "valid-submillisecond" });
  assert.equal(callbackCount, 1);
});

test("write guard allows a still-valid expiry beyond the default RPC timeout", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const baseMs = Date.parse("2026-09-01T10:00:00.000Z");
  const moments = [baseMs, baseMs + 1];
  let callbackCount = 0;
  const result = await setup(database, { now: () => moments.shift() ?? baseMs + 1 }).execute(
    request({ idempotencyKey: "idem_eeeeeeeeeeeeeeeeeeeeee", expiresAt: "2026-09-01T10:00:30.000000001Z" }),
    () => { callbackCount += 1; return "still-valid"; }
  );
  assert.deepEqual(result, { ok: true, value: "still-valid" });
  assert.equal(callbackCount, 1);
});

test("write guard rechecks expiry after SQLite reservation commits", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const expiryMs = Date.parse("2026-09-01T10:00:00.001Z");
  const moments = [expiryMs - 1, expiryMs];
  let callbackCount = 0;
  const result = await setup(database, { now: () => moments.shift() ?? expiryMs }).execute(
    request({ idempotencyKey: "idem_dddddddddddddddddddddd", expiresAt: "2026-09-01T10:00:00.001Z" }),
    () => { callbackCount += 1; }
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "request_expired");
  assert.equal(callbackCount, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM host_idempotency_keys").get().count, 0);
  const refreshed = await setup(database, { now: () => expiryMs }).execute(
    request({ idempotencyKey: "idem_dddddddddddddddddddddd" }),
    () => { callbackCount += 1; return "ran after refreshing its deadline"; }
  );
  assert.equal(refreshed.ok, true);
  assert.equal(callbackCount, 1);
});

test("write guard refuses an outer SQLite transaction before callback admission", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  database.exec("BEGIN IMMEDIATE");
  let callbackCount = 0;
  const refused = await setup(database).execute(request(), () => { callbackCount += 1; });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "internal_error");
  assert.equal(callbackCount, 0);
  database.exec("ROLLBACK");

  const admitted = await setup(database).execute(request(), () => { callbackCount += 1; return "committed"; });
  assert.deepEqual(admitted, { ok: true, value: "committed" });
  assert.equal(callbackCount, 1);
});

test("write guard rejects malformed requests and host mismatch without invoking callback", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const guard = setup(database);
  const missingKey = request();
  delete missingKey.idempotencyKey;
  const missingExpiry = request();
  delete missingExpiry.expiresAt;
  const arrayKey = request({ idempotencyKey: [KEY] });
  const objectKey = request({ idempotencyKey: { toString: null } });
  const nestedObjectKey = request({ idempotencyKey: [{ toString: null }] });
  const unknownVersionWithArrayKey = request({ idempotencyKey: [KEY] });
  unknownVersionWithArrayKey.v = 2;
  const readWithoutWriteFields = request({ method: "conversation.list" });
  delete readWithoutWriteFields.idempotencyKey;
  delete readWithoutWriteFields.expiresAt;
  const malformed = [
    missingKey,
    request({ idempotencyKey: "short" }),
    arrayKey,
    objectKey,
    nestedObjectKey,
    unknownVersionWithArrayKey,
    missingExpiry,
    request({ expiresAt: "not-a-timestamp" }),
    request({ hostId: "host_other" }),
    request({ method: "conversation.list" }),
    readWithoutWriteFields
  ];
  const expectedCodes = [
    "invalid_request", "invalid_request", "invalid_request", "invalid_request", "invalid_request",
    "unsupported_version", "invalid_request", "invalid_request", "forbidden", "method_not_allowed", "method_not_allowed"
  ];
  let callbackCount = 0;
  for (let index = 0; index < malformed.length; index += 1) {
    const result = await guard.execute(malformed[index], () => { callbackCount += 1; });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, expectedCodes[index]);
    assert.equal(result.error.retryable, false);
  }
  assert.equal(callbackCount, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM host_idempotency_keys").get().count, 0);
});

test("turn write parameter schemas reject invalid requests before reserving the key", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const guard = setup(database);
  const sendParams = { conversationId: "conv_review", content: "Test message" };
  // Existing desktop IDs can start with '-' or '_'. A leading dot is still invalid.
  const stopParams = { runId: "-run_review" };
  const permissionParams = { decisionId: "_dec_perm_1", allow: true };
  const authParams = { decisionId: "-dec_auth_1", allow: false };
  const cases = [
    ["conversation.send", { content: sendParams.content }],
    ["conversation.send", { ...sendParams, conversationId: [] }],
    ["conversation.send", { ...sendParams, content: "" }],
    ["conversation.send", { ...sendParams, content: "x".repeat(32769) }],
    ["conversation.send", { ...sendParams, agentId: "agent_other" }],
    ["run.stop", {}],
    ["run.stop", { runId: ".invalid" }],
    ["run.stop", { ...stopParams, ownerId: "owner_other" }],
    ["permission.respond", { decisionId: "dec_perm_1" }],
    ["permission.respond", { decisionId: "dec_perm_1", allow: "yes" }],
    ["permission.respond", { decisionId: ".bad", allow: true }],
    ["permission.respond", { ...permissionParams, extra: 1 }],
    ["authentication.respond", { allow: true }],
    ["authentication.respond", { decisionId: "dec_auth_1", allow: 1 }],
    ["authentication.respond", { decisionId: ".bad", allow: false }],
    ["authentication.respond", { ...authParams, optionId: "forged" }]
  ];
  let callbackCount = 0;
  const acknowledge = (frame) => {
    callbackCount += 1;
    return frame.payload.params;
  };
  for (const [method, params] of cases) {
    assert.deepEqual(await guard.execute(request({ method, params }), acknowledge), {
      ok: false,
      error: { code: "invalid_request", message: "Parameters do not match protocol/remote/v1", retryable: false }
    });
  }
  assert.equal(callbackCount, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM host_idempotency_keys").get().count, 0);
  assert.deepEqual(await guard.execute(request({ params: sendParams }), acknowledge), { ok: true, value: sendParams });
  assert.deepEqual(await guard.execute(request({ method: "run.stop", params: stopParams }), acknowledge), { ok: true, value: stopParams });
  assert.deepEqual(await guard.execute(request({ method: "permission.respond", params: permissionParams }), acknowledge), { ok: true, value: permissionParams });
  assert.deepEqual(await guard.execute(request({ method: "authentication.respond", params: authParams }), acknowledge), { ok: true, value: authParams });
  assert.equal(callbackCount, 4);
});

test("write guard resolves a lazy database getter only at execution time", async (t) => {
  let getterCalls = 0;
  let database;
  t.after(() => database?.close());
  const lazyGuard = createRemoteWriteGuard({
    database: () => {
      getterCalls += 1;
      database ??= newDatabase();
      return database;
    },
    hostId: HOST_ID,
    authenticatedAdminId: ADMIN_ID,
    now: () => Date.parse("2026-09-01T10:00:00.000Z")
  });
  assert.equal(getterCalls, 0);
  const res = await lazyGuard.execute(request({ method: "permission.respond", params: { decisionId: "dec_lazy", allow: true } }), f => f.payload.params);
  assert.deepEqual(res, { ok: true, value: { decisionId: "dec_lazy", allow: true } });
  assert.equal(getterCalls, 1);
});

test("the turn write guard declines other v1 writes", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const result = await setup(database).execute(request({
    method: "conversation.archive", params: { conversationId: "conv_guard_test" }
  }), () => assert.fail("unsupported write entered the callback"));
  assert.deepEqual(result, {
    ok: false,
    error: { code: "method_not_allowed", message: "This guard only accepts turn write methods", retryable: false }
  });
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM host_idempotency_keys").get().count, 0);
});

test("receipt survives shared cleanup through its request deadline and expires after the shared retention", async (t) => {
  const database = newDatabase();
  t.after(() => database.close());
  const firstFrame = structuredClone(replayFixture.first.request);
  firstFrame.hostId = HOST_ID;
  firstFrame.expiresAt = "2026-09-03T10:00:00.000Z";
  let callbackCount = 0;
  const first = await setup(database).execute(firstFrame, () => { callbackCount += 1; return "first execution"; });
  assert.deepEqual(first, { ok: true, value: "first execution" });
  assert.equal(firstFrame.payload.method, "conversation.send");
  assert.deepEqual(firstFrame.payload.params, { conversationId: "conv_fixture_001", content: "继续实现" });

  // An ordinary receipt created two days ago would have been pruned already.
  const replayNow = "2026-09-03T09:59:59.999Z";
  const cleanup = (at) => pruneHostIdempotencyResults({
    db: database,
    owner: { ownerUserId: null, isAdmin: false },
    nowIso: () => at
  });
  cleanup(replayNow);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM host_idempotency_keys").get().count, 1);

  const replayFrame = structuredClone(replayFixture.replay.request);
  replayFrame.hostId = HOST_ID;
  replayFrame.sentAt = replayNow;
  replayFrame.expiresAt = firstFrame.expiresAt;
  const replay = await setup(database, { now: () => Date.parse(replayNow) }).execute(replayFrame, () => {
    callbackCount += 1;
    return "must-not-run";
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, "duplicate_request");
  assert.equal(replay.error.retryable, false);
  assert.equal(callbackCount, 1);

  const retentionEndMs = Date.parse(firstFrame.expiresAt) + HOST_IDEMPOTENCY_TTL_MS;
  assert.equal(cleanup(new Date(retentionEndMs).toISOString()), 0);
  assert.equal(cleanup(new Date(retentionEndMs + 1).toISOString()), 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM host_idempotency_keys").get().count, 0);
});

test("write guard fails closed on reservation storage errors", async () => {
  const database = { prepare: () => { throw new Error("storage unavailable"); } };
  let callbackCount = 0;
  const result = await setup(database).execute(request(), () => { callbackCount += 1; });
  assert.deepEqual(result, {
    ok: false,
    error: { code: "internal_error", message: "Write guard storage is unavailable", retryable: false }
  });
  assert.equal(callbackCount, 0);
});
