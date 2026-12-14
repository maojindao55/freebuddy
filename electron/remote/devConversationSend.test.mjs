import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { installHostIdempotencySchema } from "@freebuddy/storage-sqlite";
import { createDevConversationSendHandler } from "../../dist-electron/remote/devConversationSend.js";
import { createReadonlyRemoteHost } from "../../dist-electron/remote/readonlyHost.js";
import { ReadOnlyRemoteService } from "../../dist-electron/remote/readOnlyService.js";
import { parseRemoteFrame } from "@freebuddy/protocol/remote";

const hostId = "host_dev_send_test";
const request = (overrides = {}) => ({
  v: 1,
  type: "rpc.request",
  id: "msg_send_test_001",
  hostId,
  sentAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 30_000).toISOString(),
  idempotencyKey: "idem_remote_send_fixture_001",
  payload: { method: "conversation.send", params: { conversationId: "conv_fixture_001", content: "hello" } },
  ...overrides
});

function createHandler(start) {
  const database = new Database(":memory:");
  installHostIdempotencySchema(database);
  const notifyMessagesChanged = [];
  const handler = createDevConversationSendHandler({
    database,
    hostId,
    coordinator: { start },
    notifyMessagesChanged: conversationId => notifyMessagesChanged.push(conversationId)
  });
  return { database, handler, notifyMessagesChanged };
}

test("DEV send returns the stable v1 ack, persists bounded-message notifications, and publishes terminal events", async (t) => {
  let runtimeSink;
  let starts = 0;
  const { database, handler, notifyMessagesChanged } = createHandler((conversationId, content, sink) => {
    starts += 1;
    assert.equal(conversationId, "conv_fixture_001");
    assert.equal(content, "hello");
    runtimeSink = sink;
    return { conversationId, messageId: "msg_local_001", runId: "run_local_001" };
  });
  t.after(() => database.close());
  const events = [];
  const accepted = await handler(request(), event => events.push(event));
  assert.deepEqual(accepted, { ok: true, value: { conversationId: "conv_fixture_001", messageId: "msg_local_001", runId: "run_local_001" } });
  assert.equal(starts, 1);

  runtimeSink({ type: "items", items: [{ kind: "text", role: "assistant", content: "partial" }] });
  assert.deepEqual(notifyMessagesChanged, ["conv_fixture_001"]);
  runtimeSink({ type: "done", exitCode: 0 });
  assert.deepEqual(events, [{ name: "run.finished", data: { runId: "run_local_001", conversationId: "conv_fixture_001" } }]);
});

test("duplicate DEV send idempotency keys execute the coordinator once", async (t) => {
  let starts = 0;
  const { database, handler } = createHandler(conversationId => {
    starts += 1;
    return { conversationId, messageId: "msg_local_002", runId: "run_local_002" };
  });
  t.after(() => database.close());
  const first = await handler(request(), () => {});
  const replay = await handler(request({ id: "msg_send_test_replay" }), () => {});
  assert.equal(first.ok, true);
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, "duplicate_request");
  assert.equal(starts, 1);
});

test("owner, archived or missing conversation, and busy errors map to fixed v1 codes", async (t) => {
  const cases = [
    ["owner_unavailable", "forbidden"],
    ["conversation_not_found", "not_found"],
    ["conversation_busy", "conflict"],
    ["agent_unavailable", "conflict"]
  ];
  for (const [reason, expectedCode] of cases) {
    const database = new Database(":memory:");
    installHostIdempotencySchema(database);
    t.after(() => database.close());
    const handler = createDevConversationSendHandler({
      database,
      hostId,
      coordinator: { start() { throw new Error(reason); } }
    });
    const result = await handler(request({ idempotencyKey: `idem_${reason}_fixture_001` }), () => {});
    assert.equal(result.ok, false);
    assert.equal(result.error.code, expectedCode);
    assert.equal(result.error.retryable, false);
    assert.doesNotMatch(result.error.message, new RegExp(reason));
  }
});

test("DEV send never accepts run.stop through its one-method handler", async (t) => {
  let starts = 0;
  const { database, handler } = createHandler(() => { starts += 1; });
  t.after(() => database.close());
  const result = await handler(request({
    idempotencyKey: "idem_dev_stop_forbidden_001",
    payload: { method: "run.stop", params: { runId: "run_local_001" } }
  }), () => {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "method_not_allowed");
  assert.equal(starts, 0);
});

test("a terminal stream error cannot be reported as run.finished", async (t) => {
  let runtimeSink;
  const { database, handler } = createHandler((conversationId, _content, sink) => {
    runtimeSink = sink;
    return { conversationId, messageId: "msg_local_failed", runId: "run_local_failed" };
  });
  t.after(() => database.close());
  const events = [];
  assert.equal((await handler(request({ idempotencyKey: "idem_failed_terminal_fixture_001" }), event => events.push(event))).ok, true);
  runtimeSink({ type: "error", message: "fixture internal details" });
  runtimeSink({ type: "done", exitCode: 0 });
  assert.deepEqual(events, [{
    name: "run.failed",
    data: {
      runId: "run_local_failed",
      conversationId: "conv_fixture_001",
      error: { code: "internal_error", message: "Agent run failed.", retryable: true }
    }
  }]);
  assert.doesNotMatch(JSON.stringify(events), /fixture internal details/);
});

test("the default host rejects send while the DEV host returns the guarded acknowledgement", async () => {
  const status = () => ({
    hostId,
    online: true,
    appVersion: "fixture",
    protocolVersion: 1,
    remoteEnabled: true,
    activeRunCount: 0,
    pendingDecisionCount: 0,
    activeTerminalCount: 0
  });
  const defaultHost = createReadonlyRemoteHost({ hostId, status });
  const defaultSent = [];
  defaultHost.onFrame(request(), { send: frame => { defaultSent.push(frame); return true; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(defaultSent[0].payload.ok, false);
  assert.equal(defaultSent[0].payload.error.code, "method_not_allowed");

  const { database, handler } = createHandler(conversationId => ({
    conversationId,
    messageId: "msg_host_route_001",
    runId: "run_host_route_001"
  }));
  try {
    const devHost = createReadonlyRemoteHost({ hostId, status, devConversationSend: handler });
    const devSent = [];
    devHost.onFrame(request({ idempotencyKey: "idem_host_route_fixture_001" }), { send: frame => { devSent.push(frame); return true; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(devSent.length, 1);
    assert.equal(parseRemoteFrame(devSent[0]).ok, true);
    assert.deepEqual(devSent[0].payload, {
      requestId: "msg_send_test_001",
      ok: true,
      result: { conversationId: "conv_fixture_001", messageId: "msg_host_route_001", runId: "run_host_route_001" }
    });
  } finally { database.close(); }
});

test("the read-only service refuses to attach the DEV send handler without the main-process gate", () => {
  const options = {
    endpoint: "ws://127.0.0.1:8080/v1/ws/host",
    development: { enabled: true, hostToken: "fixture-only", hostId }
  };
  const handler = async () => ({ ok: true, value: {} });
  const packaged = new ReadOnlyRemoteService({ hostId, status: () => ({}), isPackaged: true, allowDevConversationSend: true });
  const disabled = new ReadOnlyRemoteService({ hostId, status: () => ({}), isPackaged: false, allowDevConversationSend: false });
  assert.throws(() => packaged.enableDevelopment(options, handler), /Development remote authentication is unavailable/);
  assert.throws(() => disabled.enableDevelopment(options, handler), /Development remote authentication is unavailable/);
});
