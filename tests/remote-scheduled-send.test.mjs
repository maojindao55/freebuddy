import "./fixtures/electron-stub.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";
import { installHostIdempotencySchema } from "@freebuddy/storage-sqlite";

const v1 = (rel) =>
  JSON.parse(fs.readFileSync(path.join(process.cwd(), "protocol/remote/v1", rel), "utf8"));
const schemaManifest = v1("schema-manifest.json");
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
for (const relativePath of schemaManifest.schemas) ajv.addSchema(v1(relativePath));
const scheduledSendSchema = v1("methods/scheduledSend.schema.json");
const eventsSchema = v1("events.schema.json");

const validateListResult = ajv.compile({ $ref: `${scheduledSendSchema.$id}#/$defs/scheduledSend.list.result` });
const validateSetResult = ajv.compile({ $ref: `${scheduledSendSchema.$id}#/$defs/scheduledSend.set.result` });
const validateCancelResult = ajv.compile({ $ref: `${scheduledSendSchema.$id}#/$defs/scheduledSend.cancel.result` });
const validateSendNowResult = ajv.compile({ $ref: `${scheduledSendSchema.$id}#/$defs/scheduledSend.sendNow.result` });
const validateUpdatedEvent = ajv.compile({ $ref: `${eventsSchema.$id}#/$defs/EventPayload` });

const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
const users = await import("../dist-electron/cli/users.js");
const { createConversation } = await import("../dist-electron/cli/conversations.js");
const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");
const { AdminDispatcher } = await import("../dist-electron/remote/adminDispatcher.js");
const { SnapshotService } = await import("../dist-electron/remote/snapshotService.js");
const { createTurnWriteDispatcher } = await import("../dist-electron/remote/turnWriteDispatcher.js");
const { RemoteTurnCoordinator } = await import("../dist-electron/remote/turnCoordinator.js");
const {
  createMainProcessScheduledSendFallbackDispatcher,
  projectRemoteScheduledSendUpdatedEvent
} = await import("../dist-electron/remote/scheduledSendService.js");
const { listScheduledTasks } = await import("../dist-electron/cli/scheduledTasks.js");

let sqliteAvailable = true;
try {
  new Database(":memory:").close();
} catch {
  sqliteAvailable = false;
}

function createFakeCoordinator(owner, startedTurns) {
  return new RemoteTurnCoordinator({
    getOwner: () => owner,
    runAsOwner: (_id, fn) => fn(),
    requireOwnedConversation: (id) => ({
      id,
      ownerId: owner.id,
      title: "Test",
      agentId: "cli-codex-acp",
      agentName: "Codex",
      adapter: "codex-acp",
      archived: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }),
    getProject: () => undefined,
    getMembers: () => [
      {
        id: "cli-codex-acp",
        name: "Codex",
        enabled: true,
        cli: { adapter: "codex-acp", binary: "codex", extraArgs: [], approvalMode: "ask" }
      }
    ],
    listMessages: () => [],
    appendTurnMessages: (userInput, assistantInput) => [
      { ...userInput, createdAt: new Date().toISOString() },
      { ...assistantInput, createdAt: new Date().toISOString() }
    ],
    updateMessage: () => {},
    claimConversationSend: () => true,
    acceptConversationSend: () => {},
    releaseConversationSend: () => {},
    conversationSendEvent: () => {},
    acknowledgeConversationSend: () => {},
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: async (args, sink) => {
      startedTurns.push(args);
      sink({ type: "done", exitCode: 0 });
    },
    loadStop: () => () => false,
    resolvePermission: () => false,
    resolveAuthentication: () => false,
    resolveWorkspaceRoots: () => [],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "codex-json", protocol: "acp", capabilities: {} })
  });
}

