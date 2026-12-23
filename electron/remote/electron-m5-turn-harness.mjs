import assert from "node:assert/strict";
import readline from "node:readline";
import fs from "node:fs/promises";
import { app, BrowserWindow } from "electron";

const config = {
  userData: process.env.FB_REMOTE_TEST_USER_DATA,
  workspace: process.env.FB_REMOTE_TEST_WORKSPACE,
  endpoint: process.env.FB_REMOTE_DEV_ENDPOINT,
  hostToken: process.env.FB_REMOTE_DEV_HOST_TOKEN,
  hostId: process.env.FB_REMOTE_DEV_HOST_ID,
  fixtureBinary: process.env.FB_REMOTE_FIXTURE_BINARY,
  acpFixtureBinary: process.env.FB_REMOTE_ACP_FIXTURE_BINARY,
  fixtureRelease: process.env.FB_REMOTE_FIXTURE_RELEASE
};
if (Object.values(config).some(value => !value)) throw new Error("missing isolated M5 test configuration");
app.setPath("userData", config.userData);

const write = (type, extra = {}) => process.stdout.write(`${JSON.stringify({ type, ...extra })}\n`);
const CONVERSATION_ID = "conv_m5_fixture";
let ownerId;
let service;
let coordinator;
let window;
let activeRunId;
let activeRunDone;
let pendingDecision;
let lastDecision;
let decisionConversationCreated = false;
let stopping = false;

