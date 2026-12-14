import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";
import { installHostIdempotencySchema } from "@freebuddy/storage-sqlite";
import { MAX_CHUNK_BYTES, MAX_FRAME_BYTES } from "@freebuddy/protocol/remote";
import { RemoteTurnCoordinator } from "../../dist-electron/remote/turnCoordinator.js";
import { createTurnWriteDispatcher } from "../../dist-electron/remote/turnWriteDispatcher.js";
import { EventRingBuffer } from "../../dist-electron/remote/eventRingBuffer.js";
import { projectRemoteStreamItems } from "../../dist-electron/remote/streamProjection.js";
import { createReadonlyRemoteHost } from "../../dist-electron/remote/readonlyHost.js";
import { ReadOnlyRemoteService } from "../../dist-electron/remote/readOnlyService.js";

function loadV1Json(relativePath) {
  return JSON.parse(readFileSync(path.join(process.cwd(), "protocol/remote/v1", relativePath), "utf8"));
}
const schemaManifest = loadV1Json("schema-manifest.json");
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
for (const relativePath of schemaManifest.schemas) ajv.addSchema(loadV1Json(relativePath));
const validateEnvelope = ajv.compile({ $ref: schemaManifest.envelopeId });

const HOST_ID = "host_m5_dispatcher";
const ADMIN_ID = "admin_m5_dispatcher";
const owner = { id: "owner-1", username: "owner", isOwner: true, disabled: false };
const conversation = {
  id: "conv_m5_disp",
  title: "Dispatcher Test",
  agentId: "agent-1",
  agentName: "Agent",
  adapter: "codex-acp",
  cwd: "/workspace/demo-repo",
  projectId: "project-1",
  skillSnapshot: [],
  archived: false,
  ownerId: owner.id
};
const member = {
  id: "agent-1",
  name: "Agent",
  enabled: true,
  cli: { adapter: "codex-acp", binary: "/usr/bin/codex", env: {}, approvalMode: "ask" }
};

function requestFrame(method, params, key = `idem_${method.replace(/\./g, "_")}_0000000001`) {
  return {
    v: 1,
    type: "rpc.request",
    id: `msg_${Math.random().toString(36).slice(2, 10)}`,
    hostId: HOST_ID,
    sentAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    idempotencyKey: key,
    payload: { method, params }
  };
}

function setupCoordinator() {
  const messages = [];
  const runs = [];
  const stops = [];
  const resolved = [];
  const coordinator = new RemoteTurnCoordinator({
    getOwner: () => owner,
    runAsOwner: (_id, fn) => fn(),
    requireOwnedConversation: id => (id === conversation.id ? conversation : undefined),
    getProject: () => ({ id: "project-1" }),
    getMembers: () => [member],
    listMessages: () => [...messages],
    appendTurnMessages: (userMsg, assistantMsg) => [userMsg, assistantMsg].map(m => {
      const saved = { ...m, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      messages.push(saved);
      return saved;
    }),
    updateMessage: patch => {
      const target = messages.find(m => m.id === patch.id);
      if (target) Object.assign(target, patch);
    },
    claimConversationSend: () => true,
    acceptConversationSend: () => {},
    releaseConversationSend: () => {},
    conversationSendEvent: () => {},
    acknowledgeConversationSend: () => {},
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: (args, sink) => new Promise((resolve, reject) => runs.push({ args, sink, resolve, reject })),
    loadStop: () => sessionId => {
      stops.push(sessionId);
      return true;
    },
    resolvePermission: (sessionId, requestId, decision) => {
      resolved.push({ kind: "permission", sessionId, requestId, decision });
      return true;
    },
    resolveAuthentication: (sessionId, requestId, decision) => {
      resolved.push({ kind: "authentication", sessionId, requestId, decision });
      return true;
    },
    resolveWorkspaceRoots: () => ["/workspace/demo-repo"],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "codex-json", protocol: "acp", capabilities: { toolSession: true } })
  });
  return { coordinator, runs, stops, resolved, messages };
}