test("remote scheduledSend RPCs validate schemas, enforce idempotency, persist to SQLite, and dispatch via main-process fallback", { skip: !sqliteAvailable }, async (t) => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  installHostIdempotencySchema(db);
  setDbForTest(db);
  users.setDbForTest(db);
  t.after(() => {
    users.setDbForTest(null);
    setDbForTest(null);
    db.close();
  });

  const { user: owner } = users.createUser({ username: "owner", password: "password123", isOwner: true });
  const conv = runAsCaller(owner.id, () =>
    createConversation({
      id: "conv_sched_e2e",
      title: "Scheduled Chat",
      agentId: "cli-codex-acp",
      agentName: "Codex",
      adapter: "codex-acp",
      approvalMode: "ask"
    })
  );

  const startedTurns = [];
  const coordinator = createFakeCoordinator(
    { id: owner.id, username: owner.username, isOwner: true, disabled: false },
    startedTurns
  );
  const hostId = "host_sched_e2e";
  let nowMs = Date.parse("2026-12-21T07:00:00.000Z");

  const snapshots = new SnapshotService(
    () => ({
      hostId,
      online: true,
      appVersion: "0.11.19",
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: 0,
      pendingDecisionCount: 0,
      activeTerminalCount: 0
    }),
    () => 1
  );
  const readDispatch = new AdminDispatcher(hostId, snapshots, () => nowMs);
  const writeDispatch = createTurnWriteDispatcher({
    database: db,
    hostId,
    authenticatedAdminId: "admin_1",
    coordinator,
    now: () => nowMs,
    notifyMessagesChanged: () => {},
    notifyConversationsChanged: () => {}
  });

  const publishedEvents = [];
  let seq = 0;
  const readRpc = async (method, params = {}) => {
    const res = await readDispatch.dispatch({
      v: 1,
      type: "rpc.request",
      id: `read_${++seq}`,
      hostId,
      sentAt: new Date(nowMs).toISOString(),
      payload: { method, params }
    });
    return res.payload;
  };
  const writeRpc = async (method, params = {}, idemKey) => {
    const id = ++seq;
    return writeDispatch(
      {
        v: 1,
        type: "rpc.request",
        id: `write_${id}`,
        hostId,
        sentAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 30_000).toISOString(),
        idempotencyKey: idemKey ?? `idem_sched_${String(id).padStart(16, "0")}`,
        payload: { method, params }
      },
      (event) => publishedEvents.push(event)
    );
  };

  // 1. Set delayed message with delayMs.
  const setRes = await writeRpc(
    "scheduledSend.set",
    {
      conversationId: conv.id,
      content: "十五分钟后继续跑测试",
      triggerKind: "delay",
      delayMs: 900_000
    },
    "idem_sched_set_000000000001"
  );
  assert.equal(setRes.ok, true);
  assert.equal(validateSetResult(setRes.value), true, JSON.stringify(validateSetResult.errors));
  assert.equal(setRes.value.item.content, "十五分钟后继续跑测试");
  assert.equal(setRes.value.item.status, "pending");
  assert.equal(Date.parse(setRes.value.item.fireAt), nowMs + 900_000);
  assert.equal(
    validateUpdatedEvent(publishedEvents.at(-1)),
    true,
    JSON.stringify(validateUpdatedEvent.errors)
  );

  // 2. Replay same idempotency key returns identical item without duplicating DB rows.
  const replayRes = await writeRpc(
    "scheduledSend.set",
    {
      conversationId: conv.id,
      content: "十五分钟后继续跑测试",
      triggerKind: "delay",
      delayMs: 900_000
    },
    "idem_sched_set_000000000001"
  );
  assert.equal(replayRes.ok, true);
  assert.equal(replayRes.value.item.taskId, setRes.value.item.taskId);

  // 3. List returns the persisted item.
  const listRes = await readRpc("scheduledSend.list", { conversationId: conv.id });
  assert.equal(listRes.ok, true);
  assert.equal(validateListResult(listRes.result), true, JSON.stringify(validateListResult.errors));
  assert.equal(listRes.result.items.length, 1);
  assert.equal(listRes.result.items[0].taskId, setRes.value.item.taskId);

  // 4. Reject past fireAt timestamp.
  const pastRes = await writeRpc("scheduledSend.set", {
    conversationId: conv.id,
    content: "bad time",
    triggerKind: "schedule",
    fireAt: new Date(nowMs - 60_000).toISOString()
  });
  assert.equal(pastRes.ok, false);
  assert.equal(pastRes.error.code, "invalid_request");

  // 5. Cancel removes task and emits scheduledSend.updated without item.
  const cancelRes = await writeRpc("scheduledSend.cancel", {
    conversationId: conv.id,
    taskId: setRes.value.item.taskId
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(validateCancelResult(cancelRes.value), true, JSON.stringify(validateCancelResult.errors));
  assert.equal(cancelRes.value.cancelled, true);
  const afterCancelEvent = projectRemoteScheduledSendUpdatedEvent(conv.id, { now: () => nowMs });
  assert.equal(afterCancelEvent.item, undefined);
  assert.equal(validateUpdatedEvent({ name: "scheduledSend.updated", data: afterCancelEvent }), true);

  // 6. Schedule again and verify main-process fallback dispatches it once due.
  const second = await writeRpc("scheduledSend.set", {
    conversationId: conv.id,
    content: "由主进程兜底发出",
    triggerKind: "delay",
    delayMs: 60_000
  });
  assert.equal(second.ok, true);
  const storedTask = runAsCaller(owner.id, () => listScheduledTasks().find((item) => item.id === second.value.item.taskId));
  assert.ok(storedTask);
  db.prepare("UPDATE scheduled_tasks SET fire_at_ms = ?, next_run_at = ? WHERE id = ?").run(
    Date.now() - 10_000,
    new Date(Date.now() - 10_000).toISOString(),
    storedTask.id
  );
  const dueTask = runAsCaller(owner.id, () => listScheduledTasks().find((item) => item.id === storedTask.id));
  const fallback = createMainProcessScheduledSendFallbackDispatcher(coordinator);
  await fallback(dueTask);
  assert.equal(startedTurns.length, 1);
  assert.ok(startedTurns[0].prompt.includes("由主进程兜底发出"));
  const remaining = runAsCaller(owner.id, () => listScheduledTasks().find((item) => item.id === storedTask.id));
  assert.equal(remaining, undefined);

  // 7. sendNow triggers successfully when a scheduled task exists.
  const third = await writeRpc("scheduledSend.set", {
    conversationId: conv.id,
    content: "立即补发",
    triggerKind: "schedule",
    fireAt: new Date(nowMs + 3_600_000).toISOString()
  });
  assert.equal(third.ok, true);
  const sendNowRes = await writeRpc("scheduledSend.sendNow", {
    conversationId: conv.id,
    taskId: third.value.item.taskId
  });
  assert.equal(sendNowRes.ok, true);
  assert.equal(validateSendNowResult(sendNowRes.value), true, JSON.stringify(validateSendNowResult.errors));
  assert.equal(sendNowRes.value.triggered, true);
});
