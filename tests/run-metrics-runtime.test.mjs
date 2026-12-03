import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import Database from "better-sqlite3";
import { RunMetricsCollector } from "../dist-electron/cli/runMetricsCollector.js";
import { channelName, waitForCliRunCompletion } from "../dist-electron/cli/runtimeShared.js";
import { clearSessionOwner, getSessionOwner, recordSessionOwner } from "../dist-electron/cli/sessionOwners.js";
import { RemoteTurnCoordinator } from "../dist-electron/remote/turnCoordinator.js";
import { migrate, setDbForTest } from "../dist-electron/cli/db.js";
import { createUser } from "../dist-electron/cli/users.js";
import { createConversation, appendMessage, listMessages, requireOwnedConversation, updateMessage } from "../dist-electron/cli/conversations.js";
import { runAsCaller } from "../dist-electron/cli/callerContext.js";
import {
  acknowledgeConversationSend, acceptHeadlessConversationSend, claimConversationSend,
  claimHeadlessConversationSend, conversationSendEvent, getMessageQueue,
  releaseConversationSend, releaseHeadlessConversationSend, retainHeadlessConversationSendRecovery
} from "../dist-electron/cli/messageQueue.js";
import { failTaskAfterStartupError, insertTask, retryStartupTaskFailure } from "../dist-electron/cli/runtimeShared.js";

const source = fs.readFileSync(new URL("../electron/cli/runtime.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
}).outputText;
const require = createRequire(import.meta.url);

function loadRuntime(mode, serviceOverrides = {}) {
  const delivered = [];
  const webUiBroadcasts = [];
  const noop = () => {};
  const taskStatuses = new Map();
  const taskRecoveries = [];
  let recoveryStorageDown = mode === "task-write-throw" || mode === "child-close-task-write";
  let spawnedChild;
  const services = {
    RunMetricsCollector,
    getLogDir: () => { if (mode === "throw") throw new Error("setup failed"); return "/tmp"; },
    getAdapterDefinition: () => ({ capabilities: {} }),
    getActiveAccountContext: () => ({ revision: 0 }),
    getCallerUserId: () => "owner",
    getConversationMcpServerIds: () => [],
    mcpConfigFingerprint: () => "",
    isRemoteIsolatedCaller: () => false,
    shouldSandboxCurrentCaller: () => false,
    getDataDir: () => "/tmp",
    applyManagedNodeEnvironment: (env) => env,
    backgroundExecutionEnv: (env) => env,
    sanitizeCliAgentEnv: (env) => ({ ...env }),
    insertTask: args => taskStatuses.set(args.sessionId, "running"),
    updateTaskStatus: (id, status) => taskStatuses.set(id, status),
    failTaskAfterStartupError: (id, _message, processActive) => {
      if (mode === "task-write-throw" || mode === "child-close-task-write" || mode === "child-spawn-error") throw new Error("task storage unavailable");
      if (processActive || taskStatuses.get(id) !== "running") return false;
      taskStatuses.set(id, "failed");
      return true;
    },
    retryStartupTaskFailure: (id) => {
      if (!taskStatuses.has(id) || taskStatuses.get(id) !== "running") return true;
      if (recoveryStorageDown) return false;
      taskStatuses.set(id, "failed");
      return true;
    },
    retainHeadlessConversationSendRecovery: (claim, recover) => taskRecoveries.push({ claim, recover }),
    resolveCliByokEnv: () => undefined,
    runAcpAgent: async () => { throw new Error("ACP startup failed"); },
    buildCommand: () => {
      if (mode === "child-close-task-write") return { protocol: "acp", bin: "fake-agent", args: [], env: {}, promptViaStdin: true };
      if (mode === "child-spawn-error") return { protocol: "raw", bin: "missing-agent", args: [], env: {}, promptViaStdin: false };
      throw new Error("invalid agent command");
    },
    channelName,
    waitForCliRunCompletion,
    clearSessionOwner,
    getSessionOwner,
    waitForCodexToolchainAutoUpdate: async () => {
      if (mode === "startup-throw" || mode === "task-write-throw") throw new Error("toolchain preparation failed");
    },
    logMain: () => ({ info: noop, error: noop }),
    safeSendToWebContents: (_contents, channel, event) => {
      delivered.push(event);
      if (!channel.startsWith("cli://")) return;
      const owner = getSessionOwner(channel.slice("cli://".length));
      for (const clientUserId of ["member", "outsider"]) {
        if (owner === clientUserId) webUiBroadcasts.push({ channel, event, owner, clientUserId });
      }
    },
    ...serviceOverrides
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, process, console, Buffer, setTimeout, clearTimeout,
    require: name => {
      if (name === "node:fs") return { createWriteStream: () => ({ end: noop }) };
      if (name.startsWith("node:")) return require(name);
      if (name === "cross-spawn" && (mode === "child-close-task-write" || mode === "child-spawn-error")) {
        const { EventEmitter } = require("node:events");
        const { PassThrough } = require("node:stream");
        return () => {
          spawnedChild = new EventEmitter();
          spawnedChild.pid = mode === "child-spawn-error" ? undefined : 42;
          spawnedChild.exitCode = null;
          spawnedChild.signalCode = null;
          spawnedChild.stdin = new PassThrough();
          spawnedChild.stdout = new PassThrough();
          spawnedChild.stderr = new PassThrough();
          if (mode === "child-spawn-error") {
            setImmediate(() => spawnedChild.emit("error", new Error("executable not found")));
          } else {
            setImmediate(() => spawnedChild.emit("spawn"));
            setTimeout(() => {
              spawnedChild.exitCode = 1;
              spawnedChild.emit("close", 1, null);
            }, 20);
          }
          return spawnedChild;
        };
      }
      return new Proxy(services, { get: (object, key) => key === "__esModule" ? true : object[key] ?? noop });
    }
  });
  return { runtime: exports, delivered, webUiBroadcasts, taskStatuses, taskRecoveries, getSpawnedChild: () => spawnedChild,
    setRecoveryStorageDown: (down) => { recoveryStorageDown = down; } };
}