test("projectRemoteStreamItems sanitizes paths/secrets, splits oversized chunks, and omits internal metadata", () => {
  const largeText = "α".repeat(20_000); // > 32 KiB in UTF-8
  const projected = projectRemoteStreamItems([
    { kind: "session", sessionId: "internal_session" },
    { kind: "available-commands", commands: [{ name: "secret" }] },
    { kind: "config-options", options: [] },
    { kind: "plan", entries: [] },
    { kind: "content-block", blockType: "image", data: "base64" },
    { kind: "text", role: "assistant", content: `Reading /etc/passwd with token=secret_abc_123\n${largeText}`, append: false, messageId: "msg_1" },
    { kind: "thinking", content: "Thinking about /Users/alice/private.txt" },
    { kind: "tool-call", tool: "read_file", id: "tc_1", status: "running", toolKind: "read", input: { path: "/workspace/demo-repo/src/index.ts", api_key: "sk-live" } },
    { kind: "tool-result", tool: "read_file", id: "tc_1", content: "ok password=hunter2", isError: false },
    { kind: "command", command: "cat /etc/shadow", cwd: "/should/not/appear" },
    { kind: "command-output", content: "stdout line", stream: "stdout" },
    { kind: "file-edit", path: "/workspace/demo-repo/src/main.ts", action: "update", patch: "+hello" },
    { kind: "file-edit", path: "/Users/alice/outside.ts", action: "create" },
    { kind: "usage", inputTokens: 10, outputTokens: 20, totalTokens: 30, totalCost: 0.01 },
    { kind: "error", message: "failed secret=xyz", terminal: true },
    { kind: "done", exitCode: 0 }
  ], { cwd: "/workspace/demo-repo", workspaceRoots: ["/workspace/demo-repo"] });

  assert.equal(projected.some(item => ["session", "available-commands", "config-options", "plan", "content-block"].includes(item.kind)), false);
  const textItems = projected.filter(item => item.kind === "text");
  assert.equal(textItems.length >= 2, true);
  assert.equal(textItems[0].append, false);
  assert.equal(textItems[1].append, true);
  for (const item of textItems) {
    assert.ok(Buffer.byteLength(item.content, "utf8") <= MAX_CHUNK_BYTES);
    assert.doesNotMatch(item.content, /secret_abc_123/);
    assert.doesNotMatch(item.content, /\/etc\/passwd/);
  }
  const thinking = projected.find(item => item.kind === "thinking");
  assert.doesNotMatch(thinking.content, /\/Users\/alice/);
  const toolCall = projected.find(item => item.kind === "tool-call");
  assert.doesNotMatch(toolCall.inputPreview ?? "", /sk-live/);
  assert.match(toolCall.inputPreview ?? "", /src\/index\.ts/);
  const cmd = projected.find(item => item.kind === "command");
  assert.equal("cwd" in cmd, false);
  assert.doesNotMatch(cmd.command, /\/etc\/shadow/);
  const insideEdit = projected.find(item => item.kind === "file-edit" && item.action === "update");
  assert.equal(insideEdit.path, "src/main.ts");
  const outsideEdit = projected.find(item => item.kind === "file-edit" && item.action === "create");
  assert.equal(outsideEdit.path, "[local-path]");

  // Verify every projected item passes EventRingBuffer & Ajv v1 Envelope validation.
  const ring = new EventRingBuffer(HOST_ID);
  for (const [index, item] of projected.entries()) {
    const frames = ring.publish({ name: "run.stream", data: { runId: "run_1", conversationId: "conv_1", item, index } });
    assert.equal(frames.length, 1);
    assert.equal(validateEnvelope(frames[0]), true, JSON.stringify(validateEnvelope.errors));
    assert.ok(Buffer.byteLength(JSON.stringify(frames[0]), "utf8") <= MAX_FRAME_BYTES);
  }
});

