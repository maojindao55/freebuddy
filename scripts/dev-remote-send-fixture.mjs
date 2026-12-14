import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electronBinary from "electron";
import { childExited, createBoundedRedactedOutput, stopChild, waitFor, waitForHttpOk } from "../electron/remote/electron-harness-lifecycle.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "freebuddy-send-"));
const hostId = "host_send_fixture";
const hostToken = randomBytes(32).toString("base64url");
const adminToken = randomBytes(32).toString("base64url");
const tokenFile = path.join(temp, "admin-token");
const fixtureBinary = path.join(temp, "codex-fixture.mjs");
const home = path.join(temp, "home");
const userData = path.join(temp, "userData");
const workspace = path.join(temp, "workspace");
const relayBinary = path.join(temp, "relay");
const relayAddress = "127.0.0.1:29081";
let relay;
let host;
let stopping = false;
const hostDiagnostics = createBoundedRedactedOutput([hostToken, adminToken], 2048);

async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.allSettled([
    stopChild(host, { stdinValue: { type: "stop" } }),
    stopChild(relay, { gracefulMs: 0 })
  ]);
  await fs.rm(temp, { recursive: true, force: true });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { void stop().then(() => process.exit(0)); });
}

try {
  await Promise.all([home, userData, workspace].map(directory => fs.mkdir(directory)));
  await fs.writeFile(tokenFile, adminToken, { mode: 0o600 });
  await fs.writeFile(fixtureBinary, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: "agent_message", message: "本地测试回复：消息已收到。" }) + "\\n");
`, { mode: 0o700 });

  const build = spawnSync("go", ["build", "-o", relayBinary, "./cmd/relay"], {
    cwd: path.join(root, "services", "remote-relay"), stdio: "inherit"
  });
  if (build.status !== 0) throw new Error("本地 Relay 构建失败。");

  relay = spawn(relayBinary, [], {
    env: {
      PATH: process.env.PATH,
      LISTEN_ADDR: relayAddress,
      SQLITE_PATH: path.join(temp, "relay.sqlite"),
      DEV_AUTH_MODE: "true",
      DEV_AUTH_ADMIN_TOKEN: adminToken,
      DEV_AUTH_HOST_TOKEN: hostToken,
      DEV_AUTH_HOST_ID: hostId
    },
    stdio: "ignore"
  });
  const relayExited = once(relay, "exit");
  const readyUrl = `http://${relayAddress}/readyz`;
  await waitForHttpOk(readyUrl, relay);
  const readiness = await fetch(readyUrl, { signal: AbortSignal.timeout(1000) }).then(response => response.json());
  if (readiness.status !== "ready" || readiness.database !== "ok" || childExited(relay)) {
    throw new Error("测试 Relay 未在 29081 上启动。请检查该端口是否已被占用。");
  }

  const electronEnvironment = {};
  for (const key of ["PATH", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY", "__CF_USER_TEXT_ENCODING"]) {
    if (process.env[key]) electronEnvironment[key] = process.env[key];
  }
  host = spawn(electronBinary, ["electron/remote/electron-m5-turn-harness.mjs"], {
    cwd: root,
    env: {
      ...electronEnvironment,
      HOME: home,
      FB_REMOTE_READONLY_DEV: "1",
      FB_REMOTE_SEND_DEV: "1",
      FB_REMOTE_TEST_USER_DATA: userData,
      FB_REMOTE_TEST_WORKSPACE: workspace,
      FB_REMOTE_DEV_ENDPOINT: `ws://${relayAddress}/v1/ws/host`,
      FB_REMOTE_DEV_HOST_ID: hostId,
      FB_REMOTE_DEV_HOST_TOKEN: hostToken,
      FB_REMOTE_FIXTURE_BINARY: fixtureBinary,
      FB_REMOTE_ACP_FIXTURE_BINARY: fixtureBinary,
      FB_REMOTE_FIXTURE_RELEASE: path.join(temp, "release")
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const hostExited = once(host, "exit");
  host.stderr.on("data", chunk => hostDiagnostics.append(chunk));
  let online = false;
  let startupFailed = false;
  let output = "";
  host.stdout.setEncoding("utf8").on("data", chunk => {
    const lines = (output + chunk).split("\n");
    output = lines.pop().slice(-4096);
    for (const line of lines) {
      try {
        const frame = JSON.parse(line);
        if (frame.type === "stage") hostDiagnostics.append(`Desktop stage: ${frame.stage}\n`);
        if (frame.type === "error") {
          hostDiagnostics.append(`Desktop startup error: ${frame.reason ?? frame.message}\n`);
          startupFailed = true;
        }
        if (frame.type === "relay_state") hostDiagnostics.append(`Desktop Relay state: ${frame.state}\n`);
        if (frame.type === "relay_state") online = frame.state === "online";
      } catch { /* Only the harness status records are relevant here. */ }
    }
  });
  await waitFor(() => online || startupFailed || childExited(host), 15_000, "local send fixture host");
  if (!online) throw new Error("测试桌面主机未上线。");
  console.log(`测试主机已上线。主机 ID ${hostId}，会话 M5 fixture conversation。`);
  console.log("在开发者工具 Console 执行 wx.setStorageSync('freebuddy.environment.override', 'local-send') 后重新编译。");
  console.log(`在另一个终端复制本轮测试令牌：pbcopy < '${tokenFile}'`);
  console.log("在开发者工具里连接本地 DEV 主机，发一条消息，应收到固定的本地测试回复。Ctrl+C 关闭。");
  await Promise.race([hostExited, relayExited]);
  if (!stopping) throw new Error("本地发送测试服务提前退出。");
} catch (error) {
  console.error(error instanceof Error ? error.message : "本地发送测试启动失败。");
  if (hostDiagnostics.read()) console.error(hostDiagnostics.read());
  process.exitCode = 1;
} finally {
  await stop();
}