test("startup exceptions flush a final summary before callers receive the rejected run", async () => {
  const { runtime, delivered } = loadRuntime("throw");
  await assert.rejects(runtime.cliRun({}, { sessionId: "run", adapter: "raw", agentId: "agent" }), /setup failed/);
  const summaries = delivered.flatMap(event => event.items ?? []).filter(item => item.runMetrics);
  assert.equal(summaries.at(-1).runMetrics.status, "failed");
  assert.equal(summaries.at(-1).runMetrics.runId, "run");
  assert.equal(summaries.at(-1).runMetrics.promptSubmitted, false);
});

test("command failures deliver terminal metrics before done so the normal message finalizer retains them", async () => {
  const { runtime, delivered } = loadRuntime("command");
  await runtime.cliRun({}, { sessionId: "run", adapter: "raw", agentId: "agent" });
  const doneIndex = delivered.findIndex(event => event.type === "done");
  const finalIndex = delivered.findIndex(event => event.items?.some(item => item.runMetrics?.status === "failed"));
  assert.ok(finalIndex >= 0 && finalIndex < doneIndex);
  assert.equal(delivered[doneIndex].exitCode, -1);
  assert.equal(delivered.filter(event => event.type === "done").length, 1);
});

test("headless cliRun accepts an explicit host-neutral event sink", async () => {
  const { runtime, delivered } = loadRuntime("command");
  const sinkEvents = [];
  await runtime.cliRun(undefined, { sessionId: "headless", adapter: "raw", agentId: "agent" }, event => sinkEvents.push(event));
  assert.ok(sinkEvents.some(event => event.type === "done"));
  assert.deepEqual(sinkEvents, delivered);
});

test("startup failure after task creation closes only the orphaned running task", async () => {
  const { runtime, taskStatuses } = loadRuntime("startup-throw");
  await assert.rejects(runtime.cliRunHeadless({ sessionId: "orphaned", adapter: "raw", agentId: "agent" }, () => {}), /toolchain preparation failed/);
  assert.equal(taskStatuses.get("orphaned"), "failed");
});