test("TurnWriteDispatcher emits valid v1 events across send, stream, decisions, finish, and stop", async (t) => {
  const database = new Database(":memory:");
  installHostIdempotencySchema(database);
  t.after(() => database.close());

  const { coordinator, runs, stops, resolved } = setupCoordinator();
  const ring = new EventRingBuffer(HOST_ID);
  const emitted = [];
  const publish = event => {
    for (const frame of ring.publish(event)) {
      assert.equal(validateEnvelope(frame), true, JSON.stringify(validateEnvelope.errors));
      emitted.push(frame);
    }
  };
  const dispatch = createTurnWriteDispatcher({
    database,
    hostId: HOST_ID,
    authenticatedAdminId: ADMIN_ID,
    coordinator,
    notifyMessagesChanged: () => {},
    notifyConversationsChanged: () => {}
  });

  // 1. Send -> stream -> auth + perm respond -> finish
  const sendRes = await dispatch(requestFrame("conversation.send", { conversationId: conversation.id, content: "run task" }, "idem_send_disp_0000000001"), publish);
  assert.equal(sendRes.ok, true);
  const runId = sendRes.value.runId;
  assert.equal(emitted[0].payload.name, "run.started");
  assert.equal(emitted[0].payload.data.runId, runId);

  runs[0].sink({ type: "items", items: [{ kind: "thinking", content: "analyzing" }, { kind: "text", role: "assistant", content: "working" }] });
  runs[0].sink({ type: "authentication", request: { requestId: "auth_1", sessionId: runId, agentName: "Agent", methods: [{ methodId: "oauth", name: "OAuth" }] } });
  runs[0].sink({ type: "permission", request: { requestId: "perm_1", sessionId: runId, toolCall: { title: "Edit README", kind: "edit" }, options: [{ optionId: "allow-once", kind: "allow_once" }] } });

  assert.equal(emitted.some(f => f.payload.name === "run.stream" && f.payload.data.item.kind === "thinking"), true);
  assert.equal(emitted.some(f => f.payload.name === "authentication.requested" && f.payload.data.decisionId === "auth_1"), true);
  assert.equal(emitted.some(f => f.payload.name === "permission.requested" && f.payload.data.decisionId === "perm_1"), true);

  const authRes = await dispatch(requestFrame("authentication.respond", { decisionId: "auth_1", allow: false }, "idem_auth_disp_0000000001"), publish);
  assert.deepEqual(authRes, { ok: true, value: { decisionId: "auth_1", resolved: true } });
  const permRes = await dispatch(requestFrame("permission.respond", { decisionId: "perm_1", allow: true }, "idem_perm_disp_0000000001"), publish);
  assert.deepEqual(permRes, { ok: true, value: { decisionId: "perm_1", resolved: true } });
  assert.equal(resolved.length, 2);

  // Duplicate key must be rejected by guard without hitting coordinator again.
  const permDup = await dispatch(requestFrame("permission.respond", { decisionId: "perm_1", allow: true }, "idem_perm_disp_0000000001"), publish);
  assert.equal(permDup.ok, false);
  assert.equal(permDup.error.code, "duplicate_request");

  // Already resolved decision with fresh key yields not_found.
  const permStale = await dispatch(requestFrame("permission.respond", { decisionId: "perm_1", allow: true }, "idem_perm_disp_0000000002"), publish);
  assert.equal(permStale.ok, false);
  assert.equal(permStale.error.code, "not_found");

  assert.equal(emitted.some(f => f.payload.name === "authentication.resolved" && f.payload.data.allow === false), true);
  assert.equal(emitted.some(f => f.payload.name === "permission.resolved" && f.payload.data.allow === true), true);

  runs[0].sink({ type: "done", exitCode: 0 });
  runs[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(emitted.at(-1).payload.name, "run.finished");

  // 2. Second run -> run.stop -> run.stopped (only emitted once)
  const emittedCountBeforeSecond = emitted.length;
  const secondRes = await dispatch(requestFrame("conversation.send", { conversationId: conversation.id, content: "stop me" }, "idem_send_disp_0000000002"), publish);
  assert.equal(secondRes.ok, true);
  const secondRunId = secondRes.value.runId;
  const stopRes = await dispatch(requestFrame("run.stop", { runId: secondRunId }, "idem_stop_disp_0000000001"), publish);
  assert.deepEqual(stopRes, { ok: true, value: { runId: secondRunId, status: "stopped" } });
  assert.deepEqual(stops, [secondRunId]);

  runs[1].sink({ type: "done", exitCode: 130 });
  runs[1].resolve();
  await new Promise(resolve => setImmediate(resolve));

  const secondEvents = emitted.slice(emittedCountBeforeSecond).filter(f => f.payload.name === "run.stopped");
  assert.equal(secondEvents.length, 1);

  // Stopping an unknown/finished run returns not_found.
  const stopMissing = await dispatch(requestFrame("run.stop", { runId: "run_missing" }, "idem_stop_disp_0000000002"), publish);
  assert.equal(stopMissing.ok, false);
  assert.equal(stopMissing.error.code, "not_found");
});

test("assistant deltas keep streaming and saving between bounded message checkpoints", async (t) => {
  const database = new Database(":memory:");
  installHostIdempotencySchema(database);
  t.after(() => database.close());
  const { coordinator, runs, messages } = setupCoordinator();
  const events = [];
  const checkpoints = [];
  let now = Date.now();
  const dispatch = createTurnWriteDispatcher({
    database,
    hostId: HOST_ID,
    authenticatedAdminId: ADMIN_ID,
    coordinator,
    now: () => now,
    notifyMessagesChanged: () => checkpoints.push(messages.find(message => message.role === "assistant")?.content),
    notifyConversationsChanged: () => {}
  });
  const result = await dispatch(requestFrame("conversation.send", { conversationId: conversation.id, content: "Run task" }),
    event => events.push(event));
  assert.equal(result.ok, true);
  assert.deepEqual(checkpoints, ["[]"], "the start notification publishes the saved placeholder");

  const delta = content => runs[0].sink({ type: "items", items: [{ kind: "text", role: "assistant", content, append: true }] });
  delta("first");
  now += 100;
  delta(" second");
  assert.equal(checkpoints.length, 1, "each delta must not republish the accumulated reply");
  assert.match(messages.find(message => message.role === "assistant").content, /first second/);

  now += 900;
  runs[0].sink({ type: "items", items: [{ kind: "thinking", content: "plan" }] });
  assert.equal(checkpoints.length, 1, "hidden activity alone does not publish a reply checkpoint");
  delta(" third");
  assert.equal(checkpoints.length, 2);
  assert.match(checkpoints[1], / third/);
  now += 100;
  delta(" final");
  assert.equal(checkpoints.length, 2);
  assert.deepEqual(events.filter(event => event.name === "run.stream" && event.data.item.kind === "text")
    .map(event => event.data.item.content), ["first", " second", " third", " final"]);

  runs[0].sink({ type: "done", exitCode: 0 });
  runs[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.at(-1).name, "run.finished");
  assert.equal(checkpoints.length, 3, "terminal persistence bypasses the checkpoint interval");
  assert.match(checkpoints[2], / final/);
});

test("createReadonlyRemoteHost routes all 4 M5 writes when writeDispatcher is attached and rejects unsupported writes", async (t) => {
  const database = new Database(":memory:");
  installHostIdempotencySchema(database);
  t.after(() => database.close());

  const { coordinator } = setupCoordinator();
  const writeDispatcher = createTurnWriteDispatcher({
    database,
    hostId: HOST_ID,
    authenticatedAdminId: ADMIN_ID,
    coordinator,
    notifyMessagesChanged: () => {},
    notifyConversationsChanged: () => {}
  });
  const host = createReadonlyRemoteHost({
    hostId: HOST_ID,
    status: () => ({ hostId: HOST_ID, online: true, appVersion: "test", protocolVersion: 1, remoteEnabled: true, activeRunCount: 0, pendingDecisionCount: 0, activeTerminalCount: 0 }),
    writeDispatcher,
    runtimeState: { activeRuns: () => coordinator.activeRuns(), pendingDecisions: () => coordinator.pendingDecisions() }
  });
  const sent = [];
  const relay = { send: frame => { sent.push(frame); return true; } };
  host.onFrame(requestFrame("run.stop", { runId: "run_none" }, "idem_host_stop_0000000001"), relay);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent[0].payload.ok, false);
  assert.equal(sent[0].payload.error.code, "not_found");

  sent.length = 0;
  host.onFrame(requestFrame("terminal.create", { projectId: "project-1" }, "idem_host_term_0000000001"), relay);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent[0].payload.ok, false);
  assert.equal(sent[0].payload.error.code, "method_not_allowed");
  assert.equal(typeof ReadOnlyRemoteService.prototype.enableDevelopmentWrites, "function");
});