write("stage", { stage: "module_loaded" });
app.whenReady().then(async () => {
  write("stage", { stage: "ready" });
  try {
    const [
      { getDb }, { createUser }, { createProject }, { createConversation, listMessages },
      { runAsCaller }, { createRemoteTurnCoordinator }, { ReadOnlyRemoteService }, { startPreviewServer },
      { isDevConversationSendEnabled }, { createTurnWriteDispatcher }, { upsertOverride }
    ] = await Promise.all([
      import("../../dist-electron/cli/db.js"), import("../../dist-electron/cli/users.js"),
      import("../../dist-electron/cli/projects.js"), import("../../dist-electron/cli/conversations.js"),
      import("../../dist-electron/cli/callerContext.js"), import("../../dist-electron/remote/turnCoordinator.js"),
      import("../../dist-electron/remote/readOnlyService.js"), import("../../dist-electron/previewServer.js"),
      import("../../dist-electron/remote/localDevelopment.js"), import("../../dist-electron/remote/turnWriteDispatcher.js"),
      import("../../dist-electron/cli/store.js")
    ]);

    const database = getDb();
    const { user } = createUser({ username: "m5_fixture_owner", password: "m5-fixture-only-password", isOwner: true });
    ownerId = user.id;
    const project = createProject({ name: "M5 isolated fixture", folders: [config.workspace], primaryPath: config.workspace });
    createConversation({
      id: CONVERSATION_ID, title: "M5 fixture conversation", agentId: "agent_m5_fixture",
      agentName: "Local deterministic fixture", adapter: "codex", cwd: config.workspace,
      projectId: project.id, ownerId
    });

    const fixtureMember = {
      id: "agent_m5_fixture", name: "Local deterministic fixture", enabled: true,
      cli: { adapter: "codex", binary: config.fixtureBinary, extraArgs: [], approvalMode: "ask", showStderr: true }
    };
    const fixtureAcpMember = {
      id: "cli-agent_d5_acp_fixture", name: "Offline ACP decision fixture", enabled: true,
      cli: { adapter: "zcode-acp", binary: config.acpFixtureBinary, extraArgs: [], env: {}, approvalMode: "ask", showStderr: true }
    };
    upsertOverride({ id: "agent_d5_acp_fixture", baseAdapter: "zcode-acp", label: fixtureAcpMember.name, binary: config.acpFixtureBinary, enabled: true });
    coordinator = createRemoteTurnCoordinator({
      getMembers: () => [fixtureMember, fixtureAcpMember],
      getToolSession: () => undefined,
      getActiveAccountId: () => undefined,
      getMemberDefaultModel: () => undefined,
      resolveWorkspaceRoots: () => [config.workspace],
      getContextReferences: () => [],
      getContextPrompt: () => ""
    });
    startPreviewServer(() => null);
    // Keep the factory's production run dependency: it calls cliRunHeadless,
    // which uses FreeBuddy's CLI runtime and spawns the local fixture binary.

    const remoteOnline = { value: false };
    const allowDevConversationSend = isDevConversationSendEnabled({
      isPackaged: app.isPackaged,
      readOnlyFlag: process.env.FB_REMOTE_READONLY_DEV,
      sendFlag: process.env.FB_REMOTE_SEND_DEV,
      endpoint: config.endpoint
    });
    service = new ReadOnlyRemoteService({
      hostId: config.hostId,
      allowEmptyDatabaseReadOnly: false,
      isPackaged: app.isPackaged,
      allowDevConversationSend,
      runtimeState: {
        activeRuns: () => coordinator.activeRuns(),
        pendingDecisions: () => coordinator.pendingDecisions()
      },
      status: () => ({
        // Advertise the Butler RPCs implemented by this fixture through Relay's version gate.
        hostId: config.hostId, online: remoteOnline.value, appVersion: "0.11.15+m5-test",
        protocolVersion: 1, remoteEnabled: true,
        activeRunCount: Math.max(activeRunId ? 1 : 0, coordinator.activeRuns().length),
        pendingDecisionCount: coordinator.pendingDecisions().length,
        activeTerminalCount: 0
      })
    });
    const relayOptions = {
      endpoint: config.endpoint,
      development: { enabled: true, hostToken: config.hostToken, hostId: config.hostId },
      onStatus: status => {
        remoteOnline.value = status.state === "online";
        write("relay_state", { state: status.state });
      }
    };
    if (allowDevConversationSend) {
      service.enableDevelopmentWrites(relayOptions, createTurnWriteDispatcher({
        database,
        hostId: config.hostId,
        authenticatedAdminId: "remote-dev-single-admin-v1",
        coordinator
      }));
    } else {
      service.enable(relayOptions);
    }
    // The Relay client has captured this one-use local test token. Do not let
    // the production CLI runtime inherit it into the fixture subprocess.
    delete process.env.FB_REMOTE_DEV_HOST_TOKEN;
    delete process.env.FB_REMOTE_DEV_ENDPOINT;
    delete process.env.FB_REMOTE_DEV_HOST_ID;
    delete process.env.FB_REMOTE_TEST_USER_DATA;
    delete process.env.FB_REMOTE_TEST_WORKSPACE;
    delete process.env.FB_REMOTE_FIXTURE_BINARY;
    delete process.env.FB_REMOTE_ACP_FIXTURE_BINARY;

    write("host_ready", { windowCount: BrowserWindow.getAllWindows().length });
    const commands = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    commands.on("line", line => { void handleCommand(line, { database, createConversation, listMessages, runAsCaller }); });
  } catch (error) {
    const reason = error instanceof Error ? error.message.replaceAll(config.hostToken, "[REDACTED]").slice(0, 200) : "unknown";
    write("error", { message: "M5 host harness setup failed", reason });
    await stop(1);
  }
}).catch(async () => {
  write("error", { message: "Electron did not become ready" });
  await stop(1);
});

