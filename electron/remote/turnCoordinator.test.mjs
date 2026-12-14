import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import Database from "better-sqlite3";
import { RemoteTurnCoordinator, createRemoteTurnId } from "../../dist-electron/remote/turnCoordinator.js";
import { migrate, setDbForTest } from "../../dist-electron/cli/db.js";
import { createUser } from "../../dist-electron/cli/users.js";
import { createProject } from "../../dist-electron/cli/projects.js";
import { appendMessage, createConversation, listMessages, requireOwnedConversation, updateMessage } from "../../dist-electron/cli/conversations.js";
import { getCallerUserId, isCallerAdmin, runAsCaller } from "../../dist-electron/cli/callerContext.js";
import { runLegacyCliAgent } from "../../dist-electron/cli/legacyRuntime.js";
import { createRemoteTurnCoordinator } from "../../dist-electron/remote/turnCoordinator.js";
import {
  acceptHeadlessConversationSend, claimConversationSend, claimHeadlessConversationSend,
  conversationSendEvent, getMessageQueue, releaseConversationSend,
  releaseHeadlessConversationSend, retainHeadlessConversationSendRecovery,
  acknowledgeConversationSend
} from "../../dist-electron/cli/messageQueue.js";
import { failTaskAfterStartupError, insertTask, retryStartupTaskFailure, updateTaskStatus, waitForCliRunCompletion } from "../../dist-electron/cli/runtimeShared.js";

const owner = { id: "owner-1", username: "owner", isOwner: true, disabled: false };
const conversation = {
  id: "conversation-1", title: "Chat", agentId: "agent-1", agentName: "Agent",
  adapter: "codex-acp", cwd: "/local/project", projectId: "project-1",
  skillSnapshot: [], archived: false, ownerId: owner.id
};
const member = {
  id: "agent-1", name: "Agent", enabled: true,
  cli: { adapter: "codex-acp", binary: "/configured/codex", env: { SAFE_SETTING: "configured" }, approvalMode: "ask" }
};

function setup(overrides = {}) {
  const messages = [];
  const updates = [];
  const runs = [];
  const decisions = [];
  const acknowledgements = [];
  const cancellations = [];
  const deps = {
    getOwner: () => owner,
    runAsOwner: (_ownerId, callback) => callback(),
    requireOwnedConversation: () => conversation,
    getProject: () => ({ id: "project-1" }),
    getMembers: () => [member],
    listMessages: () => [...messages],
    appendTurnMessages: (userMessage, assistantMessage) => [userMessage, assistantMessage].map((message) => {
      const saved = { ...message, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      messages.push(saved);
      return saved;
    }),
    updateMessage: (patch) => {
      updates.push(patch);
      if (overrides.failUpdate?.(patch)) throw new Error("database write failed");
      const target = messages.find((message) => message.id === patch.id);
      if (target) Object.assign(target, patch);
    },
    claimConversationSend: () => true,
    acceptConversationSend: () => {},
    releaseConversationSend: () => {},
    conversationSendEvent: () => {},
    acknowledgeConversationSend: (messageId) => {
      acknowledgements.push({ messageId, status: messages.find((message) => message.id === messageId)?.status });
    },
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: (args, sink) => new Promise((resolve, reject) => runs.push({ args, sink, resolve, reject })),
    loadStop: () => () => true,
    cancelConversationSend: (runId) => cancellations.push(runId),
    resolvePermission: (_runId, _requestId, decision) => { decisions.push(decision); return true; },
    resolveAuthentication: (_runId, _requestId, decision) => { decisions.push(decision); return true; },
    resolveWorkspaceRoots: () => ["/local/project"],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "raw", protocol: "acp", capabilities: { toolSession: true } })
  };
  const coordinator = new RemoteTurnCoordinator({ ...deps, ...overrides });
  return { coordinator, messages, updates, runs, decisions, acknowledgements, cancellations };
}

const turnResult = (entry, exitCode) => {
  entry.sink({ type: "done", exitCode });
  entry.resolve();
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("headless coordinator persists a completed turn and resolves local runtime configuration", async () => {
  const state = setup();
  const events = [];
  const result = state.coordinator.start(conversation.id, "hello", (event) => events.push(event));
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].args.cwd, conversation.cwd);
  assert.deepEqual(state.runs[0].args.workspaceRoots, ["/local/project"]);
  assert.equal(state.runs[0].args.agentId, member.id);
  assert.equal(state.runs[0].args.binary, member.cli.binary);
  assert.deepEqual(state.runs[0].args.env, member.cli.env);
  assert.equal(state.runs[0].args.approvalMode, "ask");
  assert.equal(state.runs[0].args.configOptionOverrides, undefined);
  assert.equal("webContents" in state.runs[0].args, false);
  assert.equal(state.messages[0].role, "user");
  assert.equal(state.messages[0].authorUsername, owner.username);
  assert.equal(state.messages[1].role, "assistant");
  assert.equal(state.messages[1].taskId, result.runId);
  const remoteIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  for (const id of [result.runId, state.messages[0].id, state.messages[1].id]) assert.match(id, remoteIdPattern);
  assert.equal(state.messages[1].taskId, result.runId, "assistant message remains linked to its task/run");
  assert.notEqual(state.messages[0].id, state.messages[1].id);

  state.runs[0].sink({ type: "items", items: [{ kind: "text", role: "assistant", content: "answer" }] });
  turnResult(state.runs[0], 0);
  await flush();

  assert.equal(state.messages[1].status, "done");
  assert.deepEqual(JSON.parse(state.messages[1].content).map((item) => item.kind), ["text", "done"]);
  assert.deepEqual(events.map((event) => event.type), ["items", "done"]);
});