test("TurnWriteDispatcher passes attachmentIds to coordinator and maps attachment_not_found to not_found", async (t) => {
  const database = new Database(":memory:");
  installHostIdempotencySchema(database);
  t.after(() => database.close());

  const { runs, stops, resolved, messages } = setupCoordinator();
  void stops; void resolved;
  const startedArgs = [];
  const coordinatorWithAttachments = {
    activeRuns: () => [],
    pendingDecisions: () => [],
    getRunContext: () => ({ conversationId: conversation.id, agentId: member.id, workspaceRoots: ["/workspace/demo-repo"], lastEmittedItems: [] }),
    getDecisionSummary: () => undefined,
    wasStopped: () => false,
    getRunConversationId: () => conversation.id,
    start(convId, content, sink, attachmentIds) {
      startedArgs.push({ convId, content, attachmentIds });
      if (attachmentIds?.includes("att_missing")) {
        throw new Error("attachment_not_found");
      }
      runs.push({ sink });
      messages.push({ id: "msg_att_u", role: "user", content });
      return { conversationId: convId, messageId: "msg_att_u", runId: "run_att_1" };
    }
  };
  const dispatch = createTurnWriteDispatcher({
    database,
    hostId: HOST_ID,
    authenticatedAdminId: ADMIN_ID,
    coordinator: coordinatorWithAttachments,
    notifyMessagesChanged: () => {},
    notifyConversationsChanged: () => {}
  });

  const missingRes = await dispatch(
    requestFrame("conversation.send", { conversationId: conversation.id, content: "", attachmentIds: ["att_missing"] }, "idem_send_att_miss_000001"),
    () => {}
  );
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.error.code, "not_found");

  const okRes = await dispatch(
    requestFrame("conversation.send", { conversationId: conversation.id, content: "", attachmentIds: ["att_valid_01"] }, "idem_send_att_ok_0000001"),
    () => {}
  );
  assert.equal(okRes.ok, true);
  assert.deepEqual(startedArgs[1], {
    convId: conversation.id,
    content: "",
    attachmentIds: ["att_valid_01"]
  });
});
