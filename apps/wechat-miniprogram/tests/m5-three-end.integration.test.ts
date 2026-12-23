/**
 * Three-end M5 acceptance: WeChat mini program ⇄ real Go Relay ⇄ real hidden-window Electron host.
 *
 * Assembles the production mini program session (formal WeChat admin login via `POST /v1/auth/wechat`
 * + `wx.getRandomValues` entropy + `AppSession` + `HomeController` + `ChatController`), a real
 * Go Relay process (`services/remote-relay`), and a real GUI-capable Electron main process running
 * `electron/remote/electron-m5-turn-harness.mjs` (`ReadOnlyRemoteService` + `TurnWriteDispatcher`
 * + `RemoteTurnCoordinator` + SQLite `host_idempotency_keys`) against deterministic offline CLI
 * fixtures (`codex-fixture` and `codex-acp-offline-fixture`).
 *
 * Verifies:
 * 1. Sending via `ChatController` (`conversation.send`) triggers an ACP turn, streams updates,
 *    surfaces `authentication.requested` on `HomeController` and `permission.requested` on
 *    `ChatController`, resolves both remotely, and persists the final assistant message;
 * 2. Master-plan M5 exit condition: with a real hidden `BrowserWindow` (`visible: false`) and the
 *    mini program closed/disconnected mid-run, the desktop completes and persists the turn, and the
 *    mini program recovers the persisted result on reconnect;
 * 3. `run.stop` double-tap sends exactly one keyed RPC frame (write allowlist + 128-bit
 *    entropy) and settles to `stopped`;
 * 4. Relay logs and SQLite never log or persist raw tokens or chat payloads.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { resetHostTargetRegistry } from "../miniprogram/config/hostTarget";
import type { ResolvedEnvironment } from "../miniprogram/config/runtimeConfig";
import { createChatController, type ChatPageData } from "../miniprogram/pages/chat/controller";
import { createConversationsController, type ConversationsPageData } from "../miniprogram/pages/conversations/controller";
import { createHomeController, type HomePageData } from "../miniprogram/pages/home/controller";
import { createOperatorTokenSession, resetOperatorTokenSession } from "../miniprogram/services/adminSession";
import { createAppSession, type AppSession } from "../miniprogram/services/appSession";
import { chatRoute } from "../miniprogram/services/pageViews";
import { resetAdminStores } from "../miniprogram/stores/adminStores";

import { startFakeCode2Session, type FakeCode2Session } from "./helpers/fakeCode2Session";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { REPO_ROOT } from "./helpers/paths";
import { createRealWechatApi, type RealWechatApi } from "./helpers/realWechatApi";
import { cleanupRelayBuild, randomOpaqueToken, startRelay, type RelayInstance } from "./helpers/relayProcess";
import { waitFor } from "./helpers/wait";

const CLIENT_VERSION = "0.0.0-m5-three-end";
const ADMIN_CODE = "code_m5_admin";
const ACP_CONVERSATION_ID = "conv_d5_acp_fixture";
const FIXTURE_CONVERSATION_ID = "conv_m5_fixture";

const M5_HARNESS_SCRIPT = join(REPO_ROOT, "electron", "remote", "electron-m5-turn-harness.mjs");
const GUI_PROBE_SCRIPT = join(REPO_ROOT, "electron", "remote", "electron-gui-probe.mjs");
const DISPATCHER_OUTPUT = join(REPO_ROOT, "dist-electron", "remote", "turnWriteDispatcher.js");
const ELECTRON_PACKAGE = join(REPO_ROOT, "node_modules", "electron");

const CHAT_MARKERS = [
  "D5_ACP_SELECT",
  "D5_ACP_PERMISSION_SELECTED",
  "D5_ACP_CHECK_MODEL",
  "D5_ACP_CURRENT_MODEL",
  "M5_HIDDEN_BARRIER_REQUEST",
  "M5_FIXTURE_BARRIER_REACHED",
  "M5_HIDDEN_FIXTURE_RESULT"
] as const;

function resolveElectronBinary(): string | null {
  let relative: string | undefined;
  try {
    relative = readFileSync(join(ELECTRON_PACKAGE, "path.txt"), "utf8").trim() || undefined;
  } catch {
    // Fall back when path.txt is absent.
  }
  const override = process.env.ELECTRON_OVERRIDE_DIST_PATH;
  const binary = override
    ? join(override, relative ?? "electron")
    : relative !== undefined
      ? join(ELECTRON_PACKAGE, "dist", relative)
      : null;
  return binary !== null && existsSync(binary) ? binary : null;
}

function hasGoToolchain(): boolean {
  try {
    return spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}

function describeMissingPrerequisite(): string | null {
  if (!existsSync(DISPATCHER_OUTPUT)) {
    return "desktop build output dist-electron/remote/turnWriteDispatcher.js is missing; run `npm run build:electron` at repo root";
  }
  if (!existsSync(M5_HARNESS_SCRIPT)) {
    return `M5 Electron harness missing at ${M5_HARNESS_SCRIPT}`;
  }
  if (!existsSync(GUI_PROBE_SCRIPT)) {
    return `Electron GUI probe missing at ${GUI_PROBE_SCRIPT}`;
  }
  if (resolveElectronBinary() === null) {
    return "usable Electron binary is missing; run `npm install` at repo root";
  }
  if (!hasGoToolchain()) {
    return "go toolchain is not on PATH; required to build services/remote-relay";
  }
  return null;
}

const MISSING_PREREQUISITE = describeMissingPrerequisite();
const SKIP = MISSING_PREREQUISITE ?? false;

function electronChildEnv(extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "USER",
    "LOGNAME",
    "SHELL",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "XAUTHORITY",
    "__CF_USER_TEXT_ENCODING"
  ]) {
    if (process.env[key]) {
      environment[key] = process.env[key];
    }
  }
  if (process.platform === "win32") {
    for (const key of ["SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES"]) {
      if (process.env[key]) {
        environment[key] = process.env[key];
      }
    }
  }
  // Never inherit ELECTRON_RUN_AS_NODE so BrowserWindow stays available.
  return { ...environment, ...extra };
}

function childExited(child: ChildProcess | undefined): boolean {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (childExited(child)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timeout = setTimeout(() => finish(false), timeoutMs);
    const onExit = (): void => finish(true);
    function finish(exited: boolean): void {
      clearTimeout(timeout);
      child.removeListener("exit", onExit);
      resolve(exited);
    }
    child.once("exit", onExit);
  });
}

async function stopChild(
  child: ChildProcess | undefined,
  stdinValue?: Record<string, unknown>
): Promise<void> {
  if (!child || childExited(child)) {
    return;
  }
  if (stdinValue && child.stdin && !child.stdin.destroyed) {
    try {
      child.stdin.write(`${JSON.stringify(stdinValue)}\n`);
    } catch {
      // Escalate to signals below.
    }
  }
  if (await waitForExit(child, 5_000)) {
    return;
  }
  child.kill("SIGTERM");
  if (await waitForExit(child, 3_000)) {
    return;
  }
  child.kill("SIGKILL");
  await waitForExit(child, 3_000);
}

function fixtureProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

async function reapFixtureProcesses(pidFile: string): Promise<void> {
  if (!existsSync(pidFile)) {
    return;
  }
  const raw = readFileSync(pidFile, "utf8").trim();
  if (!raw) {
    return;
  }
  const pids = raw
    .split(/\s+/)
    .map((value) => Number(value))
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  for (const pid of pids) {
    if (fixtureProcessRunning(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Ignore already exited.
      }
    }
  }
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && pids.some(fixtureProcessRunning)) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  for (const pid of pids.filter(fixtureProcessRunning)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore already exited.
    }
  }
}

function fixtureAdapterSource(): string {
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
    const check = () => { try { fs.accessSync(filename); finish(); } catch { /* waiting at barrier */ } };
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