test("remote turn ID generation is valid even when the random source starts with a forbidden character", () => {
  for (const randomPrefix of ["-", "_"]) {
    const id = createRemoteTurnId(() => `${randomPrefix}deterministic_fixture`);
    assert.match(id, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
    assert.equal(id, `r_${randomPrefix}deterministic_fixture`);
  }
});

test("failed runtime calls persist an error terminal state", async () => {
  const state = setup({ run: () => Promise.reject(new Error("spawn failed")) });
  state.coordinator.start(conversation.id, "hello");
  await flush();
  await flush();
  const assistant = state.messages.find((message) => message.role === "assistant");
  assert.equal(assistant.status, "failed");
  const items = JSON.parse(assistant.content);
  assert.equal(items[0].kind, "error");
  assert.equal(items.at(-1).kind, "done");
});

test("a runtime that resolves without starting or emitting done persists a failed terminal", async () => {
  const state = setup({ run: () => Promise.resolve() });
  state.coordinator.start(conversation.id, "hello");
  await flush();

  assert.equal(state.messages[1].status, "failed");
  assert.equal(JSON.parse(state.messages[1].content).at(-1).exitCode, -1);
  assert.deepEqual(state.acknowledgements.map((item) => item.status), ["failed"]);
});

test("legacy runtime startup may resolve before output and done; headless turn stays locked until one persisted terminal", async () => {
  const state = setup({
    run: (args, sink) => waitForCliRunCompletion((legacySink) => {
      state.runs.push({ args, sink: legacySink });
      legacySink({ type: "started", pid: 41 });
      return Promise.resolve();
    }, sink)
  });
  const result = state.coordinator.start(conversation.id, "hello");
  await flush(); // cliRun's startup promise has resolved; the child is still alive.

  assert.equal(state.messages[1].status, "running");
  assert.throws(() => state.coordinator.start(conversation.id, "overlap"), /conversation_busy/);
  assert.equal(await state.coordinator.stop(result.runId), true);
  assert.equal("webContents" in state.runs[0].args, false);

  state.runs[0].sink({ type: "items", items: [{ kind: "text", role: "assistant", content: "legacy output" }] });
  state.runs[0].sink({ type: "done", exitCode: 130 });
  await flush();

  const assistant = state.messages[1];
  assert.equal(assistant.status, "killed");
  const items = JSON.parse(assistant.content);
  assert.equal(items.filter((item) => item.kind === "done").length, 1);
  assert.equal(items.at(-1).exitCode, 130);
  assert.match(assistant.content, /legacy output/);
  assert.equal(state.updates.filter((patch) => ["done", "failed", "killed"].includes(patch.status)).length, 1);
  assert.deepEqual(state.acknowledgements.map((item) => item.status), ["killed"]);

  state.runs[0].sink({ type: "items", items: [{ kind: "text", role: "assistant", content: "late output" }] });
  state.runs[0].sink({ type: "done", exitCode: 0 });
  assert.doesNotMatch(assistant.content, /late output/);
  assert.equal(state.acknowledgements.length, 1);
});

test("a terminal persistence failure preserves its intended status through status-only fallback", async () => {
  let failDoneWrite = true;
  const state = setup({
    failUpdate: (patch) => {
      if (failDoneWrite && patch.status === "done") {
        failDoneWrite = false;
        return true;
      }
      return false;
    },
    run: (args, sink) => waitForCliRunCompletion((legacySink) => {
      state.runs.push({ args, sink: legacySink });
      legacySink({ type: "started", pid: 42 });
      return Promise.resolve();
    }, sink)
  });
  state.coordinator.start(conversation.id, "hello");
  await flush();
  state.runs[0].sink({ type: "done", exitCode: 0 });
  state.runs[0].sink({ type: "items", items: [{ kind: "text", role: "assistant", content: "late output" }] });
  state.runs[0].sink({ type: "done", exitCode: 0 });
  await flush();

  assert.equal(state.messages[1].status, "done");
  assert.equal(JSON.parse(state.messages[1].content).filter((item) => item.kind === "done").length, 0);
  assert.doesNotMatch(state.messages[1].content, /late output/);
  assert.deepEqual(state.acknowledgements.map((item) => item.status), ["done"]);
});

test("accepted stop keeps killed through status-only fallback and publishes one stop terminal", async () => {
  const events = [];
  const state = setup({
    failUpdate: (patch) => patch.status === "killed" && patch.content !== undefined
  });
  const result = state.coordinator.start(conversation.id, "stop with status fallback", (event) => events.push(event));
  assert.equal(await state.coordinator.stop(result.runId), true);
  assert.deepEqual(state.cancellations, [result.runId]);
  state.runs[0].sink({ type: "done", exitCode: 130 });
  await flush();

  assert.equal(state.messages[1].status, "killed");
  assert.deepEqual(state.updates.filter((patch) => ["done", "failed", "killed"].includes(patch.status)).map((patch) => patch.status), ["killed", "killed"]);
  assert.deepEqual(events.map((event) => event.type), ["done"]);
  assert.deepEqual(state.acknowledgements.map((item) => item.status), ["killed"]);
});

test("accepted stop recovery retains killed after persistent writes fail and ignores late done output", async () => {
  let failWrites = true;
  let recover;
  const events = [];
  const state = setup({
    failUpdate: (patch) => failWrites && ["done", "failed", "killed"].includes(patch.status),
    retainConversationSendRecovery: (_claim, callback) => { recover = callback; }
  });
  const result = state.coordinator.start(conversation.id, "stop with recovery", (event) => events.push(event));
  assert.equal(await state.coordinator.stop(result.runId), true);
  state.runs[0].sink({ type: "done", exitCode: 130 });
  state.runs[0].sink({ type: "done", exitCode: 0 });
  state.runs[0].resolve();
  await flush();

  assert.equal(state.messages[1].status, "running");
  assert.equal(typeof recover, "function");
  assert.deepEqual(events, []);
  failWrites = false;
  assert.equal(recover(), true);
  assert.equal(state.messages[1].status, "killed");
  assert.equal(JSON.parse(state.messages[1].content).filter((item) => item.kind === "done").length, 1);
  assert.deepEqual(events.map((event) => event.type), ["done"]);
  assert.deepEqual(state.acknowledgements.map((item) => item.status), ["killed"]);
});

test("a start wrapper rejection after a completed task terminal does not rewrite the completed assistant", async () => {
  const events = [];
  const state = setup({
    run: (_args, sink) => {
      sink({ type: "done", exitCode: 0 });
      return Promise.reject(new Error("wrapper rejected after done"));
    }
  });
  state.coordinator.start(conversation.id, "already completed", (event) => events.push(event));
  await flush();

  assert.equal(state.messages[1].status, "done");
  assert.equal(state.updates.filter((patch) => ["done", "failed", "killed"].includes(patch.status)).length, 1);
  assert.deepEqual(events.map((event) => event.type), ["done"]);
});

test("persistent terminal write failures recover the original status and ignore late events", async () => {
  let failWrites = true;
  let recover;
  const state = setup({
    failUpdate: () => failWrites,
    retainConversationSendRecovery: (_claim, callback) => { recover = callback; }
  });
  const { runId } = state.coordinator.start(conversation.id, "hello");
  state.runs[0].sink({ type: "done", exitCode: 0 });
  assert.equal(await state.coordinator.stop(runId), false);
  assert.deepEqual(state.cancellations, []);
  state.runs[0].sink({ type: "items", items: [{ kind: "text", role: "assistant", content: "late output" }] });
  state.runs[0].resolve();
  await flush();

  assert.equal(state.messages[1].status, "running");
  assert.equal(typeof recover, "function");
  failWrites = false;
  assert.equal(recover(), true);
  assert.equal(state.messages[1].status, "done");
  assert.doesNotMatch(state.messages[1].content, /late output/);
  assert.equal(JSON.parse(state.messages[1].content).filter((item) => item.kind === "done").length, 1);
  assert.deepEqual(state.acknowledgements.map((item) => item.status), ["done"]);
});

test("startup throw after task creation closes the orphan and retries before desktop or headless sends", async (t) => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(() => { setDbForTest(null); database.close(); });
  const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
  const chat = createConversation({
    id: "startup-recovery-chat", title: "Startup recovery", agentId: "agent-1",
    agentName: "Agent", adapter: "codex-acp", ownerId: user.id
  });
  const callAsOwner = (callback) => runAsCaller(user.id, callback, true);
  let failStartup = true;
  let rejectTerminalWrites = true;
  const memberOverride = { ...member, cli: { ...member.cli } };
  const coordinator = new RemoteTurnCoordinator({
    getOwner: () => ({ ...owner, id: user.id }),
    runAsOwner: (_id, callback) => callAsOwner(callback),
    requireOwnedConversation: (id) => callAsOwner(() => requireOwnedConversation(id)),
    getProject: () => undefined,
    getMembers: () => [memberOverride],
    listMessages: (id) => callAsOwner(() => listMessages(id)),
    appendTurnMessages: (userInput, assistantInput) => callAsOwner(() => database.transaction(() => [
      appendMessage(userInput), appendMessage(assistantInput)
    ])()),
    updateMessage: (patch) => {
      if (rejectTerminalWrites && ["done", "failed", "killed"].includes(patch.status)) throw new Error("storage unavailable");
      callAsOwner(() => updateMessage(patch));
    },
    claimConversationSend: claimHeadlessConversationSend,
    acceptConversationSend: acceptHeadlessConversationSend,
    releaseConversationSend: releaseHeadlessConversationSend,
    conversationSendEvent,
    acknowledgeConversationSend,
    retainConversationSendRecovery: retainHeadlessConversationSendRecovery,
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: async (args, sink) => {
      callAsOwner(() => insertTask(args, "/tmp/startup-recovery.log"));
      if (failStartup) {
        callAsOwner(() => failTaskAfterStartupError(args.sessionId, "startup failed", false));
        throw new Error("startup failed");
      }
      callAsOwner(() => updateTaskStatus(args.sessionId, "done", 0));
      sink({ type: "done", exitCode: 0 });
    },
    loadStop: () => () => false,
    resolvePermission: () => false,
    resolveAuthentication: () => false,
    resolveWorkspaceRoots: () => [],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "raw", protocol: "acp", capabilities: { toolSession: true } })
  });

  const first = coordinator.start(chat.id, "first attempt");
  await flush();
  await flush();
  const firstAssistant = callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === first.runId);
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(first.runId).status, "failed");
  assert.equal(firstAssistant.status, "running");
  assert.equal(callAsOwner(() => claimConversationSend({ conversationId: chat.id, sessionId: "desktop-blocked" }, 7)), false);
  assert.throws(() => coordinator.start(chat.id, "headless blocked"), /conversation_busy/);

  rejectTerminalWrites = false;
  const snapshot = callAsOwner(() => getMessageQueue(chat.id));
  assert.equal(snapshot.busy, false);
  assert.equal(callAsOwner(() => listMessages(chat.id)).find((message) => message.id === firstAssistant.id).status, "failed");
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM conversation_messages WHERE task_id = ? AND role = 'assistant'").get(first.runId).count, 1);

  database.prepare(`INSERT INTO cli_tasks(id,agent_id,agent_name,adapter,status,prompt,created_at,updated_at)
    VALUES (?,'agent','Agent','codex-acp',?,'work','now','now')`).run("already-killed", "killed");
  database.prepare(`INSERT INTO cli_tasks(id,agent_id,agent_name,adapter,status,prompt,created_at,updated_at)
    VALUES (?,'agent','Agent','codex-acp',?,'work','now','now')`).run("live-process", "running");
  assert.equal(failTaskAfterStartupError("already-killed", "late startup error", false), false);
  assert.equal(failTaskAfterStartupError("live-process", "startup error", true), false);
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = 'already-killed'").get().status, "killed");
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = 'live-process'").get().status, "running");

  const desktopClaim = { conversationId: chat.id, sessionId: "desktop-after-recovery" };
  assert.equal(callAsOwner(() => claimConversationSend(desktopClaim, 7)), true);
  callAsOwner(() => releaseConversationSend(desktopClaim, 7));
  failStartup = false;
  const next = coordinator.start(chat.id, "headless after recovery");
  await flush();
  assert.equal(callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === next.runId).status, "done");
});

