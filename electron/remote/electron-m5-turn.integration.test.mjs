import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import WebSocket from "ws";
import Ajv2020 from "ajv/dist/2020.js";
import { childExited, createBoundedRedactedOutput, nextFrame, stopChild, waitFor, waitForHttpOk } from "./electron-harness-lifecycle.mjs";

const require = createRequire(import.meta.url);
const electronBinary = require("electron");
const FIXTURE_OUTPUTS = [
  "M5_ZERO_WINDOW_REQUEST", "M5_ZERO_WINDOW_RESULT",
  "M5_HIDDEN_BARRIER_REQUEST", "M5_FIXTURE_BARRIER_REACHED", "M5_HIDDEN_FIXTURE_RESULT",
  "D5_ACP_SELECT", "D5_ACP_CANCEL_AUTH", "D5_ACP_PERMISSION_SELECTED",
  "fixture-method-beta", "allow-once", "D6_SEND_FIXTURE_REQUEST", "D6_SEND_FIXTURE_REPLY"
];

function loadV1Json(relativePath) {
  return JSON.parse(readFileSync(path.join(process.cwd(), "protocol/remote/v1", relativePath), "utf8"));
}
const schemaManifest = loadV1Json("schema-manifest.json");
const validator = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
for (const relativePath of schemaManifest.schemas) validator.addSchema(loadV1Json(relativePath));
const validateEnvelope = validator.compile({ $ref: schemaManifest.envelopeId });
const validateRemoteId = validator.compile({ $ref: "https://freebuddy.dev/protocol/remote/v1/common.schema.json#/$defs/RemoteId" });
const methodRegistry = loadV1Json("methods/registry.json");
const M5_WRITE_METHODS = new Set(["conversation.send", "run.stop", "permission.respond", "authentication.respond"]);
const resultValidators = new Map(methodRegistry.methods.filter(entry => entry.kind === "read" || M5_WRITE_METHODS.has(entry.method)).map(entry => {
  const schema = loadV1Json(entry.schema);
  return [entry.method, validator.compile({ $ref: `${schema.$id}#/$defs/${entry.method}.result` })];
}));

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function testEnvironment(extra = {}) {
  const environment = {};
  for (const key of ["PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY", "__CF_USER_TEXT_ENCODING"]) {
    if (process.env[key]) environment[key] = process.env[key];
  }
  if (process.platform === "win32") {
    for (const key of ["SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES"]) if (process.env[key]) environment[key] = process.env[key];
  }
  return { ...environment, ...extra };
}

function readHarnessMessage(line) {
  if (Buffer.byteLength(line) > 2 * 1024) return undefined;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return undefined;
    const message = { type: parsed.type };
    for (const key of ["stage", "state", "runId", "userMessageId", "assistantMessageId", "status", "taskStatus", "kind", "requestId"]) {
      if (typeof parsed[key] === "string") message[key] = parsed[key];
    }
    for (const key of ["accepted", "duplicateRejected", "wrongRunRejected", "wrongTypeRejected", "invalidChoiceRejected", "permissionRejected", "authenticationRejected", "persistedSelection"]) {
      if (typeof parsed[key] === "boolean") message[key] = parsed[key];
    }
    if (typeof parsed.visible === "boolean") message.visible = parsed.visible;
    if (Number.isInteger(parsed.windowCount)) message.windowCount = parsed.windowCount;
    return message;
  } catch { return undefined; }
}

async function assertGuiRuntimeAvailable(environment) {
  const probe = spawn(electronBinary, ["electron/remote/electron-gui-probe.mjs"], { cwd: process.cwd(), env: environment, stdio: ["ignore", "pipe", "pipe"] });
  const output = createBoundedRedactedOutput();
  probe.stdout.on("data", chunk => output.append(chunk));
  probe.stderr.on("data", chunk => output.append(chunk));
  try {
    await waitFor(() => output.read().includes('"type":"gui_ready"') || childExited(probe), 10_000, "real Electron GUI probe");
    assert.ok(output.read().includes('"type":"stage","stage":"module_loaded"'), `Electron entry module did not finish evaluating: ${output.read() || "(no output)"}`);
    assert.ok(output.read().includes('"type":"stage","stage":"ready"'), `Electron never reached app readiness: ${output.read() || "(no output)"}`);
    assert.ok(output.read().includes('"type":"gui_ready"'), `real Electron GUI prerequisite unavailable (${output.read() || "(no output)"})`);
  } finally { await stopChild(probe); }
}

function assertProtocolEnvelope(frame) {
  assert.equal(validateEnvelope(frame), true, JSON.stringify(validateEnvelope.errors));
}

function assertSuccessfulRead(frame, method) {
  assertProtocolEnvelope(frame);
  assert.equal(frame.type, "rpc.response");
  assert.equal(frame.payload.ok, true, `${method} did not succeed`);
  const validateResult = resultValidators.get(method);
  assert.ok(validateResult, `missing protocol v1 result schema for ${method}`);
  assert.equal(validateResult(frame.payload.result), true, `${method} result violates protocol v1: ${JSON.stringify(validateResult.errors)}`);
  return frame.payload.result;
}

