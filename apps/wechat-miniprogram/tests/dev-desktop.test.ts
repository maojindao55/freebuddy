/**
 * Develop-only "连接本机开发版" shortcut tests.
 *
 * The four claims that matter here are asserted rather than trusted:
 *
 * 1. the entry exists only in `develop` and only targets the fixed literals;
 * 2. switching to it keeps exactly one socket and sends only the pasted in-memory DEV token —
 *    a stored WeChat credential can never reach the local Relay;
 * 3. the switch is reversible and writes/clears no other environment's persisted token, host or
 *    cursor;
 * 4. the existing App-owned send flow and its single typed write gate are preserved.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  DEV_DESKTOP_HOST_ID,
  DEV_DESKTOP_HTTP_BASE_URL,
  DEV_DESKTOP_NOTICE,
  DEV_DESKTOP_WS_BASE_URL,
  evaluateDevDesktopAccess,
  isPrivateLanIpv4,
  resolveDevDesktopTarget
} from "../miniprogram/config/devDesktop";
import { HOST_TARGET_STORAGE_KEY } from "../miniprogram/config/hostTarget";
import { resolveEnvironment, resetActiveEnvironment } from "../miniprogram/config/runtimeConfig";
import { resetWechatApi, setWechatApi } from "../miniprogram/platform/wechatApiProvider";
import type {
  MiniProgramEnvVersion,
  RequestOptions,
  RequestResult
} from "../miniprogram/platform/wechatApi";
import {
  activateDevDesktop,
  deactivateDevDesktop,
  getAppSession,
  getSessionEpoch,
  isDevDesktopActive,
  resetAppSession
} from "../miniprogram/services/appSession";
import { RESUME_CURSOR_STORAGE_KEY } from "../miniprogram/services/resumeCursorStorage";
import { AUTH_SESSION_STORAGE_KEY } from "../miniprogram/services/tokenStore";
import { createFakeWechatApi, type RecordingWechatApi } from "./helpers/fakeWechatApi";
import { authResponse } from "./helpers/fakeAuthApi";
import { adminAuthOkFrame, createSocketHub, sentFrames, type SocketHub } from "./helpers/fakeTransport";
import { REPO_ROOT } from "./helpers/paths";

const TOKEN = "startup-temp-token-abcdefghijklmnop";
const WECHAT_TOKEN = "REAL-WECHAT-ACCESS-TOKEN-MUST-NOT-LEAVE";
const DEST_URL = "ws://127.0.0.1:29082/v1/ws/admin";

interface Wiring {
  readonly hub: SocketHub;
  readonly api: RecordingWechatApi;
}

function wiring(envVersion: MiniProgramEnvVersion): Wiring {
  const hub = createSocketHub();
  const api = createFakeWechatApi({
    envVersion,
    storage: {
      [AUTH_SESSION_STORAGE_KEY]: {
        accessToken: WECHAT_TOKEN,
        refreshToken: "REAL-WECHAT-REFRESH-TOKEN-DO-NOT-LEAVE-0123456789",
        accessExpiresAtMs: Date.now() + 3_600_000,
        refreshExpiresAtMs: Date.now() + 86_400_000
      },
      [HOST_TARGET_STORAGE_KEY]: "stored-host",
      [RESUME_CURSOR_STORAGE_KEY]: { "stored-host": { baseSeq: 3, lastSeq: 9 } }
    }
  });
  setWechatApi({
    ...api,
    connectSocket: (options: { url: string }) => hub.createSocket(options.url)
  });
  return { hub, api };
}

function teardown(): void {
  resetAppSession();
  resetWechatApi();
  resetActiveEnvironment();
}

function storageWrites(api: RecordingWechatApi): number {
  return api.calls.filter((call) => call === "setStorageSync" || call === "removeStorageSync").length;
}

function frames(hub: SocketHub): readonly Record<string, unknown>[] {
  // `sentFrames` already parses each text frame into a plain object.
  return sentFrames(hub.last());
}

describe("develop-only fixed target", () => {
  test("the gate opens only for develop; trial and release are refused", () => {
    assert.deepEqual(evaluateDevDesktopAccess("develop"), { allowed: true });
    for (const envVersion of ["trial", "release", "something-else", "", null, undefined] as const) {
      const result = evaluateDevDesktopAccess(envVersion);
      assert.equal(result.allowed, false, `${String(envVersion)} must be refused`);
      assert.match(result.allowed === false ? result.message : "", /develop/);
    }
  });

  test("endpoints and host id are fixed literals, not operator input", () => {
    assert.equal(DEV_DESKTOP_HTTP_BASE_URL, "http://127.0.0.1:29082");
    assert.equal(DEV_DESKTOP_WS_BASE_URL, "ws://127.0.0.1:29082");
    assert.equal(DEV_DESKTOP_HOST_ID, "host_dev_desktop");
    assert.match(DEV_DESKTOP_NOTICE, /不是微信管理员登录/);
    assert.match(DEV_DESKTOP_NOTICE, /不会向本机发送已保存的微信凭据/);
    // The previous 29081 send fixture and the named environment defaults are untouched.
    assert.equal(
      resolveEnvironment({ envVersion: "develop", override: "local-send" }).wsBaseUrl,
      "ws://127.0.0.1:29081"
    );
    assert.equal(resolveEnvironment({ envVersion: "develop" }).wsBaseUrl, "wss://fb.okrd.cn");
    assert.equal(resolveEnvironment({ envVersion: "trial" }).name, "dev");
    assert.equal(resolveEnvironment({ envVersion: "release" }).name, "prod");
  });
});

describe("isolated in-memory session switch", () => {
  test("activation creates exactly one socket at the fixed endpoint", async (t) => {
    t.after(teardown);
    const { hub } = wiring("develop");
    resetActiveEnvironment();
    getAppSession(); // build the normal context first

    assert.equal((await activateDevDesktop(TOKEN)).ok, true);
    assert.equal(isDevDesktopActive(), true);
    assert.equal(hub.tasks.length, 1, "one socket only");
    assert.equal(hub.tasks[0].url, DEST_URL);
    assert.equal(getAppSession().environment.wsBaseUrl, DEV_DESKTOP_WS_BASE_URL);
    assert.equal(getAppSession().connection.getHostId(), DEV_DESKTOP_HOST_ID);
  });

  test("the wire carries only the pasted DEV token and the fixed host id", async (t) => {
    t.after(teardown);
    const { hub } = wiring("develop");
    resetActiveEnvironment();
    getAppSession();
    assert.equal((await activateDevDesktop(TOKEN)).ok, true);

    // The transport sends `admin.auth` when the socket opens, before any read is issued.
    hub.last().fireOpen();
    const sent = frames(hub);
    const auth = sent.find((frame) => frame.type === "admin.auth");
    assert.ok(auth, "an admin.auth frame must have been sent");
    assert.equal((auth.payload as Record<string, unknown>).accessToken, TOKEN);
    assert.ok(!JSON.stringify(sent).includes(WECHAT_TOKEN), "stored WeChat token must never be sent");
    assert.ok(!JSON.stringify(sent).includes("REAL-WECHAT-REFRESH-TOKEN"));

    hub.deliver(adminAuthOkFrame());
    const read = frames(hub).find((frame) => frame.type === "rpc.request");
    assert.ok(read, "a baseline read must follow auth.ok");
    assert.equal(read.hostId, DEV_DESKTOP_HOST_ID);
  });

  test("the switch writes or clears no other environment's token, host or cursor", async (t) => {
    t.after(teardown);
    const { api } = wiring("develop");
    resetActiveEnvironment();
    getAppSession();
    const before = new Map(api.storage);
    const writesBefore = storageWrites(api);

    assert.equal((await activateDevDesktop(TOKEN)).ok, true);
    assert.deepEqual([...api.storage.entries()], [...before.entries()], "persisted state unchanged");
    assert.equal(storageWrites(api), writesBefore, "no storage write or clear during the switch");

    // The isolated session's cursor and host registry are memory-only: even after a baseline
    // snapshot nothing lands in the shared WeChat storage slot.
    assert.equal(api.storage.get(AUTH_SESSION_STORAGE_KEY) !== undefined, true);
    assert.equal(api.storage.get(HOST_TARGET_STORAGE_KEY), "stored-host");
    assert.deepEqual(api.storage.get(RESUME_CURSOR_STORAGE_KEY), {
      "stored-host": { baseSeq: 3, lastSeq: 9 }
    });
  });

  test("deactivation clears the development token and restores the untouched normal session", async (t) => {
    t.after(teardown);
    const { api } = wiring("develop");
    resetActiveEnvironment();
    const normal = getAppSession();
    const before = new Map(api.storage);
    assert.equal((await activateDevDesktop(TOKEN)).ok, true);
    const devDesktop = getAppSession();
    assert.notEqual(devDesktop, normal);
    const epoch = getSessionEpoch();

    deactivateDevDesktop();
    assert.equal(devDesktop.auth.getAccessToken(), null);
    assert.equal(devDesktop.auth.credential.getAccessToken(), null);
    assert.equal(isDevDesktopActive(), false);
    assert.equal(getAppSession(), normal);
    assert.equal(getSessionEpoch(), epoch + 1);
    assert.deepEqual([...api.storage.entries()], [...before.entries()]);
  });
});

describe("refusals and preserved send flow", () => {
  test("trial/release and malformed tokens never create a socket", async () => {
    for (const envVersion of ["trial", "release"] as const) {
      resetAppSession();
      const { hub } = wiring(envVersion);
      const result = await activateDevDesktop(TOKEN);
      assert.equal(result.ok, false);
      assert.equal(hub.tasks.length, 0);
      resetAppSession();
      resetWechatApi();
      resetActiveEnvironment();
    }

    resetAppSession();
    const { hub } = wiring("develop");
    for (const bad of ["", "   ", "tokens with spaces", "x".repeat(513)]) {
      assert.equal((await activateDevDesktop(bad)).ok, false, `${bad} must be refused`);
    }
    assert.equal(hub.tasks.length, 0);
    teardown();
  });

  test("the App-owned send flow and its single typed write gate survive the switch", async (t) => {
    t.after(teardown);
    const { hub, api } = wiring("develop");
    resetActiveEnvironment();
    getAppSession();
    assert.equal((await activateDevDesktop(TOKEN)).ok, true);
    const connection = getAppSession().connection;

    assert.equal(typeof connection.sends.send, "function");
    assert.equal(typeof connection.sends.confirm, "function");
    assert.deepEqual(
      Object.keys(connection.writes).sort(),
      ["respondAuthentication", "respondPermission", "sendText", "stopRun"],
      "only the four typed M5 writes; no generic call(method) surface"
    );
    assert.equal(typeof connection.actions.stopRun, "function");
    assert.equal(typeof connection.actions.respondDecision, "function");

    hub.last().fireOpen();
    hub.deliver(adminAuthOkFrame());
    assert.equal(connection.canWrite(), true, "online + fixed host + develop gate enables the one write");
    assert.equal(getAppSession().auth.getState().mode, "dev");
    const refusedLogin = await getAppSession().auth.loginWithWeChat();
    assert.equal(refusedLogin.ok, false, "the local entry never starts a real WeChat login");
    assert.equal(api.storage.has(AUTH_SESSION_STORAGE_KEY), true);
  });
});

/** Review regressions: a late auth callback, a locked target, view-layer token leakage, send state. */
describe("switch isolation regressions", () => {
  test("a WeChat login that finishes after the switch cannot dial or persist", async (t) => {
    t.after(teardown);
    const hub = createSocketHub();
    const base = createFakeWechatApi({ envVersion: "develop" });
    const deferred: {
      release: ((value: { statusCode: number; data: unknown }) => void) | null;
    } = { release: null };
    setWechatApi({
      ...base,
      connectSocket: (options: { url: string }) => hub.createSocket(options.url),
      request<T>(_options: RequestOptions): Promise<RequestResult<T>> {
        return new Promise((resolve) => {
          deferred.release = (value) => resolve(value as RequestResult<T>);
        });
      }
    });
    resetActiveEnvironment();
    const normal = getAppSession();

    // Start the real login flow, then switch while the HTTP exchange is still outstanding.
    const login = normal.auth.loginWithWeChat();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(deferred.release, "the login must be waiting on the deferred auth response");
    assert.equal((await activateDevDesktop(TOKEN)).ok, true);

    deferred.release!({ statusCode: 200, data: authResponse("late") });
    const outcome = await login;
    assert.equal(outcome.ok, false, "the superseded login is discarded");
    assert.equal(base.storage.has(AUTH_SESSION_STORAGE_KEY), false, "no late credential write");
    assert.equal(hub.tasks.length, 1, "exactly one socket: the local one");
    assert.equal(hub.tasks[0].url, DEST_URL);
  });

  test("the fixed host cannot be rewritten by the legacy DEV panel", async (t) => {
    t.after(teardown);
    const { hub } = wiring("develop");
    resetActiveEnvironment();
    getAppSession();
    assert.equal((await activateDevDesktop(TOKEN)).ok, true);
    const session = getAppSession();

    assert.equal(session.dev.setHostId("attacker-host").accepted, false);
    assert.equal(session.connection.setHostId("attacker-host").hostId, DEV_DESKTOP_HOST_ID);
    assert.equal(session.connection.getHostId(), DEV_DESKTOP_HOST_ID);
    assert.equal(session.dev.getState().hostId, DEV_DESKTOP_HOST_ID);
    assert.equal(hub.tasks.length, 1);
  });

  test("the shortcut token never enters Page.data or the template", () => {
    const root = join(REPO_ROOT, "apps", "wechat-miniprogram", "miniprogram", "pages", "index");
    const ts = readFileSync(join(root, "index.ts"), "utf8");
    const wxml = readFileSync(join(root, "index.wxml"), "utf8");
    // The raw token lives only on the page instance; no `data` field carries it and no `setData`
    // call ever receives it (only a non-secret boolean is published).
    assert.equal(/devDesktopToken\s*:/.test(ts), false);
    assert.equal(/setData\(\{[^}]*devDesktopTokenRaw/.test(ts), false);
    assert.ok(ts.includes("devDesktopTokenRaw: \"\""), "logic-layer field exists");
    assert.equal(wxml.includes("devDesktopToken"), false);
    assert.equal(wxml.includes("devDesktopHasToken"), true);
    assert.ok(wxml.includes('wx:if="{{devDesktopInputVisible}}"'));
    assert.match(ts, /devDesktopInputVisible: false \}, \(\) => \{\s*this\.setData\(\{ devDesktopInputVisible: true \}\)/);
  });

  test("a reversible suspend keeps drafts and restores the previous connection", async (t) => {
    t.after(teardown);
    const { hub } = wiring("develop");
    resetActiveEnvironment();
    const normal = getAppSession();
    normal.connection.sends.setDraft("conversation-1", "unsent draft");

    assert.equal((await activateDevDesktop(TOKEN)).ok, true);
    const kept = normal.connection.sends.state("conversation-1");
    assert.ok(kept, "suspend must not run sign-out cleanup on the send flow");
    assert.equal(kept.draft, "unsent draft");

    deactivateDevDesktop();
    assert.equal(getAppSession(), normal);
    assert.equal(hub.tasks.length, 2, "the previous session dials again on restore");
    assert.equal(hub.tasks[1].url, "wss://fb.okrd.cn/v1/ws/admin");
    assert.equal(normal.connection.sends.state("conversation-1")?.draft, "unsent draft");
  });

  test("activation lets an in-flight WeChat refresh persist before suspending, then restores the rotated credential", async (t) => {
    t.after(teardown);
    const { api, hub } = wiring("develop");
    const response = authResponse("switch-rotation");
    let complete: () => void = () => { throw new Error("refresh was not requested"); };
    let refreshCount = 0;
    setWechatApi({
      ...api,
      connectSocket: ({ url }) => hub.createSocket(url),
      request<T>(_options: RequestOptions): Promise<RequestResult<T>> {
        refreshCount += 1;
        return new Promise(resolve => {
          complete = () => resolve({ statusCode: 200, data: response as T });
        });
      }
    });
    resetActiveEnvironment();
    const normal = getAppSession();
    const rotation = normal.auth.refreshNow();
    const activation = activateDevDesktop(TOKEN);
    assert.equal(isDevDesktopActive(), false);
    assert.equal(hub.tasks.length, 0);
    await new Promise(resolve => setImmediate(resolve));
    complete();
    assert.equal(await rotation, true);
    assert.equal((await activation).ok, true);
    assert.equal(refreshCount, 1);
    assert.equal(hub.last().url, DEST_URL);
    hub.last().fireOpen();
    assert.equal((frames(hub)[0].payload as Record<string, unknown>).accessToken, TOKEN);
    deactivateDevDesktop();
    assert.equal(hub.last().url, "wss://fb.okrd.cn/v1/ws/admin");
    hub.last().fireOpen();
    assert.equal((frames(hub)[0].payload as Record<string, unknown>).accessToken, response.accessToken);
  });

  test("private LAN IPv4 validation accepts RFC1918 addresses on port 29082 and rejects public/non-IP inputs", () => {
    for (const valid of ["192.168.1.20", "10.0.1.5", "172.16.0.9", "172.31.255.1"]) {
      assert.equal(isPrivateLanIpv4(valid), true);
      const resolved = resolveDevDesktopTarget("develop", valid);
      assert.equal(resolved.ok, true);
      if (resolved.ok) {
        assert.equal(resolved.wsBaseUrl, `ws://${valid}:29082`);
        assert.equal(resolved.httpBaseUrl, `http://${valid}:29082`);
        assert.equal(resolved.isLan, true);
      }
    }

    const withPort = resolveDevDesktopTarget("develop", "192.168.1.20:29082");
    assert.equal(withPort.ok, true);
    if (withPort.ok) {
      assert.equal(withPort.wsBaseUrl, "ws://192.168.1.20:29082");
    }

    for (const invalid of ["8.8.8.8", "example.com", "192.168.1.20:8080", "ws://192.168.1.20", "192.168.01.2", "172.32.0.1"]) {
      const result = resolveDevDesktopTarget("develop", invalid);
      assert.equal(result.ok, false, `${invalid} must be rejected`);
    }

    for (const envVersion of ["trial", "release"] as const) {
      const blocked = resolveDevDesktopTarget(envVersion, "192.168.1.20");
      assert.equal(blocked.ok, false);
    }
  });

  test("activateDevDesktop supports a develop-only private LAN IP while keeping token and storage isolation", async (t) => {
    t.after(teardown);
    const { hub, api } = wiring("develop");
    resetActiveEnvironment();
    getAppSession();
    const before = new Map(api.storage);
    const writesBefore = storageWrites(api);

    const rejected = await activateDevDesktop(TOKEN, undefined, { lanHost: "8.8.8.8" });
    assert.equal(rejected.ok, false);
    assert.equal(hub.tasks.length, 0);

    const ok = await activateDevDesktop(TOKEN, undefined, { lanHost: "192.168.1.20" });
    assert.equal(ok.ok, true);
    assert.equal(hub.tasks.length, 1);
    assert.equal(hub.tasks[0].url, "ws://192.168.1.20:29082/v1/ws/admin");
    assert.equal(storageWrites(api), writesBefore);
    assert.deepEqual([...api.storage.entries()], [...before.entries()]);

    hub.last().fireOpen();
    const sent = frames(hub);
    const auth = sent.find((frame) => frame.type === "admin.auth");
    assert.equal((auth?.payload as Record<string, unknown>).accessToken, TOKEN);
    assert.ok(!JSON.stringify(sent).includes(WECHAT_TOKEN));
  });
});