test("startup task repair shares the accepted claim with an already completed assistant", async (t) => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(() => { setDbForTest(null); database.close(); });
  const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
  const chat = createConversation({
    id: "startup-task-compose-chat", title: "Startup task compose", agentId: "agent-1",
    agentName: "Agent", adapter: "codex-acp", ownerId: user.id
  });
  const callAsOwner = (callback) => runAsCaller(user.id, callback, true);
  const memberOverride = { ...member, cli: { ...member.cli } };
  database.exec(`CREATE TRIGGER reject_startup_task_failure BEFORE UPDATE OF status ON cli_tasks
    WHEN NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'task store unavailable'); END`);
  const coordinator = new RemoteTurnCoordinator({
    getOwner: () => ({ ...owner, id: user.id }),
    runAsOwner: (_id, callback) => callAsOwner(callback),
    requireOwnedConversation: (id) => callAsOwner(() => requireOwnedConversation(id)),
    getProject: () => undefined,
    getMembers: () => [memberOverride],
    listMessages: (id) => callAsOwner(() => listMessages(id)),
    appendTurnMessages: (userInput, assistantInput) => callAsOwner(() => database.transaction(() => [
      appendMessage(userInput), appendMessage(assistantInput)
    ])()),
    updateMessage: (patch) => callAsOwner(() => updateMessage(patch)),
    claimConversationSend: claimHeadlessConversationSend,
    acceptConversationSend: acceptHeadlessConversationSend,
    releaseConversationSend: releaseHeadlessConversationSend,
    conversationSendEvent,
    acknowledgeConversationSend,
    retainConversationSendRecovery: retainHeadlessConversationSendRecovery,
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: async (args, sink) => {
      callAsOwner(() => insertTask(args, "/tmp/startup-task-compose.log"));
      try {
        callAsOwner(() => failTaskAfterStartupError(args.sessionId, "startup failed", false));
      } catch {
        retainHeadlessConversationSendRecovery(
          { conversationId: chat.id, sessionId: args.sessionId },
          () => callAsOwner(() => retryStartupTaskFailure(args.sessionId, "startup failed"))
        );
      }
      sink({ type: "done", exitCode: 0 });
      throw new Error("start wrapper rejected after completion");
    },
    loadStop: () => () => false,
    resolvePermission: () => false,
    resolveAuthentication: () => false,
    resolveWorkspaceRoots: () => [],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "raw", protocol: "acp", capabilities: { toolSession: true } })
  });

  const first = coordinator.start(chat.id, "completed while task repair is pending");
  await flush();
  await flush();
  let assistant = callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === first.runId);
  assert.equal(assistant.status, "done");
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(first.runId).status, "running");
  assert.equal(callAsOwner(() => claimConversationSend({ conversationId: chat.id, sessionId: "desktop-held" }, 7)), false);
  assert.throws(() => coordinator.start(chat.id, "headless held"), /conversation_busy/);

  database.exec("DROP TRIGGER reject_startup_task_failure");
  assert.equal(callAsOwner(() => getMessageQueue(chat.id)).busy, false);
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(first.runId).status, "failed");
  assistant = callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === first.runId);
  assert.equal(assistant.status, "done");

  const desktop = { conversationId: chat.id, sessionId: "desktop-after-task-recovery" };
  assert.equal(callAsOwner(() => claimConversationSend(desktop, 7)), true);
  callAsOwner(() => releaseConversationSend(desktop, 7));
  const headless = { conversationId: chat.id, sessionId: "headless-after-task-recovery" };
  assert.equal(callAsOwner(() => claimHeadlessConversationSend(headless)), true);
  callAsOwner(() => releaseHeadlessConversationSend(headless));

  database.prepare(`INSERT INTO cli_tasks(id,agent_id,agent_name,adapter,status,prompt,created_at,updated_at)
    VALUES ('already-done','agent','Agent','codex-acp','done','finished','now','now')`).run();
  assert.equal(retryStartupTaskFailure("already-done", "late startup error"), true);
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = 'already-done'").get().status, "done");
});