async function handleCommand(line, stores) {
  if (Buffer.byteLength(line) > 256) { write("error", { message: "invalid fixed harness action" }); return; }
  let command;
  try { command = JSON.parse(line); } catch { write("error", { message: "invalid fixed harness action" }); return; }
  if (!command || typeof command !== "object" || Array.isArray(command) ||
      Object.keys(command).length !== 1 || typeof command.type !== "string") {
    write("error", { message: "invalid fixed harness action" }); return;
  }
  try {
    if (command.type === "start_no_window") {
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      await startTurn("M5_ZERO_WINDOW_REQUEST", stores, 0);
      return;
    }
    if (command.type === "create_hidden_window") {
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      window = new BrowserWindow({ show: true, width: 320, height: 240, webPreferences: { contextIsolation: true, sandbox: true } });
      await window.loadURL("data:text/html,<title>FreeBuddy M5 local harness</title>");
      window.hide();
      assert.equal(window.isDestroyed(), false);
      assert.equal(window.isVisible(), false);
      assert.equal(BrowserWindow.getAllWindows().length, 1);
      write("window_hidden", { visible: window.isVisible(), windowCount: BrowserWindow.getAllWindows().length });
      return;
    }
    if (command.type === "start_hidden_barrier") {
      assert.equal(window?.isDestroyed(), false);
      assert.equal(window?.isVisible(), false);
      assert.equal(BrowserWindow.getAllWindows().length, 1);
      await startTurn("M5_HIDDEN_BARRIER_REQUEST", stores, 1);
      return;
    }
    if (command.type === "release_fixture") {
      await fs.writeFile(config.fixtureRelease, "release\n", { flag: "wx" }).catch(error => {
        if (error?.code !== "EEXIST") throw error;
      });
      write("fixture_released");
      return;
    }
    if (command.type === "ensure_acp_conversation") {
      if (!decisionConversationCreated) {
        stores.createConversation({
          id: "conv_d5_acp_fixture", title: "新会话", titleSource: "default", agentId: "cli-agent_d5_acp_fixture",
          agentName: "Offline ACP decision fixture", adapter: "zcode-acp", cwd: config.workspace,
          ownerId
        });
        decisionConversationCreated = true;
      }
      write("acp_conversation_ready");
      return;
    }
    if (command.type === "wait_idle") {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const activeCount = coordinator.activeRuns().length;
        const runningTask = stores.database
          .prepare("SELECT id FROM cli_tasks WHERE status IN ('starting', 'running') LIMIT 1")
          .get();
        if (activeCount === 0 && !runningTask) {
          write("coordinator_idle", {
            windowCount: BrowserWindow.getAllWindows().length,
            visible: window?.isVisible() === true
          });
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      write("error", { message: "timed out waiting for coordinator_idle" });
      return;
    }
    if (command.type === "start_acp_selected") {
      await startDecisionTurn("D5_ACP_SELECT", stores);
      return;
    }
    if (command.type === "start_acp_auth_cancel") {
      await startDecisionTurn("D5_ACP_CANCEL_AUTH", stores);
      return;
    }
    if (command.type === "choose_authentication") {
      respondToDecision("authentication", "fixture-method-beta");
      return;
    }
    if (command.type === "cancel_authentication") {
      respondToDecision("authentication");
      return;
    }
    if (command.type === "choose_permission") {
      respondToDecision("permission", "allow-once");
      return;
    }
    if (command.type === "stop") { await stop(0); return; }
    write("error", { message: "unknown fixed harness action" });
  } catch {
    write("error", { message: "fixed M5 harness action failed" });
  }
}

async function startTurn(content, stores, expectedWindowCount) {
  if (activeRunId) throw new Error("fixture turn already active");
  let resolveDone;
  activeRunDone = new Promise(resolve => { resolveDone = resolve; });
  let runId;
  const result = coordinator.start(CONVERSATION_ID, content, event => {
    if (event.type === "stdout" && event.content.includes("M5_FIXTURE_BARRIER_REACHED")) {
      const count = BrowserWindow.getAllWindows().length;
      assert.equal(count, expectedWindowCount);
      assert.equal(window ? window.isVisible() : false, false);
      write("fixture_barrier", { runId, windowCount: count, visible: window?.isVisible() === true });
    }
    if (event.type !== "done") return;
    const messages = stores.runAsCaller(ownerId, () => stores.listMessages(CONVERSATION_ID));
    const assistant = messages.find(message => message.taskId === runId);
    const task = stores.database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(runId);
    write("fixture_turn_completed", { runId, status: assistant?.status ?? "missing", taskStatus: task?.status ?? "missing" });
    activeRunId = undefined;
    resolveDone();
  });
  runId = result.runId;
  activeRunId = result.runId;
  write("fixture_turn_started", { runId, windowCount: BrowserWindow.getAllWindows().length });
}

async function startDecisionTurn(content, stores) {
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  assert.equal(activeRunId, undefined);
  assert.equal(window ? window.isVisible() : false, false);
  const conversationId = "conv_d5_acp_fixture";
  if (!decisionConversationCreated) {
    stores.createConversation({
      id: conversationId, title: "D5 local ACP decisions", agentId: "cli-agent_d5_acp_fixture",
      agentName: "Offline ACP decision fixture", adapter: "zcode-acp", cwd: config.workspace,
      ownerId
    });
    decisionConversationCreated = true;
  }
  pendingDecision = undefined;
  lastDecision = undefined;
  let resolveDone;
  activeRunDone = new Promise(resolve => { resolveDone = resolve; });
  let runId;
  let userMessageId;
  const result = coordinator.start(conversationId, content, event => {
    if (event.type === "authentication" || event.type === "permission") {
      pendingDecision = { kind: event.type, requestId: event.request.requestId };
      lastDecision = pendingDecision;
      write("decision_pending", {
        kind: event.type, requestId: event.request.requestId, runId,
        windowCount: BrowserWindow.getAllWindows().length
      });
      return;
    }
    if (event.type !== "done") return;
    void (async () => {
      const staleRequestId = lastDecision?.requestId ?? "missing-request";
      write("decision_terminal_guard", {
        runId,
        permissionRejected: !coordinator.respondPermission(runId, staleRequestId, "allow-once"),
        authenticationRejected: !coordinator.respondAuthentication(runId, staleRequestId, "fixture-method-beta")
      });
      const task = await waitForRuntimeTaskTerminal(stores.database, runId);
      const messages = stores.runAsCaller(ownerId, () => stores.listMessages(conversationId));
      const assistant = messages.find(message => message.taskId === runId);
      write("decision_turn_completed", {
        runId, status: assistant?.status ?? "missing", taskStatus: task?.status ?? "missing",
        userMessageId, assistantMessageId: assistant?.id,
        persistedSelection: assistant?.content?.includes("D5_ACP_PERMISSION_SELECTED fixture-method-beta allow-once") === true
      });
      activeRunId = undefined;
      resolveDone();
    })();
  });
  runId = result.runId;
  userMessageId = result.messageId;
  activeRunId = result.runId;
  write("decision_turn_started", { runId, windowCount: BrowserWindow.getAllWindows().length });
}

async function waitForRuntimeTaskTerminal(database, runId) {
  const deadline = Date.now() + 10_000;
  let task;
  do {
    task = database.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(runId);
    if (task && !["starting", "running"].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  return task;
}

function respondToDecision(kind, selectedId) {
  const pending = pendingDecision;
  assert.equal(pending?.kind, kind);
  assert.ok(activeRunId);
  const selected = selectedId !== undefined;
  const wrongRunRejected = selected
    ? !resolveDecision(kind, `${activeRunId}-wrong`, pending.requestId, selectedId)
    : !resolveDecision(kind, `${activeRunId}-wrong`, pending.requestId);
  const wrongType = kind === "authentication" ? "permission" : "authentication";
  const wrongTypeRejected = !resolveDecision(wrongType, activeRunId, pending.requestId, selectedId);
  const invalidChoiceRejected = selected && !resolveDecision(kind, activeRunId, pending.requestId, "not-offered");
  const accepted = resolveDecision(kind, activeRunId, pending.requestId, selectedId);
  const duplicateRejected = !resolveDecision(kind, activeRunId, pending.requestId, selectedId);
  write("decision_response_checked", {
    kind, accepted, duplicateRejected, wrongRunRejected,
    wrongTypeRejected, invalidChoiceRejected
  });
  if (accepted) pendingDecision = undefined;
}

function resolveDecision(kind, runId, requestId, selectedId) {
  if (kind === "authentication") return coordinator.respondAuthentication(runId, requestId, selectedId);
  if (kind === "permission") return coordinator.respondPermission(runId, requestId, selectedId);
  return false;
}

async function stop(code) {
  if (stopping) return;
  stopping = true;
  if (activeRunId) {
    try { await coordinator?.stop(activeRunId); } catch { /* teardown still closes the host */ }
    const completion = activeRunDone;
    if (completion) await Promise.race([completion, new Promise(resolve => setTimeout(resolve, 5_000))]);
  }
  try { service?.disable(); } catch { /* teardown */ }
  if (window && !window.isDestroyed()) window.destroy();
  app.exit(code);
}
