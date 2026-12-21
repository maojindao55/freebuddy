import spawn from "cross-spawn";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveElectronCommand } from "./electron-shell.mjs";
import { createDevMiniClipboard } from "./dev-mini-clipboard.mjs";
import { DEV_COMMUNITY_RELAY_PORT, parseCommunityFlags, resolveCommunityDataDir } from "./dev-community.mjs";
import { DEV_MINI_RELAY_PORT, buildDevLanQrPayload, listPrivateLanIpv4Addresses, parseMiniProgramFlags, renderTerminalQr } from "./dev-mini-lan.mjs";
import { childExited, stopChild, waitForHttpOk } from "../electron/remote/electron-harness-lifecycle.mjs";

const viteUrl = "http://127.0.0.1:5173";
const argv = process.argv.slice(2);
const miniFlags = parseMiniProgramFlags(argv);
const communityFlags = parseCommunityFlags(argv);
const miniProgramEnabled = miniFlags.miniProgramEnabled;
const miniRelayLoopbackAddress = `127.0.0.1:${DEV_MINI_RELAY_PORT}`;
const communityRelayLoopbackAddress = `127.0.0.1:${DEV_COMMUNITY_RELAY_PORT}`;
const miniRelayListenAddress = miniFlags.lanEnabled
  ? `0.0.0.0:${DEV_MINI_RELAY_PORT}`
  : miniRelayLoopbackAddress;
const miniHostId = "host_dev_desktop";
const children = new Set();
const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let relay;
let relayDirectory;
let communityRelay;
let communityBinaryDir;
let desktop;
let shutdownInFlight;
const miniClipboard = process.platform === "darwin" ? createDevMiniClipboard() : undefined;

function run(command, args, options = {}) {
  const child = spawn(command, args, {
    stdio: "inherit",
    shell: false,
    ...options
  });

  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

function waitForExit(child, label) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${label} failed with ${signal ? `signal ${signal}` : `code ${code}`}`
        )
      );
    });
  });
}

async function waitForVite(child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Vite exited before startup; check whether port 5173 is already in use.");
    try {
      const response = await fetch(viteUrl);
      if (response.ok) {
        return;
      }
    } catch {
      // Vite is still booting.
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Vite dev server did not become ready at ${viteUrl}`);
}

async function startMiniRelay() {
  const healthUrl = `http://${miniRelayLoopbackAddress}/readyz`;
  const existing = await fetch(healthUrl, { signal: AbortSignal.timeout(500) }).catch(() => null);
  if (existing) {
    await existing.body?.cancel();
    throw new Error(`Local mini program port ${miniRelayLoopbackAddress} is already in use`);
  }
  relayDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "freebuddy-dev-mini-"));
  const hostToken = randomBytes(32).toString("base64url");
  const adminToken = randomBytes(32).toString("base64url");
  const adminTokenPath = path.join(relayDirectory, "admin-token");
  const relayBinary = path.join(relayDirectory, process.platform === "win32" ? "relay.exe" : "relay");
  const buildRelay = run("go", ["build", "-o", relayBinary, "./cmd/relay"], {
    cwd: path.join(rootDir, "services", "remote-relay")
  });
  await waitForExit(buildRelay, "build local mini program Relay");
  relay = run(relayBinary, [], {
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      LISTEN_ADDR: miniRelayListenAddress,
      SQLITE_PATH: path.join(relayDirectory, "relay.sqlite"),
      DEV_AUTH_MODE: "true",
      DEV_AUTH_HOST_ID: miniHostId,
      DEV_AUTH_HOST_TOKEN: hostToken,
      DEV_AUTH_ADMIN_TOKEN: adminToken,
      LOG_LEVEL: "warn"
    }
  });
  await once(relay, "spawn");
  await waitForHttpOk(healthUrl, relay);
  const health = await fetch(healthUrl, { signal: AbortSignal.timeout(1_000) }).then(response => response.json());
  if (childExited(relay) || health.service !== "freebuddy-remote-relay" || health.database !== "ok") {
    throw new Error(`Local mini program Relay is unavailable at ${miniRelayLoopbackAddress}`);
  }
  return { hostToken, adminToken, adminTokenPath };
}