test("stop preserves killed status and a conversation cannot start a concurrent turn", async () => {
  const state = setup();
  const result = state.coordinator.start(conversation.id, "hello");
  assert.throws(() => state.coordinator.start(conversation.id, "again"), /conversation_busy/);
  assert.equal(await state.coordinator.stop(result.runId), true);
  turnResult(state.runs[0], 130);
  await flush();
  const assistant = state.messages.find((message) => message.role === "assistant");
  assert.equal(assistant.status, "killed");
  assert.equal(await state.coordinator.stop(result.runId), false);
  const second = state.coordinator.start(conversation.id, "after stop");
  assert.notEqual(second.runId, result.runId);
  turnResult(state.runs[1], 0);
});

test("headless send checks ownership before reporting a conversation as busy", async () => {
  let currentOwner = owner;
  let claims = 0;
  const state = setup({
    getOwner: () => currentOwner,
    claimConversationSend: () => { claims += 1; return true; }
  });
  state.coordinator.start(conversation.id, "first message");

  currentOwner = null;
  assert.throws(() => state.coordinator.start(conversation.id, "no owner"), { message: "owner_unavailable" });
  currentOwner = { ...owner, id: "owner-replacement" };
  assert.throws(() => state.coordinator.start(conversation.id, "not my conversation"), { message: "conversation_not_found" });
  currentOwner = owner;
  assert.throws(() => state.coordinator.start(conversation.id, "already running"), { message: "conversation_busy" });

  assert.equal(claims, 1);
  assert.equal(state.messages.length, 2);
  assert.equal(state.runs.length, 1);
  turnResult(state.runs[0], 0);
  await flush();
});