test("a failed startup task write registers on-demand recovery on its matching headless claim", async () => {
  const { runtime, taskStatuses, taskRecoveries, setRecoveryStorageDown } = loadRuntime("task-write-throw");
  const args = { sessionId: "recover-task", conversationId: "chat", adapter: "raw", agentId: "agent" };
  await assert.rejects(runtime.cliRunHeadless(args, () => {}), /toolchain preparation failed/);

  assert.equal(taskStatuses.get(args.sessionId), "running");
  assert.equal(taskRecoveries.length, 1);
  assert.equal(taskRecoveries[0].claim.conversationId, "chat");
  assert.equal(taskRecoveries[0].claim.sessionId, args.sessionId);
  assert.equal(taskRecoveries[0].recover(), false);

  taskStatuses.set(args.sessionId, "killed");
  assert.equal(taskRecoveries[0].recover(), true);
  assert.equal(taskStatuses.get(args.sessionId), "killed");

  taskStatuses.set(args.sessionId, "running");
  setRecoveryStorageDown(false);
  assert.equal(taskRecoveries[0].recover(), true);
  assert.equal(taskStatuses.get(args.sessionId), "failed");
});

test("startup task repair waits for the spawned child close before registering recovery", async () => {
  const { runtime, taskStatuses, taskRecoveries, getSpawnedChild } = loadRuntime("child-close-task-write");
  const args = { sessionId: "closed-child-task", conversationId: "chat", adapter: "raw", agentId: "agent" };
  await assert.rejects(runtime.cliRunHeadless(args, () => {}), /ACP startup failed/);

  assert.equal(getSpawnedChild().exitCode, 1);
  assert.equal(getSpawnedChild().listenerCount("close"), 0);
  assert.equal(taskStatuses.get(args.sessionId), "running");
  assert.equal(taskRecoveries.length, 1);
  assert.equal(taskRecoveries[0].claim.sessionId, args.sessionId);
  assert.equal(taskRecoveries[0].recover(), false);
});

test("an actual child spawn error settles headless run and defers a failed task write to async recovery", async () => {
  const { runtime, delivered, taskStatuses, taskRecoveries, setRecoveryStorageDown } = loadRuntime("child-spawn-error");
  const args = { sessionId: "spawn-error-recovery", conversationId: "chat", adapter: "raw", agentId: "agent" };
  const completion = runtime.cliRunHeadless(args, () => {});
  await assert.doesNotReject(completion);

  assert.equal(taskStatuses.get(args.sessionId), "running");
  assert.equal(taskRecoveries.length, 1);
  assert.equal(delivered.filter(event => event.type === "error").length, 1);
  assert.equal(delivered.filter(event => event.type === "done").length, 1);
  assert.equal(delivered.find(event => event.type === "error").message, "spawn failed: executable not found");

  setRecoveryStorageDown(false);
  assert.equal(taskRecoveries[0].recover(), true);
  assert.equal(taskStatuses.get(args.sessionId), "failed");
  assert.equal(taskRecoveries[0].recover(), true);
  assert.equal(taskStatuses.get(args.sessionId), "failed");
});

test("spawn failure broadcasts terminal events and metrics to the owning WebUI before clearing its session owner", async (t) => {
  const { runtime, webUiBroadcasts } = loadRuntime("child-spawn-error");
  const args = { sessionId: "webui-spawn-error", adapter: "raw", agentId: "agent" };
  recordSessionOwner(args.sessionId, "member");
  t.after(() => clearSessionOwner(args.sessionId));

  const webContents = { isDestroyed: () => false, mainFrame: { isDestroyed: () => false, send: () => {} } };
  await runtime.cliRun(webContents, args, (event) => {
    // The headless coordinator's done handler can synchronously release its claim.
    if (event.type === "done") clearSessionOwner(args.sessionId);
  });

  const terminal = webUiBroadcasts.filter(({ event }) => event.type === "error" || event.type === "done");
  assert.deepEqual(terminal.map(({ event }) => event.type), ["error", "done"]);
  assert.ok(terminal.every(({ owner, clientUserId }) => owner === "member" && clientUserId === "member"));
  assert.ok(webUiBroadcasts.some(({ event }) => event.type === "items" && event.items.some((item) =>
    item.kind === "usage" && item.runMetrics?.status === "failed"
  )));
  assert.equal(getSessionOwner(args.sessionId), null);
});