async function assertD5Readback(admin, hostId, run, expectedStatus, expectedUserContent, expectedAssistantContent) {
  for (const id of [run.runId, run.userMessageId, run.assistantMessageId]) {
    assert.equal(validateRemoteId(id), true, `D5 ID violates protocol v1 RemoteId: ${id}`);
  }
  const listedMessages = assertSuccessfulRead(
    await rpc(admin, hostId, "message.list", { conversationId: "conv_d5_acp_fixture", limit: 100 }),
    "message.list"
  );
  const user = listedMessages.items.find(message => message.messageId === run.userMessageId);
  const assistant = listedMessages.items.find(message => message.messageId === run.assistantMessageId);
  assert.equal(user?.role, "user", "message.list did not return the selected turn's original user message ID");
  assert.match(user?.content ?? "", expectedUserContent);
  assert.equal(assistant?.role, "assistant", "message.list did not return the persisted assistant message ID");
  assert.equal(assistant?.runId, run.runId, "message.list assistant was not bound to its coordinator run");
  if (expectedAssistantContent) assert.match(assistant.content, expectedAssistantContent);

  const listedTasks = assertSuccessfulRead(await rpc(admin, hostId, "task.list", { limit: 100 }), "task.list");
  const task = listedTasks.items.find(item => item.taskId === run.runId);
  assert.equal(task?.status, expectedStatus, "task.list did not return the corresponding D5 run status");
  return { user, assistant, task };
}

async function connectAdmin(port, token, relayOutput, label) {
  const admin = new WebSocket(`ws://127.0.0.1:${port}/v1/ws/admin`, { headers: { Authorization: `Bearer ${token}` } });
  const auth = nextFrame(admin);
  try {
    const [, frame] = await Promise.all([once(admin, "open"), auth]);
    assert.equal(frame.type, "auth.ok", `${label} admin did not authenticate`);
  } catch (error) {
    admin.close();
    throw new Error(`${label} admin WebSocket failed: ${error instanceof Error ? error.message : "unknown error"}; Relay output: ${relayOutput.read() || "(none)"}`);
  }
  return admin;
}

function sendCommand(child, type) { child.stdin.write(`${JSON.stringify({ type })}\n`); }

async function rpc(admin, hostId, method, params, writeFields = {}) {
  const id = `msg_${randomBytes(9).toString("base64url")}`;
  const response = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      admin.removeListener("message", onMessage);
      reject(new Error(`timed out waiting for ${method}`));
    }, 10_000);
    function onMessage(bytes) {
      const frame = JSON.parse(bytes.toString());
      const responseId = frame.type === "rpc.response" ? frame.payload.requestId : frame.type === "error" ? frame.id : undefined;
      if (responseId !== id) return;
      clearTimeout(timeout);
      admin.removeListener("message", onMessage);
      resolve(frame);
    }
    admin.on("message", onMessage);
  });
  admin.send(JSON.stringify({
    v: 1, type: "rpc.request", id, hostId, sentAt: new Date().toISOString(),
    ...writeFields, payload: { method, params }
  }));
  return response;
}

async function resume(admin, hostId, id) {
  const response = nextFrame(admin);
  admin.send(JSON.stringify({ v: 1, type: "resume", id, hostId, sentAt: new Date().toISOString(), payload: { resumeFrom: 99_999 } }));
  return response;
}

function fixtureAdapterSource() {
  return String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const prompt = process.argv.slice(2).join(" ");
const control = process.env.FB_REMOTE_FIXTURE_RELEASE;
const pidFile = process.env.FB_REMOTE_FIXTURE_PID_FILE;
if (!control || !pidFile) process.exit(31);
fs.appendFileSync(pidFile, String(process.pid) + "\n");
const emit = message => process.stdout.write(JSON.stringify({ type: "agent_message", message }) + "\n");

function waitForRelease(filename) {
  return new Promise((resolve, reject) => {
    const directory = path.dirname(filename);
    const name = path.basename(filename);
    let watcher;
    const finish = () => { watcher?.close(); resolve(); };
    const check = () => { try { fs.accessSync(filename); finish(); } catch { /* still waiting at the explicit barrier */ } };
    watcher = fs.watch(directory, (_event, changed) => {
      if (!changed || changed.toString() === name) check();
    });
    watcher.once("error", reject);
    check();
  });
}

const currentPrompt = prompt.split("Current user message:").at(-1) ?? prompt;
if (currentPrompt.includes("D6_SEND_FIXTURE_REQUEST")) {
  emit("D6_SEND_FIXTURE_REPLY");
} else if (currentPrompt.includes("M5_HIDDEN_BARRIER_REQUEST")) {
  // Arm the filesystem event before publishing the barrier to the host.
  const waiting = waitForRelease(control);
  emit("M5_FIXTURE_BARRIER_REACHED");
  await waiting;
  emit("M5_HIDDEN_FIXTURE_RESULT");
} else if (currentPrompt.includes("M5_ZERO_WINDOW_REQUEST")) {
  emit("M5_ZERO_WINDOW_RESULT");
} else {
  process.exitCode = 32;
}
`;
}

function offlineAcpFixtureSource() {
  return String.raw`#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const pidFile = process.env.FB_REMOTE_FIXTURE_PID_FILE;
if (!pidFile) process.exit(41);
fs.appendFileSync(pidFile, String(process.pid) + "\n");
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let authenticatedMethod;
let promptRequest;
const sessionId = "d5-local-acp-session";
const reply = (request, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
const fail = (request, code, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message } }) + "\n");
const update = text => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
  sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }
} }) + "\n");