test("headless send requires an enabled owner and rejects archived conversations", () => {
  for (const unavailable of [null, { ...owner, disabled: true }, { ...owner, isOwner: false }]) {
    const state = setup({ getOwner: () => unavailable });
    assert.throws(() => state.coordinator.start(conversation.id, "blocked"), { message: "owner_unavailable" });
    assert.deepEqual(state.messages, []);
    assert.deepEqual(state.runs, []);
  }

  const archived = setup({ requireOwnedConversation: () => ({ ...conversation, archived: true }) });
  assert.throws(() => archived.coordinator.start(conversation.id, "blocked"), { message: "conversation_not_found" });
  assert.deepEqual(archived.messages, []);
  assert.deepEqual(archived.runs, []);
});

test("headless stop checks the current owner, current conversation and active run", async () => {
  let currentOwner = owner;
  let currentConversation = conversation;
  const stops = [];
  const state = setup({
    getOwner: () => currentOwner,
    runAsOwner: (id, callback) => runAsCaller(id, callback, true),
    requireOwnedConversation: (id) => currentConversation?.id === id ? currentConversation : undefined,
    loadStop: () => (runId) => {
      stops.push({ runId, userId: getCallerUserId(), admin: isCallerAdmin() });
      return true;
    }
  });
  const { runId } = state.coordinator.start(conversation.id, "stoppable turn");
  for (const unavailable of [null, { ...owner, disabled: true }, { ...owner, isOwner: false }, { ...owner, id: "owner-replacement" }]) {
    currentOwner = unavailable;
    assert.equal(await state.coordinator.stop(runId), false);
  }
  currentOwner = owner;
  currentConversation = { ...conversation, ownerId: "member" };
  assert.equal(await state.coordinator.stop(runId), false);
  currentConversation = undefined;
  assert.equal(await state.coordinator.stop(runId), false);
  currentConversation = conversation;
  assert.equal(await state.coordinator.stop("unknown-run"), false);
  assert.deepEqual(stops, []);
  assert.deepEqual(state.cancellations, []);

  assert.equal(await state.coordinator.stop(runId), true);
  turnResult(state.runs[0], 130);
  await flush();
  assert.equal(await state.coordinator.stop(runId), false);
  assert.deepEqual(stops, [{ runId, userId: owner.id, admin: true }]);
  assert.deepEqual(state.cancellations, [runId]);
});

test("headless stop checks the owner after loading the runtime", async () => {
  let currentOwner = owner;
  let resolveStop;
  const state = setup({
    getOwner: () => currentOwner,
    loadStop: () => new Promise((resolve) => { resolveStop = resolve; })
  });
  const { runId } = state.coordinator.start(conversation.id, "active turn");
  const stop = state.coordinator.stop(runId);
  currentOwner = { ...owner, id: "owner-replacement" };
  let called = false;
  resolveStop(() => { called = true; return true; });
  assert.equal(await stop, false);
  assert.equal(called, false);
  assert.deepEqual(state.cancellations, []);
  turnResult(state.runs[0], 0);
  await flush();
});

test("legacy close preserves an accepted stop and ignores a late close notification", async (t) => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(() => { setDbForTest(null); database.close(); });
  const { user } = createUser({ username: "legacy-stop-owner", password: "password123", isOwner: true });
  const chat = createConversation({
    id: "legacy-stop-chat", title: "Legacy stop", agentId: member.id,
    agentName: member.name, adapter: member.cli.adapter, ownerId: user.id
  });
  const callAsOwner = (callback) => runAsCaller(user.id, callback, true);
  let child;
  const events = [];
  const close = (code) => setImmediate(() => {
    child.stdout.end();
    child.stderr.end();
    child.exitCode = code;
    child.emit("close", code, null);
  });
  const coordinator = new RemoteTurnCoordinator({
    getOwner: () => ({ ...owner, id: user.id }),
    runAsOwner: (_id, callback) => callAsOwner(callback),
    requireOwnedConversation: (id) => callAsOwner(() => requireOwnedConversation(id)),
    getProject: () => ({ id: "project-1" }),
    getMembers: () => [member],
    listMessages: (id) => callAsOwner(() => listMessages(id)),
    appendTurnMessages: (userInput, assistantInput) => callAsOwner(() => database.transaction(() => [
      appendMessage(userInput), appendMessage(assistantInput)
    ])()),
    updateMessage: (patch) => callAsOwner(() => updateMessage(patch)),
    claimConversationSend: claimHeadlessConversationSend,
    acceptConversationSend: acceptHeadlessConversationSend,
    releaseConversationSend: releaseHeadlessConversationSend,
    conversationSendEvent,
    acknowledgeConversationSend,
    retainConversationSendRecovery: retainHeadlessConversationSendRecovery,
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: (args, sink) => {
      callAsOwner(() => insertTask(args, "/tmp/legacy-runtime-test.log"));
      child = new EventEmitter();
      child.pid = 41;
      child.exitCode = null;
      child.signalCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      return new Promise((resolve) => runLegacyCliAgent({
        child, args, built: { bin: "agent", args: [], env: {}, promptViaStdin: false, protocol: "legacy" },
        pid: 41, logStream: null, running: new Map(), capturedSessions: new Map(),
        emit: (event) => {
          sink(event);
          if (event.type === "done") resolve();
        }
      }));
    },
    loadStop: () => (runId) => {
      callAsOwner(() => updateTaskStatus(runId, "killed"));
      close(130);
      return true;
    },
    resolvePermission: () => false,
    resolveAuthentication: () => false,
    resolveWorkspaceRoots: () => [],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "raw", protocol: "legacy", capabilities: {} })
  });

  const result = coordinator.start(chat.id, "stop this run", (event) => events.push(event));
  assert.equal(await coordinator.stop(result.runId), true);
  await flush();
  await flush();

  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(result.runId).status, "killed");
  const assistant = callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === result.runId);
  assert.equal(assistant.status, "killed");
  assert.deepEqual(events.map((event) => event.type), ["done"]);
  assert.equal(JSON.parse(assistant.content).filter((item) => item.kind === "done").length, 1);

  child.stdout.end();
  child.stderr.end();
  child.exitCode = 0;
  child.emit("close", 0, null);
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(result.runId).status, "killed");
  assert.equal(assistant.status, "killed");
  assert.deepEqual(events.map((event) => event.type), ["done"]);
});