function offlineAcpFixtureSource(): string {
  return String.raw`#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const pidFile = process.env.FB_REMOTE_FIXTURE_PID_FILE;
if (!pidFile) process.exit(41);
fs.appendFileSync(pidFile, String(process.pid) + "\n");
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let authenticatedMethod;
let promptRequest;
let model = "fixture-a";
const sessionId = "d5-local-acp-session";
const configOptions = () => [{ type: "select", id: "model", name: "Model", category: "model", currentValue: model, options: [
  { value: "fixture-a", name: "Fixture A" }, { value: "fixture-b", name: "Fixture B" }
] }];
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
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } },
      authMethods: [
        { id: "fixture-method-alpha", type: "agent", name: "Offline fixture account A" },
        { id: "fixture-method-beta", type: "agent", name: "Offline fixture account B" }
      ]
    });
  } else if (request.method === "session/new") {
    if (!authenticatedMethod) fail(request, -32000, "fixture authentication required");
    else reply(request, { sessionId, configOptions: configOptions() });
  } else if (request.method === "session/load") {
    reply(request, { configOptions: configOptions() });
  } else if (request.method === "session/set_config_option") {
    model = request.params.value;
    reply(request, { configOptions: configOptions() });
  } else if (request.method === "authenticate") {
    if (!["fixture-method-alpha", "fixture-method-beta"].includes(request.params?.methodId)) {
      fail(request, -32602, "unknown offline fixture method");
    } else {
      authenticatedMethod = request.params.methodId;
      reply(request, {});
    }
  } else if (request.method === "session/prompt") {
    if (request.params?.prompt?.some(block => block.text?.includes("D5_ACP_CHECK_MODEL"))) {
      update("D5_ACP_CURRENT_MODEL " + model);
      reply(request, { stopReason: "end_turn" });
      return;
    }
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
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId, update: { sessionUpdate: "session_info_update", title: "ACP fixture summary" }
    } }) + "\n");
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

async function assertGuiRuntimeAvailable(electronBinary: string, homeDir: string): Promise<void> {
  const probe = spawn(electronBinary, [GUI_PROBE_SCRIPT], {
    cwd: REPO_ROOT,
    env: electronChildEnv({ HOME: homeDir }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  probe.stdout?.on("data", (chunk) => {
    output = `${output}${String(chunk)}`.slice(-8 * 1024);
  });
  probe.stderr?.on("data", (chunk) => {
    output = `${output}${String(chunk)}`.slice(-8 * 1024);
  });
  try {
    await waitFor(
      () => output.includes('"type":"gui_ready"') || childExited(probe),
      15_000,
      "real Electron GUI probe"
    );
    assert.ok(output.includes('"type":"gui_ready"'), `Electron GUI probe unavailable: ${output}`);
  } finally {
    await stopChild(probe);
  }
}

function relayStorageBytes(relay: RelayInstance): string {
  try {
    return readdirSync(relay.tempDir)
      .filter((name) => name.startsWith("relay.sqlite"))
      .map((name) => readFileSync(join(relay.tempDir, name)).toString("latin1"))
      .join("\n");
  } catch {
    return "";
  }
}

function rpcRequests(frames: readonly string[], method: string): Record<string, unknown>[] {
  return frames
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter(
      (frame) =>
        frame.type === "rpc.request" &&
        (frame.payload as { method?: string } | undefined)?.method === method
    );
}

describe("three-end M5 acceptance: mini program ⇄ Go Relay ⇄ hidden-window Electron host", () => {
  after(() => {
    cleanupRelayBuild();
  });

  test(
    "drives send, ACP auth/permission decisions, hidden-window disconnect recovery, and single-flight run.stop",
    { skip: SKIP, timeout: 180_000 },
    async () => {
      resetAdminStores();
      resetHostTargetRegistry();
      resetOperatorTokenSession();

      const electronBinary = resolveElectronBinary();
      assert.ok(electronBinary !== null);

      const tempDir = mkdtempSync(join(tmpdir(), "fb-m5-three-end-"));
      const userDataDir = join(tempDir, "userData");
      const workspaceDir = join(tempDir, "workspace");
      const homeDir = join(tempDir, "home");
      const controlDir = join(tempDir, "control");
      const releaseFile = join(controlDir, "release");
      const pidFile = join(controlDir, "fixture-pids");
      const fixtureBinary = join(tempDir, "codex-fixture");
      const acpFixtureBinary = join(tempDir, "codex-acp-offline-fixture");

      for (const dir of [userDataDir, workspaceDir, homeDir, controlDir]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(fixtureBinary, fixtureAdapterSource(), { mode: 0o700 });
      chmodSync(fixtureBinary, 0o700);
      writeFileSync(acpFixtureBinary, offlineAcpFixtureSource(), { mode: 0o700 });
      chmodSync(acpFixtureBinary, 0o700);

      const appId = `wx${randomBytes(8).toString("hex")}`;
      const appSecret = randomOpaqueToken();
      const adminOpenId = `openid_m5_${randomBytes(6).toString("hex")}`;
      const pepper = randomOpaqueToken();

      let wechat: FakeCode2Session | undefined;
      let relay: RelayInstance | undefined;
      let electron: ChildProcess | undefined;
      let session: AppSession | undefined;
      let home: ReturnType<typeof createHomeController> | undefined;
      let conversationList: ReturnType<typeof createConversationsController> | undefined;
      let acpChat: ReturnType<typeof createChatController> | undefined;
      let barrierChat: ReturnType<typeof createChatController> | undefined;

      try {
        await assertGuiRuntimeAvailable(electronBinary, homeDir);

        wechat = await startFakeCode2Session({
          appId,
          appSecret,
          outcomes: {
            [ADMIN_CODE]: { openid: adminOpenId }
          }
        });

        relay = await startRelay({
          extraEnv: {
            WECHAT_API_BASE_URL: wechat.baseUrl,
            WECHAT_APP_ID: appId,
            WECHAT_APP_SECRET: appSecret,
            ADMIN_OPENID: adminOpenId,
            TOKEN_HASH_PEPPER: pepper
          }
        });

        const hostMessages: Array<Record<string, unknown>> = [];
        let stdoutRemainder = "";
        let electronLogs = "";
        const redact = (text: string): string =>
          [relay?.hostToken ?? "", relay?.adminToken ?? "", appSecret, pepper].reduce(
            (acc, secret) => (secret ? acc.split(secret).join("[REDACTED]") : acc),
            text
          );

        electron = spawn(electronBinary, [M5_HARNESS_SCRIPT], {
          cwd: REPO_ROOT,
          env: electronChildEnv({
            HOME: homeDir,
            FB_REMOTE_READONLY_DEV: "1",
            FB_REMOTE_SEND_DEV: "1",
            FB_REMOTE_TEST_USER_DATA: userDataDir,
            FB_REMOTE_TEST_WORKSPACE: workspaceDir,
            FB_REMOTE_DEV_ENDPOINT: relay.hostSocketUrl,
            FB_REMOTE_DEV_HOST_TOKEN: relay.hostToken,
            FB_REMOTE_DEV_HOST_ID: relay.hostId,
            FB_REMOTE_FIXTURE_BINARY: fixtureBinary,
            FB_REMOTE_ACP_FIXTURE_BINARY: acpFixtureBinary,
            FB_REMOTE_FIXTURE_RELEASE: releaseFile,
            FB_REMOTE_FIXTURE_PID_FILE: pidFile
          }),
          stdio: ["pipe", "pipe", "pipe"]
        });

        electron.stdout?.setEncoding("utf8");
        electron.stderr?.setEncoding("utf8");
        electron.stdout?.on("data", (chunk: string) => {
          electronLogs = `${electronLogs}${redact(chunk)}`.slice(-16 * 1024);
          stdoutRemainder += chunk;
          const lines = stdoutRemainder.split("\n");
          stdoutRemainder = lines.pop() ?? "";
          for (const line of lines) {
            if (!line) continue;
            try {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              hostMessages.push(parsed);
              if (hostMessages.length > 256) hostMessages.shift();
            } catch {
              // Ignore non-JSON lines.
            }
          }
        });
        electron.stderr?.on("data", (chunk: string) => {
          electronLogs = `${electronLogs}${redact(chunk)}`.slice(-16 * 1024);
        });

        const sendHostCommand = (type: string): void => {
          assert.ok(electron?.stdin && !electron.stdin.destroyed, "Electron harness stdin closed");
          electron.stdin.write(`${JSON.stringify({ type })}\n`);
        };

        await waitFor(
          () =>
            hostMessages.some((m) => m.type === "host_ready" && m.windowCount === 0) &&
            hostMessages.some((m) => m.type === "relay_state" && m.state === "online")
              ? true
              : hostMessages.some((m) => m.type === "error") || childExited(electron)
                ? (() => {
                    throw new Error(`Electron M5 harness failed: ${electronLogs}`);
                  })()
                : null,
          20_000,
          "Electron M5 harness ready and authenticated"
        );

        sendHostCommand("ensure_acp_conversation");
        await waitFor(
          () => (hostMessages.some((m) => m.type === "acp_conversation_ready") ? true : null),
          10_000,
          "ACP fixture conversation ready"
        );

        sendHostCommand("create_hidden_window");
        const hiddenWindow = await waitFor(
          () => hostMessages.find((m) => m.type === "window_hidden"),
          10_000,
          "hidden BrowserWindow created"
        );
        assert.equal(hiddenWindow.visible, false);
        assert.equal(hiddenWindow.windowCount, 1);

        // Mini program side: formal WeChat admin login + production AppSession.
        const relayWsBase = `ws://${new URL(relay.httpBaseUrl).host}`;
        const environment: ResolvedEnvironment = {
          name: "local",
          httpBaseUrl: relay.httpBaseUrl,
          wsBaseUrl: relayWsBase,
          debugLogging: true,
          source: "policy"
        };
        const api: RealWechatApi = createRealWechatApi({
          loginCode: () => ADMIN_CODE,
          envVersion: "develop",
          clientVersion: CLIENT_VERSION
        });
        const runtime = createRecordingPageRuntime();

        session = createAppSession({
          api,
          environment,
          clientVersion: CLIENT_VERSION,
          devTokenSession: createOperatorTokenSession()
        });
        session.start();

        const loginOutcome = await session.auth.loginWithWeChat();
        assert.equal(loginOutcome.ok, true, `WeChat login failed: ${loginOutcome.message}`);
        assert.equal(session.auth.getState().mode, "wechat");

        session.connection.setHostId(relay.hostId);
        session.connection.connect("m5-three-end");

        await waitFor(
          () => (session?.connection.getSnapshot().status === "online" ? true : null),
          15_000,
          "admin WS online"
        );
        await waitFor(
          () =>
            session?.connection.resume.state(relay!.hostId).materialized ? true : null,
          15_000,
          "authoritative snapshot materialized"
        );
        assert.equal(session.connection.canWrite(), true);

        // Exercise the same adapter list, write allowlist and desktop persistence as the workbench.
        const butler = session.connection.butler;
        await butler.refreshOverview({ force: true });
        const before = butler.getState().runtime;
        assert.ok(before, "the desktop advertises the ButlerBuddy runtime picker");
        const target = before.options.find((option) => option.key !== before.key);
        assert.ok(target);
        const changed = await butler.setSettings({ runtimeKey: target.key });
        assert.equal(changed.ok, true, changed.message);
        await butler.refreshOverview({ force: true });
        assert.equal(butler.getState().runtime?.key, target.key);
        assert.equal(butler.getState().agentId, "cli-butlerbuddy");

        // Create from the mini-program UI, then confirm that replaying the same key returns the original result.
        let listView: ConversationsPageData | undefined;
        conversationList = createConversationsController({
          connection: session.connection,
          runtime,
          setData: (data) => { listView = data; }
        });
        conversationList.start();
        assert.equal(listView?.canOpenCreate, true);
        conversationList.openCreate();
        const form = await waitFor(() => {
          const view = listView?.createForm;
          return view?.projects.items.length && view.agents.items.length ? view : null;
        }, 10_000, "projects and agents for conversation creation");
        const project = form.projects.items.find(item => item.name === "M5 isolated fixture");
        const agent = form.agents.items.find(item => item.id === "cli-codex-acp");
        assert.ok(project);
        assert.ok(agent);
        conversationList.selectChoice("projects", String(form.projects.items.indexOf(project) + 1));
        conversationList.selectChoice("agents", String(form.agents.items.indexOf(agent) + 1));
        const title = "M5 remote create fixture";
        conversationList.setCreateTitle(title);
        conversationList.submitCreate();
        conversationList.submitCreate();
        await waitFor(() => runtime.navigations.at(-1), 10_000, "new chat navigation");
        const [createFrame, secondCreateFrame] = rpcRequests(api.sentFrames, "conversation.create");
        assert.ok(createFrame);
        assert.equal(secondCreateFrame, undefined, "double-tap must send one create frame");
        assert.match(String(createFrame.idempotencyKey), /^[A-Za-z0-9_-]{22}$/);
        const replay = await session.connection.writes.createConversation({ projectId: project.id, agentId: agent.id, title }, {
          idempotencyKey: String(createFrame.idempotencyKey),
          expiresAt: String(createFrame.expiresAt),
          hostId: relay.hostId
        });
        assert.equal(replay.ok, true);
        if (!replay.ok) throw new Error("Create receipt could not be replayed");
        assert.equal(runtime.navigations.at(-1), chatRoute(replay.ack.conversationId));
        const createdPage = await session.connection.reads.listConversations({ projectId: project.id });
        assert.equal(createdPage.ok && createdPage.value.items.filter(item => item.title === title).length, 1);
        conversationList.stop();

        const homeRenders: HomePageData[] = [];
        home = createHomeController({
          connection: session.connection,
          dev: session.dev,
          auth: session.auth,
          runtime,
          environmentName: environment.name,
          api,
          environment,
          setData: (data) => homeRenders.push(data)
        });
        home.start();

        // ---------------------------------------------------------------------
        // Scenario 1: Send + ACP auth (Home) & permission (Chat) + persistence
        // ---------------------------------------------------------------------
        const acpRenders: ChatPageData[] = [];
        const acpChatOptions = {
          connection: session.connection,
          isWechatAdmin: () => session?.auth.getState().mode === "wechat",
          runtime,
          conversationId: ACP_CONVERSATION_ID,
          setData: (data: ChatPageData) => acpRenders.push(data)
        };
        acpChat = createChatController(acpChatOptions);
        acpChat.start();

        const acpReady = await waitFor(
          () => {
            const view = acpRenders.at(-1);
            return view && !view.loading && view.canSend ? view : null;
          },
          15_000,
          "ACP chat controller ready"
        );
        assert.equal(acpReady.modeLabel, "");
        assert.equal(acpReady.title, "新会话");

        acpChat.onDraftInput({ detail: { value: "D5_ACP_SELECT" } });
        acpChat.onSend();

        const authDecision = await waitFor(
          () =>
            homeRenders
              .at(-1)
              ?.pendingDecisions.find(
                (item) => item.kind === "authentication" && item.canRespond
              ),
          20_000,
          "authentication.requested on HomeController"
        );
        assert.equal(acpRenders.at(-1)?.title, "D5_ACP_SELECT");
        const waiting = acpRenders.at(-1)?.messages.filter(message => message.role === "assistant");
        assert.deepEqual(waiting?.map(message => [message.roleLabel, message.waiting]), [["Offline decision fixture", true]]);
        home.approveDecision(authDecision.id, authDecision.kind);

        const permDecision = await waitFor(
          () =>
            acpRenders
              .at(-1)
              ?.decisions.find(
                (item) =>
                  item.kind === "permission" &&
                  item.status === "pending" &&
                  item.canRespond
              ),
          20_000,
          "permission.requested on ChatController"
        );
        acpChat.onApproveDecision(permDecision.decisionId, permDecision.kind);

        const acpFinished = await waitFor(
          () => {
            const view = acpRenders.at(-1);
            const homeView = homeRenders.at(-1);
            if (!view || !homeView) return null;
            const hasAssistant = view.messages.some(
              (m) =>
                m.role === "assistant" &&
                /D5_ACP_PERMISSION_SELECTED (fixture-method-alpha|fixture-method-beta) allow-once/.test(
                  m.text
                )
            );
            const settled = view.activeRun === null || !view.activeRun.isRunning;
            return hasAssistant && settled && homeView.pendingDecisions.length === 0
              ? view
              : null;
          },
          20_000,
          "ACP run persisted and decisions cleared"
        );
        assert.equal(
          acpFinished.messages.some((m) => m.role === "user" && m.text === "D5_ACP_SELECT"),
          true
        );
        assert.equal(acpFinished.title, "ACP fixture summary");
        const updatedConversation = await session.connection.reads.getConversation(ACP_CONVERSATION_ID);
        assert.equal(updatedConversation.ok && updatedConversation.value.title, "ACP fixture summary");

        acpChat.onOpenModelPicker();
        const picker = await waitFor(() => {
          const view = acpRenders.at(-1)?.modelPicker;
          return view?.models.length ? view : null;
        }, 10_000, "ACP model choices in mini program");
        assert.equal(picker.current?.name, "Fixture A");
        assert.deepEqual(picker.models.map(model => model.name), ["Fixture A", "Fixture B"]);
        const nextModel = picker.models[1];
        acpChat.onSelectModel(nextModel.modelId);
        acpChat.onSelectModel(nextModel.modelId);
        await waitFor(() => acpRenders.at(-1)?.modelPicker.current?.modelId === nextModel.modelId ? true : null,
          10_000, "ACP model selection persisted");
        assert.equal(rpcRequests(api.sentFrames, "conversation.setModel").length, 1);

        acpChat.stop();
        acpRenders.length = 0;
        acpChat = createChatController(acpChatOptions);
        acpChat.start();
        const reopenedPicker = await waitFor(() => {
          const view = acpRenders.at(-1)?.modelPicker;
          return view?.current?.modelId === nextModel.modelId ? view : null;
        }, 10_000, "saved model appears when opening the chat without opening its picker");
        assert.equal(reopenedPicker.current?.name, "Fixture B");
        assert.equal(reopenedPicker.open, false);

        acpChat.onDraftInput({ detail: { value: "D5_ACP_CHECK_MODEL" } });
        acpChat.onSend();
        const modelReply = await waitFor(() => {
          const view = acpRenders.at(-1);
          if (view?.activeRun?.status === "failed") throw new Error(view.activeRun.errorMessage || "ACP model check turn failed");
          return view && !view.activeRun?.isRunning
            ? view.messages.find(message => message.text.startsWith("D5_ACP_CURRENT_MODEL ")) : null;
        }, 20_000, "next turn reported the ACP model");
        assert.equal(modelReply.text, "D5_ACP_CURRENT_MODEL fixture-b");
        acpChat.stop();
        acpChat = undefined;

        // ---------------------------------------------------------------------
        // Scenario 2: Hidden desktop window + mid-run disconnect + reconnect
        // ---------------------------------------------------------------------
        const barrierRenders: ChatPageData[] = [];
        barrierChat = createChatController({
          connection: session.connection,
          isWechatAdmin: () => session?.auth.getState().mode === "wechat",
          runtime,
          conversationId: FIXTURE_CONVERSATION_ID,
          setData: (data) => barrierRenders.push(data)
        });
        barrierChat.start();

        await waitFor(
          () => {
            const view = barrierRenders.at(-1);
            return view && !view.loading && view.canSend ? view : null;
          },
          15_000,
          "fixture chat controller ready"
        );

        barrierChat.onDraftInput({ detail: { value: "M5_HIDDEN_BARRIER_REQUEST" } });
        barrierChat.onSend();

        const streaming = await waitFor(
          () => {
            const view = barrierRenders.at(-1);
            if (!view?.activeRun?.isRunning) return null;
            const reply = view.messages.find(message => message.id === view.activeRun?.replyMessageId);
            return reply?.text.includes("M5_FIXTURE_BARRIER_REACHED") ? view : null;
          },
          20_000,
          "hidden-window barrier stream item on mini program"
        );
        const streamingReplies = streaming.messages.filter(message => message.role === "assistant");
        assert.equal(streamingReplies.length, 1);
        assert.equal(streamingReplies[0]?.agent?.name, "Local deterministic fixture");
        assert.equal(streamingReplies[0]?.agent?.iconSrc, "/assets/agents/openai.png");

        // Simulate leaving chat page and losing connection mid-run.
        barrierChat.stop();
        session.connection.close("mid-run network loss");
        await waitFor(
          () => (session?.connection.getSnapshot().status === "signedOut" ? true : null),
          5_000,
          "mini program disconnected mid-run"
        );

        sendHostCommand("release_fixture");
        await waitFor(
          () => (hostMessages.some((m) => m.type === "fixture_released") ? true : null),
          10_000,
          "fixture barrier released"
        );

        sendHostCommand("wait_idle");
        const idle = await waitFor(
          () => [...hostMessages].reverse().find((m) => m.type === "coordinator_idle"),
          20_000,
          "desktop turn completed while mini program disconnected"
        );
        assert.equal(idle.windowCount, 1);
        assert.equal(idle.visible, false);

        // Reconnect and re-open the chat page: final persisted result must recover.
        session.connection.connect("reconnect after hidden run");
        await waitFor(
          () => (session?.connection.getSnapshot().status === "online" ? true : null),
          15_000,
          "admin WS reconnected"
        );
        barrierChat.start();

        const recovered = await waitFor(
          () => {
            const view = barrierRenders.at(-1);
            if (!view) return null;
            const assistant = view.messages.find(
              (m) =>
                m.role === "assistant" &&
                m.text.includes("M5_FIXTURE_BARRIER_REACHED") &&
                m.text.includes("M5_HIDDEN_FIXTURE_RESULT")
            );
            const settled = view.activeRun === null || !view.activeRun.isRunning;
            return assistant && settled ? view : null;
          },
          20_000,
          "persisted hidden-window result recovered after reconnect"
        );
        assert.equal(recovered.activeRun === null || !recovered.activeRun.isRunning, true);
        const recoveredReply = recovered.messages.find(message => message.text.includes("M5_HIDDEN_FIXTURE_RESULT"));
        assert.equal(recoveredReply?.roleLabel, "Local deterministic fixture");
        assert.equal(recoveredReply?.agent?.iconSrc, "/assets/agents/openai.png");

        // ---------------------------------------------------------------------
        // Scenario 3: Remote run.stop double-tap sends exactly one keyed frame
        // ---------------------------------------------------------------------
        rmSync(releaseFile, { force: true });
        const stopCountBefore = rpcRequests(api.sentFrames, "run.stop").length;

        barrierChat.onDraftInput({ detail: { value: "M5_HIDDEN_BARRIER_REQUEST" } });
        barrierChat.onSend();

        await waitFor(
          () => {
            const view = barrierRenders.at(-1);
            return view?.activeRun?.isRunning &&
              view.activeRun.canStop &&
              view.messages.some(message => message.id === view.activeRun?.replyMessageId &&
                message.text.includes("M5_FIXTURE_BARRIER_REACHED"))
              ? view
              : null;
          },
          20_000,
          "stoppable barrier run active"
        );

        // Double-tap stop: ActionFlow enforces single-flight so only 1 run.stop is framed.
        barrierChat.onStopRun();
        barrierChat.onStopRun();

        await waitFor(
          () => {
            const view = barrierRenders.at(-1);
            const homeView = homeRenders.at(-1);
            return view?.activeRun?.status === "stopped" &&
              homeView?.activeRuns.length === 0
              ? view
              : null;
          },
          20_000,
          "run stopped on both ChatController and HomeController"
        );

        const stopFrames = rpcRequests(api.sentFrames, "run.stop").slice(stopCountBefore);
        assert.equal(stopFrames.length, 1, "double-tap must send exactly one run.stop frame");
        assert.match(String(stopFrames[0].idempotencyKey ?? ""), /^[A-Za-z0-9_-]{22}$/);
        assert.equal(typeof stopFrames[0].expiresAt, "string");

        // Ensure host finishes cleaning up the killed task before teardown.
        sendHostCommand("wait_idle");
        await waitFor(
          () =>
            hostMessages.filter((m) => m.type === "coordinator_idle").length >= 2
              ? true
              : null,
          20_000,
          "desktop idle after run.stop"
        );

        // ---------------------------------------------------------------------
        // Scenario 4: Relay logs & SQLite must not leak secrets or chat content
        // ---------------------------------------------------------------------
        const relayLogs = relay.logs();
        const relayDb = relayStorageBytes(relay);
        for (const marker of CHAT_MARKERS) {
          assert.equal(relayLogs.includes(marker), false, `Relay logs leaked ${marker}`);
          assert.equal(relayDb.includes(marker), false, `Relay SQLite persisted ${marker}`);
        }
        for (const secret of [appSecret, pepper, relay.adminToken, relay.hostToken]) {
          assert.equal(relayLogs.includes(secret), false, "Relay logs leaked a secret");
          assert.equal(relayDb.includes(secret), false, "Relay SQLite leaked a raw secret");
          assert.equal(electronLogs.includes(secret), false, "Electron logs leaked a secret");
        }
        assert.equal(session.connection.getSnapshot().violations, 0);
      } finally {
        conversationList?.stop();
        acpChat?.stop();
        barrierChat?.stop();
        home?.stop();
        session?.dispose();
        await stopChild(electron, { type: "stop" }).catch(() => undefined);
        await reapFixtureProcesses(pidFile).catch(() => undefined);
        await relay?.stop().catch(() => undefined);
        await wechat?.close().catch(() => undefined);
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  );
});