async function startCommunityRelay() {
  const origin = `http://${communityRelayLoopbackAddress}`;
  const healthUrl = `${origin}/readyz`;
  const existing = await fetch(healthUrl, { signal: AbortSignal.timeout(500) }).catch(() => null);
  if (existing) {
    await existing.body?.cancel();
    throw new Error(`Local community Relay port ${communityRelayLoopbackAddress} is already in use`);
  }
  const dataDir = resolveCommunityDataDir(rootDir);
  if (communityFlags.communityReset) {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  communityBinaryDir = await fs.mkdtemp(path.join(os.tmpdir(), "freebuddy-dev-community-"));
  const confirmSecret = randomBytes(32).toString("base64url");
  const relayBinary = path.join(communityBinaryDir, process.platform === "win32" ? "dev-community.exe" : "dev-community");
  const buildRelay = run("go", ["build", "-o", relayBinary, "./cmd/dev-community"], {
    cwd: path.join(rootDir, "services", "remote-relay")
  });
  await waitForExit(buildRelay, "build local community Relay");
  communityRelay = run(relayBinary, [], {
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      LISTEN_ADDR: communityRelayLoopbackAddress,
      SQLITE_PATH: path.join(dataDir, "relay.sqlite"),
      DEV_CONFIRM_SECRET: confirmSecret,
      LOG_LEVEL: "warn"
    }
  });
  await once(communityRelay, "spawn");
  await waitForHttpOk(healthUrl, communityRelay);
  const health = await fetch(healthUrl, { signal: AbortSignal.timeout(1_000) }).then(response => response.json());
  if (childExited(communityRelay) || health.service !== "freebuddy-remote-relay" || health.database !== "ok") {
    throw new Error(`Local community Relay is unavailable at ${communityRelayLoopbackAddress}`);
  }
  return { origin, confirmSecret, dataDir };
}

function showCommunityConnection(community) {
  console.log(`[FreeBuddy dev] 本地社区 Relay 已启动：${community.origin}`);
  console.log(`[FreeBuddy dev] 本地社区数据目录：${community.dataDir}（可用 npm run dev -- --community-reset 重置）`);
  console.log("[FreeBuddy dev] 登录方式：点击登录 → 二维码下方点击「林溪 · 管理员」或「阿远 · 成员」模拟确认。");
}

async function showMiniProgramConnection({ adminToken, adminTokenPath }) {
  const copied = miniClipboard?.copyToken(adminToken) === true;
  if (!copied) await fs.writeFile(adminTokenPath, adminToken, { mode: 0o600 });
  const credentialHint = copied ? "临时令牌已复制到剪贴板。" : `临时令牌文件 ${adminTokenPath}`;
  console.log(`[FreeBuddy dev] ${credentialHint} 桌面窗口打开后，在小程序里点「连接本机开发版」，粘贴令牌后连接。`);
  if (miniFlags.lanEnabled) {
    const lanIps = miniFlags.explicitLanIp ? [miniFlags.explicitLanIp] : listPrivateLanIpv4Addresses();
    const primaryIp = lanIps[0] ?? null;
    if (primaryIp) {
      const qr = renderTerminalQr(buildDevLanQrPayload(primaryIp, adminToken), {
        ansi: process.stdout.isTTY !== false
      });
      console.log(`[FreeBuddy dev] 局域网真机一键扫码直连（${primaryIp}:${DEV_MINI_RELAY_PORT}，仅 develop）：`);
      console.log(qr);
      if (lanIps.length > 1 && !miniFlags.explicitLanIp) {
        console.log(
          `[FreeBuddy dev] 检测到多个内网 IP：${lanIps.join(" / ")}。若默认 IP 不通，请改用 npm run dev -- --lan=<IP> 指定。`
        );
      }
    } else {
      console.log(
        `[FreeBuddy dev] 已开启局域网 Relay 监听 (${miniRelayListenAddress})，未自动检测到内网 IPv4，可用 npm run dev -- --lan=<IP> 指定或手动填写 IP（固定端口 ${DEV_MINI_RELAY_PORT}）。`
      );
    }
    console.log(
      `[FreeBuddy dev] 真机步骤：1) 确保手机与电脑同 Wi-Fi；2) 开发版小程序右上角「...」->「打开调试」重启；3) 点击「扫码直连本机（--lan）」扫描上方二维码。`
    );
  }
}