test("legacy close treats normal and failed exits normally when the stop task write fails", async (t) => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(() => { setDbForTest(null); database.close(); });
  const { user } = createUser({ username: "legacy-exit-owner", password: "password123", isOwner: true });
  const chat = createConversation({
    id: "legacy-exit-chat", title: "Legacy exits", agentId: member.id,
    agentName: member.name, adapter: member.cli.adapter, ownerId: user.id
  });
  const callAsOwner = (callback) => runAsCaller(user.id, callback, true);
  let child;
  const events = new Map();
  const close = (code) => setImmediate(() => {
    child.stdout.end();
    child.stderr.end();
    child.exitCode = code;
    child.emit("close", code, null);
  });
  const coordinator = new RemoteTurnCoordinator({
    getOwner: () => ({ ...owner, id: user.id }),
    runAsOwner: (_id, callback) => callAsOwner(callback),
    requireOwnedConversation: (id) => callAsOwner(() => requireOwnedConversation(id)),
    getProject: () => ({ id: "project-1" }),
    getMembers: () => [member],
    listMessages: (id) => callAsOwner(() => listMessages(id)),
    appendTurnMessages: (userInput, assistantInput) => callAsOwner(() => database.transaction(() => [
      appendMessage(userInput), appendMessage(assistantInput)
    ])()),
    updateMessage: (patch) => callAsOwner(() => updateMessage(patch)),
    claimConversationSend: claimHeadlessConversationSend,
    acceptConversationSend: acceptHeadlessConversationSend,
    releaseConversationSend: releaseHeadlessConversationSend,
    conversationSendEvent,
    acknowledgeConversationSend,
    retainConversationSendRecovery: retainHeadlessConversationSendRecovery,
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: (args, sink) => {
      callAsOwner(() => insertTask(args, "/tmp/legacy-runtime-test.log"));
      child = new EventEmitter();
      child.pid = 42;
      child.exitCode = null;
      child.signalCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      return new Promise((resolve) => runLegacyCliAgent({
        child, args, built: { bin: "agent", args: [], env: {}, promptViaStdin: false, protocol: "legacy" },
        pid: 42, logStream: null, running: new Map(), capturedSessions: new Map(),
        emit: (event) => {
          const list = events.get(args.sessionId) ?? [];
          list.push(event);
          events.set(args.sessionId, list);
          sink(event);
          if (event.type === "done") resolve();
        }
      }));
    },
    loadStop: () => (runId) => {
      try {
        callAsOwner(() => updateTaskStatus(runId, "killed"));
        close(130);
        return true;
      } catch {
        close(143);
        return false;
      }
    },
    resolvePermission: () => false,
    resolveAuthentication: () => false,
    resolveWorkspaceRoots: () => [],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "raw", protocol: "legacy", capabilities: {} })
  });

  const normal = coordinator.start(chat.id, "normal exit");
  close(0);
  await flush();
  await flush();
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(normal.runId).status, "done");
  assert.equal(callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === normal.runId).status, "done");

  database.exec(`CREATE TRIGGER reject_killed_task BEFORE UPDATE ON cli_tasks
    WHEN NEW.status = 'killed' BEGIN SELECT RAISE(ABORT, 'stop status unavailable'); END`);
  const rejected = coordinator.start(chat.id, "stop write fails");
  assert.equal(await coordinator.stop(rejected.runId), false);
  await flush();
  await flush();
  database.exec("DROP TRIGGER reject_killed_task");
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(rejected.runId).status, "failed");
  assert.equal(callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === rejected.runId).status, "failed");
  assert.equal(events.get(rejected.runId).filter((event) => event.type === "done").length, 1);

  const crashed = coordinator.start(chat.id, "ordinary crash");
  close(1);
  await flush();
  await flush();
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(crashed.runId).status, "failed");
  assert.equal(callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === crashed.runId).status, "failed");
});

test("account changes keep a prior tool session from being resumed", () => {
  const state = setup({
    getToolSession: () => ({ adapter: member.cli.adapter, sessionId: "previous-account-session", accountId: "account-a" }),
    getActiveAccountId: () => "account-b"
  });
  state.coordinator.start(conversation.id, "hello");
  assert.equal(state.runs[0].args.toolSessionId, undefined);
  turnResult(state.runs[0], 0);
});

test("member BYOK model defaults are resolved locally beneath conversation overrides", () => {
  const state = setup({ getMemberDefaultModel: () => "local-model" });
  state.coordinator.start(conversation.id, "hello");
  assert.deepEqual(state.runs[0].args.configOptionOverrides, { model: "local-model" });
  turnResult(state.runs[0], 0);
});