input.on("line", line => {
  let request;
  try { request = JSON.parse(line); } catch { process.exit(42); }
  if (request.method === "initialize") {
    reply(request, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { list: {}, close: {} } },
      authMethods: [
        { id: "fixture-method-alpha", type: "agent", name: "Offline fixture account A" },
        { id: "fixture-method-beta", type: "agent", name: "Offline fixture account B" }
      ]
    });
  } else if (request.method === "session/new") {
    if (!authenticatedMethod) fail(request, -32000, "fixture authentication required");
    else reply(request, { sessionId });
  } else if (request.method === "authenticate") {
    if (!["fixture-method-alpha", "fixture-method-beta"].includes(request.params?.methodId)) {
      fail(request, -32602, "unknown offline fixture method");
    } else {
      authenticatedMethod = request.params.methodId;
      reply(request, {});
    }
  } else if (request.method === "session/prompt") {
    promptRequest = request;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "d5-permission-request", method: "session/request_permission", params: {
      sessionId,
      options: [
        { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
        { optionId: "deny", kind: "reject_once", name: "Cancel" }
      ]
    } }) + "\n");
  } else if (request.id === "d5-permission-request") {
    const outcome = request.result?.outcome;
    if (outcome?.outcome !== "selected" || outcome.optionId !== "allow-once") {
      fail(promptRequest, -32001, "offline fixture permission was not explicitly selected");
      return;
    }
    update("D5_ACP_PERMISSION_SELECTED " + authenticatedMethod + " " + outcome.optionId);
    reply(promptRequest, { stopReason: "end_turn" });
  } else if (request.method === "session/list") {
    reply(request, { sessions: [] });
  } else if (request.method === "session/close") {
    reply(request, {});
    setTimeout(() => process.exit(0), 10);
  } else if (request.method) {
    fail(request, -32601, "offline fixture method is unsupported");
  }
});
`;
}

async function readFixturePids(pidFile) {
  if (!pidFile) return [];
  try {
    const value = (await fs.readFile(pidFile, "utf8")).trim();
    return value ? value.split(/\s+/).map(Number) : [];
  }
  catch (error) { if (error?.code === "ENOENT") return []; throw error; }
}

function fixtureProcessIsRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== "ESRCH"; }
}

async function reapFixtureProcesses(pidFile) {
  const pids = await readFixturePids(pidFile);
  for (const pid of pids) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
  }
  const live = pids.filter(fixtureProcessIsRunning);
  for (const pid of live) { try { process.kill(pid, "SIGTERM"); } catch (error) { if (error?.code !== "ESRCH") throw error; } }
  try {
    await waitFor(() => pids.every(pid => !fixtureProcessIsRunning(pid)), 1_500, "fixture child cleanup");
  } catch {
    for (const pid of pids.filter(fixtureProcessIsRunning)) { try { process.kill(pid, "SIGKILL"); } catch (error) { if (error?.code !== "ESRCH") throw error; } }
    await waitFor(() => pids.every(pid => !fixtureProcessIsRunning(pid)), 3_000, "forced fixture child cleanup");
  }
  assert.equal(pids.some(fixtureProcessIsRunning), false, "a fixture child survived test teardown");
}

function createStreamScanner(markers) {
  let suffix = "";
  const found = new Set();
  const maxMarkerLength = Math.max(0, ...markers.map(marker => marker.length));
  return {
    append(chunk) {
      const value = `${suffix}${String(chunk)}`;
      for (const marker of markers) if (value.includes(marker)) found.add(marker);
      suffix = maxMarkerLength > 1 ? value.slice(-(maxMarkerLength - 1)) : "";
    },
    includes(marker) { return found.has(marker); }
  };
}

async function waitForChildOutputClosed(child, label) {
  if (!child || ((child.exitCode !== null || child.signalCode !== null) && child.stdout?.closed && child.stderr?.closed)) return;
  const closed = once(child, "close");
  let timeoutHandle;
  const timeout = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(`${label} output did not close (exit=${child.exitCode}, signal=${child.signalCode}, stdoutClosed=${child.stdout?.closed}, stderrClosed=${child.stderr?.closed})`)), 5_000);
  });
  try { await Promise.race([closed, timeout]); }
  finally { clearTimeout(timeoutHandle); }
}

async function exerciseD5Decisions(electron, messages, electronStdout, electronStderr, admin, hostId) {
  sendCommand(electron, "start_acp_selected");
  try {
    await waitFor(() => messages.some(message => message.type === "decision_pending" && message.kind === "authentication") ||
      messages.some(message => message.type === "decision_turn_completed") ||
        childExited(electron), 15_000, "local ACP authentication decision");
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "ACP auth wait failed"}; Electron stdout: ${electronStdout.read()}; stderr: ${electronStderr.read()}`);
  }
  const authRequest = [...messages].reverse().find(message => message.type === "decision_pending" && message.kind === "authentication");
  assert.ok(authRequest, `ACP turn completed before authentication was requested: ${electronStdout.read()}; stderr: ${electronStderr.read()}`);
  assert.equal(authRequest.windowCount, 0);
  sendCommand(electron, "choose_authentication");
  await waitFor(() => messages.some(message => message.type === "decision_response_checked" && message.kind === "authentication"), 5_000, "local ACP authentication choice");
  const authChoice = [...messages].reverse().find(message => message.type === "decision_response_checked" && message.kind === "authentication");
  assert.equal(authChoice.accepted, true);
  assert.equal(authChoice.duplicateRejected, true);
  assert.equal(authChoice.wrongRunRejected, true);
  assert.equal(authChoice.wrongTypeRejected, true);
  assert.equal(authChoice.invalidChoiceRejected, true);
  await waitFor(() => messages.some(message => message.type === "decision_pending" && message.kind === "permission"), 15_000, "local ACP permission decision");
  const permissionRequest = [...messages].reverse().find(message => message.type === "decision_pending" && message.kind === "permission");
  assert.equal(permissionRequest.windowCount, 0);
  sendCommand(electron, "choose_permission");
  await waitFor(() => messages.some(message => message.type === "decision_response_checked" && message.kind === "permission"), 5_000, "local ACP permission choice");
  const permissionChoice = [...messages].reverse().find(message => message.type === "decision_response_checked" && message.kind === "permission");
  assert.equal(permissionChoice.accepted, true);
  assert.equal(permissionChoice.duplicateRejected, true);
  assert.equal(permissionChoice.wrongRunRejected, true);
  assert.equal(permissionChoice.wrongTypeRejected, true);
  assert.equal(permissionChoice.invalidChoiceRejected, true);
  try {
    await waitFor(() => messages.some(message => message.type === "decision_turn_completed" && message.status === "done" && message.taskStatus === "done"), 20_000, "local ACP selected turn persistence");
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "ACP completion wait failed"}; Electron stdout: ${electronStdout.read()}; stderr: ${electronStderr.read()}`);
  }
  const selectedRun = [...messages].reverse().find(message => message.type === "decision_turn_completed" && message.status === "done");
  assert.ok(selectedRun?.runId);
  assert.equal(selectedRun.persistedSelection, true);
  assert.ok(selectedRun.userMessageId);
  assert.ok(selectedRun.assistantMessageId);
  const selectedArtifacts = await assertD5Readback(
    admin, hostId, selectedRun, "completed", /D5_ACP_SELECT/, /D5_ACP_PERMISSION_SELECTED fixture-method-beta allow-once/
  );
  const selectedTerminalGuard = [...messages].reverse().find(message => message.type === "decision_terminal_guard" && message.runId === selectedRun.runId);
  assert.equal(selectedTerminalGuard.permissionRejected, true);
  assert.equal(selectedTerminalGuard.authenticationRejected, true);

  sendCommand(electron, "start_acp_auth_cancel");
  await waitFor(() => messages.filter(message => message.type === "decision_pending" && message.kind === "authentication").length >= 2, 15_000, "second local ACP authentication decision");
  sendCommand(electron, "cancel_authentication");
  await waitFor(() => messages.filter(message => message.type === "decision_response_checked" && message.kind === "authentication").length >= 2, 5_000, "local ACP authentication cancellation");
  const authCancel = [...messages].reverse().find(message => message.type === "decision_response_checked" && message.kind === "authentication");
  assert.equal(authCancel.accepted, true);
  assert.equal(authCancel.duplicateRejected, true);
  assert.equal(authCancel.wrongRunRejected, true);
  assert.equal(authCancel.wrongTypeRejected, true);
  await waitFor(() => messages.some(message => message.type === "decision_turn_completed" && message.status === "failed" && message.taskStatus === "failed"), 20_000, "cancelled local ACP turn terminal state");
  const cancelledRun = [...messages].reverse().find(message => message.type === "decision_turn_completed" && message.status === "failed");
  assert.ok(cancelledRun?.runId);
  assert.ok(cancelledRun.userMessageId);
  assert.ok(cancelledRun.assistantMessageId);
  const cancelledArtifacts = await assertD5Readback(
    admin, hostId, cancelledRun, "failed", /D5_ACP_CANCEL_AUTH/
  );
  assert.notEqual(selectedRun.runId, cancelledRun.runId);
  assert.notEqual(selectedArtifacts.user.messageId, cancelledArtifacts.user.messageId);
  assert.notEqual(selectedArtifacts.assistant.messageId, cancelledArtifacts.assistant.messageId);
  assert.notEqual(selectedArtifacts.task.taskId, cancelledArtifacts.task.taskId);
  assert.doesNotMatch(cancelledArtifacts.assistant.content, /D5_ACP_PERMISSION_SELECTED/);
  const cancelTerminalGuard = [...messages].reverse().find(message => message.type === "decision_terminal_guard" && message.runId === cancelledRun.runId);
  assert.equal(cancelTerminalGuard.permissionRejected, true);
  assert.equal(cancelTerminalGuard.authenticationRejected, true);
}

test("M5 real Electron headless turn persists with zero windows and while its admin client is disconnected", { timeout: 120_000 }, async () => {
  let temp;
  let userData;
  let workspace;
  let home;
  let control;
  let releaseFile;
  let pidFile;
  let fixtureBinary;
  let acpFixtureBinary;
  let relayDatabase;
  let relayBinary;
  let listenPort;
  let relay;
  let electron;
  let admin;
  const hostId = `host_${randomBytes(12).toString("base64url")}`;
  const adminToken = randomBytes(32).toString("base64url");
  const hostToken = randomBytes(32).toString("base64url");
  const secrets = [adminToken, hostToken];
  const scannedMarkers = [...FIXTURE_OUTPUTS, ...secrets];
  const relayStdoutScan = createStreamScanner(scannedMarkers);
  const relayStderrScan = createStreamScanner(scannedMarkers);
  const electronStdoutScan = createStreamScanner(secrets);
  const electronStderrScan = createStreamScanner(secrets);
  const electronStdout = createBoundedRedactedOutput(secrets);
  let remainder = "";
  const messages = [];
  const electronStderr = createBoundedRedactedOutput(secrets);
  const relayOutput = createBoundedRedactedOutput(secrets);

  try {
    listenPort = await freePort();
    temp = await fs.mkdtemp(path.join(os.tmpdir(), "freebuddy-m5-electron-"));
    userData = path.join(temp, "userData");
    workspace = path.join(temp, "workspace");
    home = path.join(temp, "home");
    control = path.join(temp, "control");
    releaseFile = path.join(control, "release");
    pidFile = path.join(control, "fixture-pids");
    fixtureBinary = path.join(temp, "codex-fixture");
    acpFixtureBinary = path.join(temp, "codex-acp-offline-fixture");
    relayDatabase = path.join(temp, "relay.sqlite");
    relayBinary = path.join(temp, "remote-relay");
    await Promise.all([fs.mkdir(userData, { recursive: true }), fs.mkdir(workspace, { recursive: true }), fs.mkdir(home, { recursive: true }), fs.mkdir(control, { recursive: true })]);
    await fs.writeFile(fixtureBinary, fixtureAdapterSource(), { mode: 0o700 });
    await fs.chmod(fixtureBinary, 0o700);
    await fs.writeFile(acpFixtureBinary, offlineAcpFixtureSource(), { mode: 0o700 });
    await fs.chmod(acpFixtureBinary, 0o700);

    const { ELECTRON_RUN_AS_NODE: _nodeMode, ...electronEnvironment } = testEnvironment({ HOME: home });
    assert.equal(typeof electronBinary, "string", "Electron package did not provide its GUI executable");
    await assertGuiRuntimeAvailable(electronEnvironment);

    const built = spawnSync("go", ["build", "-o", relayBinary, "./cmd/relay"], { cwd: "services/remote-relay", encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr || built.stdout || "Go Relay build failed");
    relay = spawn(relayBinary, [], {
      env: {
        PATH: process.env.PATH,
        LISTEN_ADDR: `127.0.0.1:${listenPort}`,
        SQLITE_PATH: relayDatabase,
        DEV_AUTH_MODE: "true",
        DEV_AUTH_ADMIN_TOKEN: adminToken,
        DEV_AUTH_HOST_TOKEN: hostToken,
        DEV_AUTH_HOST_ID: hostId,
        LOG_FORMAT: "json"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    relay.stdout.on("data", chunk => { relayStdoutScan.append(chunk); relayOutput.append(chunk); });
    relay.stderr.on("data", chunk => { relayStderrScan.append(chunk); relayOutput.append(chunk); });
    await waitForHttpOk(`http://127.0.0.1:${listenPort}/readyz`, relay);

    electron = spawn(electronBinary, ["electron/remote/electron-m5-turn-harness.mjs"], {
      cwd: process.cwd(),
      env: {
        ...electronEnvironment,
        FB_REMOTE_READONLY_DEV: "1",
        FB_REMOTE_SEND_DEV: "1",
        FB_REMOTE_TEST_USER_DATA: userData,
        FB_REMOTE_TEST_WORKSPACE: workspace,
        FB_REMOTE_DEV_ENDPOINT: `ws://127.0.0.1:${listenPort}/v1/ws/host`,
        FB_REMOTE_DEV_HOST_TOKEN: hostToken,
        FB_REMOTE_DEV_HOST_ID: hostId,
        FB_REMOTE_FIXTURE_BINARY: fixtureBinary,
        FB_REMOTE_ACP_FIXTURE_BINARY: acpFixtureBinary,
        FB_REMOTE_FIXTURE_RELEASE: releaseFile,
        FB_REMOTE_FIXTURE_PID_FILE: pidFile
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    electron.stdout.on("data", chunk => {
      electronStdoutScan.append(chunk);
      electronStdout.append(chunk);
      remainder = `${remainder}${chunk}`.slice(-8 * 1024);
      const lines = remainder.split("\n");
      remainder = lines.pop();
      for (const line of lines) {
        const message = readHarnessMessage(line);
        if (message) { messages.push(message); if (messages.length > 256) messages.shift(); }
      }
    });
    electron.stderr.on("data", chunk => { electronStderrScan.append(chunk); electronStderr.append(chunk); });
    await waitFor(() => messages.some(message => message.type === "error" || message.type === "host_ready") || childExited(electron), 15_000, "isolated Electron host readiness");
    assert.equal(messages.some(message => message.type === "error"), false, `Electron M5 harness failed: ${electronStdout.read()}; stderr: ${electronStderr.read()}`);
    assert.equal(messages.find(message => message.type === "host_ready")?.windowCount, 0, "host did not begin with zero BrowserWindows");
    await waitFor(() => messages.some(message => message.type === "relay_state" && message.state === "online"), 15_000, "local Go Relay host authentication");

    admin = await connectAdmin(listenPort, adminToken, relayOutput, "initial");
    const initialSnapshot = assertSuccessfulRead(await rpc(admin, hostId, "sync.snapshot", { conversationLimit: 10 }), "sync.snapshot");
    assert.equal(initialSnapshot.conversations[0]?.conversationId, "conv_m5_fixture");

    sendCommand(electron, "start_no_window");
    await waitFor(() => messages.some(message => message.type === "fixture_turn_started" && message.windowCount === 0), 10_000, "no-window turn start");
    const noWindowRunId = [...messages].reverse().find(message => message.type === "fixture_turn_started" && message.windowCount === 0)?.runId;
    assert.ok(noWindowRunId);
    await waitFor(() => messages.some(message => message.type === "fixture_turn_completed" && message.runId === noWindowRunId && message.status === "done" && message.taskStatus === "done"), 20_000, "no-window persisted turn completion");

    const noWindowMessages = assertSuccessfulRead(await rpc(admin, hostId, "message.list", { conversationId: "conv_m5_fixture", limit: 100 }), "message.list");
    assert.match(noWindowMessages.items.find(message => message.role === "assistant")?.content ?? "", /M5_ZERO_WINDOW_RESULT/);
    const noWindowTasks = assertSuccessfulRead(await rpc(admin, hostId, "task.list", { limit: 100 }), "task.list");
    assert.equal(noWindowTasks.items.find(task => task.taskId === noWindowRunId)?.status, "completed");

    await exerciseD5Decisions(electron, messages, electronStdout, electronStderr, admin, hostId);

    sendCommand(electron, "create_hidden_window");
    await waitFor(() => messages.some(message => message.type === "window_hidden"), 10_000, "real hidden BrowserWindow");
    const hiddenWindow = [...messages].reverse().find(message => message.type === "window_hidden");
    assert.equal(hiddenWindow.visible, false);
    assert.equal(hiddenWindow.windowCount, 1);

    sendCommand(electron, "start_hidden_barrier");
    await waitFor(() => messages.some(message => message.type === "fixture_barrier" && message.windowCount === 1), 15_000, "fixture child barrier in hidden-window run");
    const barrier = [...messages].reverse().find(message => message.type === "fixture_barrier");
    assert.equal(barrier.visible, false);
    assert.ok(barrier.runId, "hidden turn barrier was not associated with a coordinator run");
    const disconnected = admin;
    admin = undefined;
    const disconnectedClosed = once(disconnected, "close");
    disconnected.close();
    await disconnectedClosed;

    sendCommand(electron, "release_fixture");
    await waitFor(() => messages.some(message => message.type === "fixture_released"), 5_000, "local deterministic fixture release");
    await waitFor(() => messages.some(message => message.type === "fixture_turn_completed" && message.runId === barrier.runId && message.status === "done" && message.taskStatus === "done"), 20_000, "hidden turn persisted after admin disconnect");
    const hiddenRun = [...messages].reverse().find(message => message.type === "fixture_turn_completed" && message.runId === barrier.runId);
    assert.ok(hiddenRun?.runId);

    admin = await connectAdmin(listenPort, adminToken, relayOutput, "reconnected");
    const recoveredSnapshotFrame = await resume(admin, hostId, "msg_m5_resume_snapshot");
    assert.equal(recoveredSnapshotFrame.type, "snapshot");
    assertProtocolEnvelope(recoveredSnapshotFrame);
    const recoveredSnapshot = recoveredSnapshotFrame.payload;
    const snapshotValidator = resultValidators.get("sync.snapshot");
    assert.ok(snapshotValidator);
    assert.equal(snapshotValidator(recoveredSnapshot), true, `resume snapshot violates protocol v1: ${JSON.stringify(snapshotValidator.errors)}`);
    assert.equal(recoveredSnapshot.conversations.some(conversation => conversation.conversationId === "conv_m5_fixture"), true);

    const finalMessages = assertSuccessfulRead(await rpc(admin, hostId, "message.list", { conversationId: "conv_m5_fixture", limit: 100 }), "message.list");
    const hiddenAssistant = finalMessages.items.find(message => message.role === "assistant" && message.content.includes("M5_HIDDEN_FIXTURE_RESULT"));
    assert.ok(hiddenAssistant, "reconnected message.list did not include the final hidden-window assistant content");
    assert.match(hiddenAssistant.content, /M5_FIXTURE_BARRIER_REACHED/);
    const finalTasks = assertSuccessfulRead(await rpc(admin, hostId, "task.list", { limit: 100 }), "task.list");
    assert.equal(finalTasks.items.find(task => task.taskId === hiddenRun.runId)?.status, "completed");

    const sendParams = { conversationId: "conv_m5_fixture", content: "D6_SEND_FIXTURE_REQUEST" };
    const writeFields = { idempotencyKey: randomBytes(16).toString("hex"), expiresAt: new Date(Date.now() + 20_000).toISOString() };
    const events = [];
    admin.on("message", bytes => {
      const frame = JSON.parse(bytes.toString());
      if (frame.type === "event") events.push(frame);
    });
    const accepted = assertSuccessfulRead(await rpc(admin, hostId, "conversation.send", sendParams, writeFields), "conversation.send");
    assert.equal(accepted.conversationId, sendParams.conversationId);
    const replay = await rpc(admin, hostId, "conversation.send", sendParams, writeFields);
    assertProtocolEnvelope(replay);
    assert.equal(replay.type === "error" ? replay.payload.code : replay.payload.error?.code, "duplicate_request");

    await waitFor(() => events.some(frame => frame.payload.data?.content?.includes("D6_SEND_FIXTURE_REPLY")), 20_000, "remote-send assistant event");
    const replyEvent = events.find(frame => frame.payload.data?.content?.includes("D6_SEND_FIXTURE_REPLY"));
    assertProtocolEnvelope(replyEvent);
    assert.equal(replyEvent.payload.data.runId, accepted.runId);

    const closed = once(admin, "close");
    admin.close();
    await closed;
    admin = await connectAdmin(listenPort, adminToken, relayOutput, "after remote send");
    const sent = assertSuccessfulRead(await rpc(admin, hostId, "message.list", { conversationId: sendParams.conversationId, limit: 100 }), "message.list");
    const userRows = sent.items.filter(message => message.role === "user" && message.content === sendParams.content);
    const assistantRows = sent.items.filter(message => message.role === "assistant" && message.runId === accepted.runId);
    assert.deepEqual(userRows.map(message => message.messageId), [accepted.messageId]);
    assert.equal(assistantRows.length, 1);
    assert.match(assistantRows[0].content, /D6_SEND_FIXTURE_REPLY/);

    // Remote M5 decision and streaming flow over real Go Relay + hidden BrowserWindow
    const m5Events = [];
    admin.on("message", bytes => {
      const frame = JSON.parse(bytes.toString());
      if (frame.type === "event") {
        assertProtocolEnvelope(frame);
        m5Events.push(frame);
      }
    });
    const makeWriteFields = () => ({
      idempotencyKey: randomBytes(16).toString("hex"),
      expiresAt: new Date(Date.now() + 20_000).toISOString()
    });
    const acpSend = assertSuccessfulRead(
      await rpc(admin, hostId, "conversation.send", { conversationId: "conv_d5_acp_fixture", content: "D5_ACP_SELECT" }, makeWriteFields()),
      "conversation.send"
    );
    await waitFor(() => m5Events.some(f => f.payload.name === "authentication.requested" && f.payload.data?.runId === acpSend.runId), 15_000, "remote authentication.requested");
    const authReqEvent = m5Events.find(f => f.payload.name === "authentication.requested" && f.payload.data?.runId === acpSend.runId);
    const authWriteFields = makeWriteFields();
    const authAck = assertSuccessfulRead(
      await rpc(admin, hostId, "authentication.respond", { decisionId: authReqEvent.payload.data.decisionId, allow: true }, authWriteFields),
      "authentication.respond"
    );
    assert.deepEqual(authAck, { decisionId: authReqEvent.payload.data.decisionId, resolved: true });
    const authReplay = await rpc(admin, hostId, "authentication.respond", { decisionId: authReqEvent.payload.data.decisionId, allow: true }, authWriteFields);
    assertProtocolEnvelope(authReplay);
    assert.equal(authReplay.payload.error?.code, "duplicate_request");
    await waitFor(() => m5Events.some(f => f.payload.name === "authentication.resolved" && f.payload.data?.decisionId === authReqEvent.payload.data.decisionId && f.payload.data?.allow === true), 10_000, "remote authentication.resolved");

    await waitFor(() => m5Events.some(f => f.payload.name === "permission.requested" && f.payload.data?.runId === acpSend.runId), 15_000, "remote permission.requested");
    const permReqEvent = m5Events.find(f => f.payload.name === "permission.requested" && f.payload.data?.runId === acpSend.runId);
    const permWriteFields = makeWriteFields();
    const permAck = assertSuccessfulRead(
      await rpc(admin, hostId, "permission.respond", { decisionId: permReqEvent.payload.data.decisionId, allow: true }, permWriteFields),
      "permission.respond"
    );
    assert.deepEqual(permAck, { decisionId: permReqEvent.payload.data.decisionId, resolved: true });
    const permReplay = await rpc(admin, hostId, "permission.respond", { decisionId: permReqEvent.payload.data.decisionId, allow: true }, permWriteFields);
    assertProtocolEnvelope(permReplay);
    assert.equal(permReplay.payload.error?.code, "duplicate_request");
    await waitFor(() => m5Events.some(f => f.payload.name === "permission.resolved" && f.payload.data?.decisionId === permReqEvent.payload.data.decisionId && f.payload.data?.allow === true), 10_000, "remote permission.resolved");

    await waitFor(() => m5Events.some(f => f.payload.name === "run.finished" && f.payload.data?.runId === acpSend.runId), 20_000, "remote ACP run.finished");
    assert.equal(
      m5Events.some(f => f.payload.name === "run.stream" && f.payload.data?.runId === acpSend.runId && f.payload.data?.item?.kind === "text" && f.payload.data?.item?.content?.includes("D5_ACP_PERMISSION_SELECTED")),
      true,
      "remote ACP run did not emit run.stream text"
    );
    const acpMessages = assertSuccessfulRead(await rpc(admin, hostId, "message.list", { conversationId: "conv_d5_acp_fixture", limit: 100 }), "message.list");
    assert.match(acpMessages.items.find(m => m.runId === acpSend.runId)?.content ?? "", /D5_ACP_PERMISSION_SELECTED/);

    // Remote run.stop while blocked on the hidden-window fixture barrier
    await fs.rm(releaseFile, { force: true });
    const stopSend = assertSuccessfulRead(
      await rpc(admin, hostId, "conversation.send", { conversationId: "conv_m5_fixture", content: "M5_HIDDEN_BARRIER_REQUEST" }, makeWriteFields()),
      "conversation.send"
    );
    await waitFor(
      () => m5Events.some(f => f.payload.name === "run.stream" && f.payload.data?.runId === stopSend.runId && String(f.payload.data?.item?.content ?? "").includes("M5_FIXTURE_BARRIER_REACHED")),
      15_000,
      "remote barrier run.stream"
    );
    const liveSnapshot = assertSuccessfulRead(await rpc(admin, hostId, "sync.snapshot", { conversationLimit: 10 }), "sync.snapshot");
    assert.equal(liveSnapshot.activeRuns?.some(run => run.runId === stopSend.runId && run.status === "running"), true, "sync.snapshot missing active run");
    const stopFields = makeWriteFields();
    const stopAck = assertSuccessfulRead(await rpc(admin, hostId, "run.stop", { runId: stopSend.runId }, stopFields), "run.stop");
    assert.deepEqual(stopAck, { runId: stopSend.runId, status: "stopped" });
    const stopReplay = await rpc(admin, hostId, "run.stop", { runId: stopSend.runId }, stopFields);
    assertProtocolEnvelope(stopReplay);
    assert.equal(stopReplay.payload.error?.code, "duplicate_request");
    await waitFor(() => m5Events.some(f => f.payload.name === "run.stopped" && f.payload.data?.runId === stopSend.runId), 15_000, "remote run.stopped");
    const taskDeadline = Date.now() + 15_000;
    let stoppedTaskStatus;
    while (Date.now() < taskDeadline) {
      const tasks = assertSuccessfulRead(await rpc(admin, hostId, "task.list", { limit: 100 }), "task.list");
      stoppedTaskStatus = tasks.items.find(item => item.taskId === stopSend.runId)?.status;
      if (stoppedTaskStatus === "cancelled") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(stoppedTaskStatus, "cancelled", "stopped run did not persist cancelled task status");

  } finally {
    admin?.close();
    const stops = await Promise.allSettled([
      stopChild(electron, { stdinValue: { type: "stop" } }),
      stopChild(relay)
    ]);
    const failures = stops.filter(result => result.status === "rejected");
    try {
      await reapFixtureProcesses(pidFile);
      await Promise.all([waitForChildOutputClosed(electron, "Electron"), waitForChildOutputClosed(relay, "Relay")]);
      if (failures.length > 0) throw new AggregateError(failures.map(result => result.reason), "failed to stop an M5 test child");
      for (const marker of FIXTURE_OUTPUTS) {
        assert.equal(relayStdoutScan.includes(marker), false, "Relay stdout logged fixture chat content");
        assert.equal(relayStderrScan.includes(marker), false, "Relay stderr logged fixture chat content");
      }
      for (const secret of secrets) {
        assert.equal(relayStdoutScan.includes(secret), false, "Relay stdout logged a raw token");
        assert.equal(relayStderrScan.includes(secret), false, "Relay stderr logged a raw token");
        assert.equal(electronStdoutScan.includes(secret), false, "Electron stdout logged a raw token");
        assert.equal(electronStderrScan.includes(secret), false, "Electron stderr logged a raw token");
      }
      if (relayDatabase) {
        for (const file of [relayDatabase, `${relayDatabase}-wal`, `${relayDatabase}-shm`]) {
          try {
            const bytes = await fs.readFile(file);
            for (const marker of FIXTURE_OUTPUTS) assert.equal(bytes.includes(Buffer.from(marker)), false, `Relay persisted fixture chat content in ${path.basename(file)}`);
            for (const secret of secrets) assert.equal(bytes.includes(Buffer.from(secret)), false, `Relay persisted a raw test token in ${path.basename(file)}`);
          } catch (error) { if (error?.code !== "ENOENT") throw error; }
        }
      }
    } finally {
      if (temp) await fs.rm(temp, { recursive: true, force: true });
    }
  }
});