function shutdown() {
  if (!shutdownInFlight) {
    shutdownInFlight = (async () => {
      miniClipboard?.clearToken();
      for (const child of children) {
        if (child !== desktop && child !== relay && child !== communityRelay) child.kill();
      }
      const stopped = await Promise.allSettled([
        desktop?.pid ? stopChild(desktop, { gracefulMs: 0 }) : undefined,
        relay?.pid ? stopChild(relay, { gracefulMs: 0 }) : undefined,
        communityRelay?.pid ? stopChild(communityRelay, { gracefulMs: 0 }) : undefined
      ]);
      const failures = stopped.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Could not stop the desktop or local Relay");
      if (relayDirectory) await fs.rm(relayDirectory, { recursive: true, force: true });
      if (communityBinaryDir) await fs.rm(communityBinaryDir, { recursive: true, force: true });
    })();
  }
  return shutdownInFlight;
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void shutdown().then(() => process.exit(0), error => {
      console.error(`[FreeBuddy dev] ${error.message}`);
      process.exit(1);
    });
  });
}

// Vite is ready in ~100ms; tsc for electron takes multiple seconds. Launching
// Electron before build:electron finishes loads half-written dist-electron
// modules and surfaces confusing ESM named-export SyntaxErrors.
try {
  const buildPackages = run("npm", ["run", "build:packages"]);
  await waitForExit(buildPackages, "build:packages");
  if (miniProgramEnabled) {
    const syncMiniProtocol = run(process.execPath, [
      path.join(rootDir, "apps", "wechat-miniprogram", "scripts", "sync-protocol.mjs")
    ]);
    await waitForExit(syncMiniProtocol, "sync miniprogram protocol");
  }
  const buildElectron = run("npm", ["run", "build:electron"]);
  const vite = run(process.execPath, [path.join(rootDir, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", "5173", "--strictPort"]);

  await Promise.all([
    waitForExit(buildElectron, "build:electron"),
    waitForVite(vite)
  ]);

  if (vite.exitCode !== null) throw new Error("Vite exited before startup; check whether port 5173 is already in use.");

  const mini = miniProgramEnabled ? await startMiniRelay() : null;
  const community = communityFlags.communityEnabled ? await startCommunityRelay() : null;
  const entryPoint = path.join(rootDir, "dist-electron/main.js");
  // Follow the actual Electron process on Windows so SIGTERM does not merely exit npm.cmd.
  const electronCommand = (mini || community) && process.platform === "win32"
    ? { command: (await import("electron")).default, args: [entryPoint] }
    : resolveElectronCommand(rootDir, entryPoint);
  const env = { ...process.env, VITE_DEV_SERVER_URL: viteUrl };
  delete env.FB_REMOTE_DEV_DESKTOP;
  delete env.FB_ACCOUNT_DEV_ORIGIN;
  delete env.FB_ACCOUNT_DEV_CONFIRM_SECRET;
  if (mini) {
    delete env.FB_REMOTE_READONLY_DEV;
    env.FB_REMOTE_DEV_DESKTOP = "1";
    env.FB_REMOTE_DEV_HOST_ID = miniHostId;
    env.FB_REMOTE_DEV_ENDPOINT = `ws://${miniRelayLoopbackAddress}/v1/ws/host`;
    env.FB_REMOTE_DEV_HOST_TOKEN = mini.hostToken;
  }
  if (community) {
    env.FB_ACCOUNT_DEV_ORIGIN = community.origin;
    env.FB_ACCOUNT_DEV_CONFIRM_SECRET = community.confirmSecret;
  }
  desktop = run(electronCommand.command, electronCommand.args, { env });

  const exit = once(desktop, "exit");
  if (mini || community) {
    await Promise.race([once(desktop, "spawn"), exit]);
    if (!childExited(desktop)) {
      if (mini) await showMiniProgramConnection(mini);
      if (community) showCommunityConnection(community);
    }
  }
  const [exitCode] = await exit;
  await shutdown();
  process.exitCode = exitCode ?? 0;
} catch (error) {
  console.error(`[FreeBuddy dev] ${error instanceof Error ? error.message : String(error)}`);
  await shutdown().catch(() => { console.error("[FreeBuddy dev] Could not finish cleaning up the local Relay."); });
  process.exitCode = 1;
}