test("permission and authentication responses must match pending options", async () => {
  const state = setup();
  const result = state.coordinator.start(conversation.id, "hello");
  state.runs[0].sink({ type: "permission", request: { requestId: "p1", sessionId: result.runId, options: [{ optionId: "allow-once" }] } });
  state.runs[0].sink({ type: "authentication", request: { requestId: "a1", sessionId: result.runId, agentName: "Agent", methods: [{ methodId: "browser" }] } });
  assert.equal(state.coordinator.respondPermission("wrong-run", "p1", "allow-once"), false);
  assert.equal(state.coordinator.respondAuthentication("wrong-run", "a1", "browser"), false);
  assert.equal(state.coordinator.respondAuthentication(result.runId, "p1", "browser"), false);
  assert.equal(state.coordinator.respondPermission(result.runId, "a1", "allow-once"), false);
  assert.equal(state.coordinator.respondPermission(result.runId, "p1", "allow-always"), false);
  assert.equal(state.coordinator.respondAuthentication(result.runId, "a1", "browser"), true);
  assert.equal(state.coordinator.respondAuthentication(result.runId, "a1", "browser"), false);
  assert.equal(state.coordinator.respondPermission(result.runId, "p1", "allow-once"), true);
  assert.equal(state.coordinator.respondPermission(result.runId, "p1", "allow-once"), false);
  assert.deepEqual(state.decisions, [
    { outcome: "selected", methodId: "browser" },
    { outcome: "selected", optionId: "allow-once" }
  ]);
  turnResult(state.runs[0], 0);
});

test("permission and authentication decisions reject responses once a turn is closing", () => {
  const state = setup();
  const result = state.coordinator.start(conversation.id, "finish before responding");
  state.runs[0].sink({ type: "permission", request: { requestId: "p-close", sessionId: result.runId, options: [{ optionId: "allow-once" }] } });
  state.runs[0].sink({ type: "authentication", request: { requestId: "a-close", sessionId: result.runId, agentName: "Agent", methods: [{ methodId: "fixture-method" }] } });

  state.runs[0].sink({ type: "done", exitCode: 0 });

  assert.equal(state.coordinator.respondPermission(result.runId, "p-close", "allow-once"), false);
  assert.equal(state.coordinator.respondAuthentication(result.runId, "a-close", "fixture-method"), false);
  assert.deepEqual(state.decisions, []);
});

test("permission and authentication cancellation reaches only its pending resolver", async () => {
  const state = setup();
  const result = state.coordinator.start(conversation.id, "cancel local decisions");
  state.runs[0].sink({ type: "permission", request: { requestId: "p-cancel", sessionId: result.runId, options: [{ optionId: "allow-once" }] } });
  state.runs[0].sink({ type: "authentication", request: { requestId: "a-cancel", sessionId: result.runId, agentName: "Agent", methods: [{ methodId: "fixture-method" }] } });

  assert.equal(state.coordinator.respondPermission(result.runId, "p-cancel"), true);
  assert.equal(state.coordinator.respondPermission(result.runId, "p-cancel"), false);
  assert.equal(state.coordinator.respondAuthentication(result.runId, "a-cancel"), true);
  assert.equal(state.coordinator.respondAuthentication(result.runId, "a-cancel"), false);
  assert.deepEqual(state.decisions, [
    { outcome: "cancelled" },
    { outcome: "cancelled" }
  ]);
  turnResult(state.runs[0], 0);
  await flush();
  assert.equal(state.coordinator.respondPermission(result.runId, "p-cancel", "allow-once"), false);
  assert.equal(state.coordinator.respondAuthentication(result.runId, "a-cancel", "fixture-method"), false);
});

test("production coordinator resolves owner, project and agent from local stores without enabling RPC writes", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "freebuddy-headless-turn-"));
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(async () => {
    setDbForTest(null);
    database.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
  const project = createProject({ name: "Local project", folders: [root], primaryPath: root });
  const localConversation = createConversation({
    id: "headless-local-conversation", title: "Existing conversation", titleSource: "user",
    agentId: "cli-codex-acp", agentName: "Codex", adapter: "codex-acp",
    projectId: project.id, cwd: root, ownerId: user.id
  });
  const { user: otherUser } = createUser({ username: "other-user", password: "password123" });
  const otherConversation = createConversation({
    id: "headless-other-conversation", title: "Other user's conversation",
    agentId: "cli-codex-acp", agentName: "Codex", adapter: "codex-acp",
    projectId: project.id, cwd: root, ownerId: otherUser.id
  });
  const runs = [];
  const coordinator = createRemoteTurnCoordinator({
    run: async (args, sink) => {
      runs.push(args);
      sink({ type: "items", items: [{ kind: "session", sessionId: "tool-session", title: "Automatic title" }] });
      sink({ type: "items", items: [{ kind: "text", role: "assistant", content: "persisted from host" }] });
      sink({ type: "done", exitCode: 0 });
    }
  });
  assert.throws(() => coordinator.start(otherConversation.id, "outside owner scope"), { message: "conversation_not_found" });
  assert.deepEqual(runAsCaller(otherUser.id, () => listMessages(otherConversation.id)), []);
  assert.deepEqual(runs, []);
  database.exec(`CREATE TRIGGER reject_headless_assistant BEFORE INSERT ON conversation_messages
    WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'reject assistant row'); END`);
  assert.throws(() => coordinator.start(localConversation.id, "atomic failure"), /reject assistant row/);
  assert.equal(runAsCaller(user.id, () => listMessages(localConversation.id)).length, 0);
  const retryAfterRollback = { conversationId: localConversation.id, sessionId: "retry-after-rollback" };
  assert.equal(runAsCaller(user.id, () => claimConversationSend(retryAfterRollback, 10)), true);
  runAsCaller(user.id, () => releaseConversationSend(retryAfterRollback, 10));
  database.exec("DROP TRIGGER reject_headless_assistant");

  const localClaim = { conversationId: localConversation.id, sessionId: "existing-local-run" };
  assert.equal(runAsCaller(user.id, () => claimConversationSend(localClaim, 10)), true);
  assert.throws(() => coordinator.start(localConversation.id, "must not overlap"), /conversation_busy/);
  assert.equal(runAsCaller(user.id, () => listMessages(localConversation.id)).length, 0);
  runAsCaller(user.id, () => releaseConversationSend(localClaim, 10));
  const result = coordinator.start(localConversation.id, "hello from local owner");
  await flush();

  assert.equal(runs.length, 1);
  assert.equal(runs[0].agentId, localConversation.agentId);
  assert.equal(runs[0].cwd, localConversation.cwd);
  assert.ok(runs[0].workspaceRoots.includes(root));
  const messages = runAsCaller(user.id, () => listMessages(localConversation.id));
  assert.deepEqual(messages.map((message) => message.role), ["user", "assistant"]);
  assert.equal(messages[0].authorUsername, user.username);
  assert.equal(messages[1].taskId, result.runId);
  assert.equal(messages[1].status, "done");
  assert.match(messages[1].content, /persisted from host/);
  assert.equal(requireOwnedConversation(localConversation.id)?.title, "Existing conversation");
  const nextLocalClaim = { conversationId: localConversation.id, sessionId: "next-local-run" };
  assert.equal(runAsCaller(user.id, () => claimConversationSend(nextLocalClaim, 10)), true);
  runAsCaller(user.id, () => releaseConversationSend(nextLocalClaim, 10));
});