test("spawn error task write failure keeps the shared conversation claim until SQLite recovery", {
  skip: process.versions.electron ? false : "requires the Electron SQLite binding"
}, async (t) => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(() => { setDbForTest(null); database.close(); });
  const { user } = createUser({ username: "spawn-recovery-owner", password: "password123", isOwner: true });
  const chat = createConversation({
    id: "spawn-recovery-chat", title: "Spawn recovery", agentId: "agent",
    agentName: "Test Agent", adapter: "codex-acp", ownerId: user.id
  });
  const callAsOwner = (callback) => runAsCaller(user.id, callback, true);
  const member = {
    id: "agent", name: "Test Agent", enabled: true,
    cli: { adapter: "codex-acp", binary: "/not-used", env: {} }
  };
  const runtimeHarness = loadRuntime("child-spawn-error", {
    insertTask: (args) => callAsOwner(() => insertTask(args, "/tmp/spawn-recovery.log")),
    failTaskAfterStartupError: (id, message, processActive) => callAsOwner(() =>
      failTaskAfterStartupError(id, message, processActive)),
    retryStartupTaskFailure,
    retainHeadlessConversationSendRecovery
  });
  const events = [];
  const coordinator = new RemoteTurnCoordinator({
    getOwner: () => ({ id: user.id, username: user.username, isOwner: true, disabled: false }),
    runAsOwner: (_id, callback) => callAsOwner(callback),
    requireOwnedConversation: (id) => callAsOwner(() => requireOwnedConversation(id)),
    getProject: () => undefined,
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
    run: (args, sink) => runtimeHarness.runtime.cliRunHeadless(args, sink),
    stop: () => false,
    resolvePermission: () => false,
    resolveAuthentication: () => false,
    resolveWorkspaceRoots: () => [],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "raw", protocol: "acp", capabilities: {} })
  });

  const result = coordinator.start(chat.id, "trigger a child spawn error", (event) => events.push(event));
  database.exec(`CREATE TABLE task_status_audit(task_id TEXT, status TEXT);
    CREATE TRIGGER reject_first_task_failure BEFORE UPDATE OF status ON cli_tasks
      WHEN OLD.id = '${result.runId}' AND NEW.status = 'failed'
      BEGIN SELECT RAISE(ABORT, 'task storage unavailable'); END;
    CREATE TRIGGER audit_task_status AFTER UPDATE OF status ON cli_tasks
      WHEN NEW.id = '${result.runId}'
      BEGIN INSERT INTO task_status_audit(task_id, status) VALUES (NEW.id, NEW.status); END`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(result.runId).status, "running");
  const assistant = callAsOwner(() => listMessages(chat.id)).find((message) => message.taskId === result.runId);
  assert.equal(assistant.status, "failed");
  assert.deepEqual(events.filter((event) => event.type === "error" || event.type === "done").map((event) => event.type), ["error", "done"]);
  assert.equal(callAsOwner(() => claimConversationSend({ conversationId: chat.id, sessionId: "blocked-desktop" }, 7)), false);
  assert.equal(callAsOwner(() => getMessageQueue(chat.id)).busy, true);

  database.exec("DROP TRIGGER reject_first_task_failure");
  assert.equal(callAsOwner(() => getMessageQueue(chat.id)).busy, false);
  assert.equal(database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(result.runId).status, "failed");
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM task_status_audit WHERE task_id = ? AND status = 'failed'").get(result.runId).count, 1);
  assert.equal(callAsOwner(() => getMessageQueue(chat.id)).busy, false);

  const next = { conversationId: chat.id, sessionId: "after-spawn-recovery" };
  assert.equal(callAsOwner(() => claimConversationSend(next, 7)), true);
  callAsOwner(() => releaseConversationSend(next, 7));
});