test("coordinator exposes live activeRuns, pendingDecisions, and safe resolveRemoteDecision", async () => {
  const state = setup();
  const result = state.coordinator.start(conversation.id, "inspect remote state");
  assert.equal(state.coordinator.activeRuns().length, 1);
  assert.equal(state.coordinator.activeRuns()[0].runId, result.runId);
  assert.equal(state.coordinator.activeRuns()[0].conversationId, conversation.id);
  assert.equal(state.coordinator.getRunConversationId(result.runId), conversation.id);
  assert.equal(state.coordinator.wasStopped(result.runId), false);

  state.runs[0].sink({
    type: "permission",
    request: {
      requestId: "perm_req_1",
      sessionId: result.runId,
      toolCall: { title: "Edit /local/project/src/app.ts with token=secret123", kind: "edit" },
      options: [
        { optionId: "allow-always", kind: "allow_always" },
        { optionId: "allow-once", kind: "allow_once" },
        { optionId: "reject-once", kind: "reject_once" }
      ]
    }
  });
  state.runs[0].sink({
    type: "authentication",
    request: {
      requestId: "auth_req_1",
      sessionId: result.runId,
      agentName: "Codex",
      methods: [{ methodId: "oauth-login", name: "OAuth" }]
    }
  });

  const pending = state.coordinator.pendingDecisions();
  assert.equal(pending.length, 2);
  const permSummary = state.coordinator.getDecisionSummary(result.runId, "perm_req_1");
  assert.equal(permSummary?.kind, "permission");
  assert.doesNotMatch(permSummary?.summary ?? "", /secret123/);
  assert.match(permSummary?.summary ?? "", /src\/app\.ts/);

  assert.equal(state.coordinator.resolveRemoteDecision("authentication", "perm_req_1", true).code, "conflict");
  assert.equal(state.coordinator.resolveRemoteDecision("permission", "missing_dec", true).code, "not_found");

  assert.deepEqual(state.coordinator.resolveRemoteDecision("permission", "perm_req_1", true), {
    ok: true, decisionId: "perm_req_1", runId: result.runId, conversationId: conversation.id
  });
  assert.equal(state.coordinator.resolveRemoteDecision("permission", "perm_req_1", true).code, "not_found");
  assert.deepEqual(state.coordinator.resolveRemoteDecision("authentication", "auth_req_1", false), {
    ok: true, decisionId: "auth_req_1", runId: result.runId, conversationId: conversation.id
  });
  assert.deepEqual(state.decisions, [
    { outcome: "selected", optionId: "allow-once" },
    { outcome: "cancelled" }
  ]);
  assert.equal(state.coordinator.pendingDecisions().length, 0);

  assert.equal(await state.coordinator.stop(result.runId), true);
  assert.equal(state.coordinator.wasStopped(result.runId), true);
  assert.equal(state.coordinator.activeRuns().length, 0);

  turnResult(state.runs[0], 130);
  await flush();
  assert.equal(state.coordinator.getRunConversationId(result.runId), conversation.id);
});

test("coordinator supports attachment-only sends, injects prompt paths + promptAttachments, and rolls back cleanly on missing attachment", async () => {
  const consumed = [{
    id: "att_img_01",
    kind: "image",
    name: "screenshot.png",
    path: "/managed/att_img_01.png",
    mimeType: "image/png",
    size: 2048,
    extension: "png",
    managed: true
  }];
  const state = setup({
    consumeAttachments: (ids) => {
      if (ids.includes("att_missing")) throw new Error("attachment_not_found");
      return consumed;
    }
  });

  // Missing attachment must abort before inserting messages or locking the conversation
  assert.throws(() => state.coordinator.start(conversation.id, "", undefined, ["att_missing"]), /attachment_not_found/);
  assert.equal(state.messages.length, 0);

  // Empty content with valid attachmentId succeeds
  const res = state.coordinator.start(conversation.id, "", undefined, ["att_img_01"]);
  assert.ok(res.runId);
  assert.equal(state.messages[0].role, "user");
  assert.equal(state.messages[0].content, "");
  assert.deepEqual(state.messages[0].attachments, consumed);
  assert.deepEqual(state.runs[0].args.promptAttachments, [{
    path: "/managed/att_img_01.png",
    kind: "image",
    mimeType: "image/png",
    name: "screenshot.png"
  }]);
  assert.match(state.runs[0].args.prompt, /screenshot\.png \(image\/png, 2 KB\): \/managed\/att_img_01\.png/);

  turnResult(state.runs[0], 0);
  await flush();
});
