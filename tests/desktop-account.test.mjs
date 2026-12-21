import test from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNT_DEV_SESSION_KEY,
  ACCOUNT_HOST_SIGNIN_OPTOUT_KEY,
  ACCOUNT_SESSION_KEY,
  DEV_ACCOUNT_PERSONAS,
  DesktopAccount,
  captureDevAccountConfiguration,
  isPrivateAccountSettingKey
} from "../dist-electron/account.js";

const token = "t".repeat(43);
const scan = "s".repeat(43);
const account = { uid: "123456789ABC", profile: { nickname: "Alice", updatedAt: "2026-12-08T10:26:53.000Z" } };

function fixture() {
  let stored = "";
  const requests = [];
  const ports = {
    storage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from("wrapped:" + s),
      decryptString: (s) => s.toString().slice(8)
    },
    read: () => stored,
    write: (next) => { stored = next; },
    me: () => Response.json(account),
    async fetch(url, init) {
      const action = new URL(url).pathname.split("/").pop();
      requests.push(action);
      assert.equal(url, "https://fb.okrd.cn/v1/account/" + action);
      assert.equal(init.redirect, "error");
      assert.equal(init.method, action === "me" ? "GET" : "POST");
      if (action === "start") {
        assert.deepEqual(init.headers, {});
        return Response.json({ token, scan, expiresAt: new Date(Date.now() + 100000).toISOString() });
      }
      assert.equal(init.headers.Authorization, "Bearer " + token);
      if (action === "logout") return new Response(null, { status: 204 });
      return ports.me();
    }
  };
  return { ports, requests, client: new DesktopAccount(ports) };
}

test("account QR has only the scan credential, desktop restores encrypted session, logout clears it", async () => {
  const { client, ports, requests } = fixture();
  assert.equal(await client.current(), null);
  assert.deepEqual(requests, []);
  const qr = await client.start();
  assert.equal(qr.qrPayload, "https://fb.okrd.cn/pair/v1?login=" + scan);
  assert.equal(qr.check, scan.slice(0, 6));
  assert.ok(!JSON.stringify(qr).includes(token));
  ports.me = () => new Response(null, { status: 202 });
  assert.equal(await client.poll(), "pending");
  assert.equal(ports.read(), "");
  ports.me = () => Response.json({ ...account, token });
  assert.deepEqual(await client.poll(), account);
  assert.equal(Buffer.from(ports.read(), "base64").toString(), "wrapped:" + token);
  await assert.rejects(client.start(), /Sign out/);
  const restarted = new DesktopAccount(ports);
  assert.deepEqual(await restarted.current(), account);
  assert.equal(await restarted.logout(), true);
  assert.equal(await restarted.current(), null);
  assert.deepEqual(requests, ["start", "me", "me", "me", "logout"]);
});

test("cancel invalidates a late successful poll", async () => {
  const { ports, client } = fixture();
  await client.start();
  const response = Promise.withResolvers();
  ports.me = () => response.promise;
  const poll = client.poll();
  client.cancel();
  response.resolve(Response.json(account));
  assert.equal(await poll, "expired");
  assert.equal(ports.read(), "");
});

test("unavailable system encryption and malformed profiles fail closed", async () => {
  const { ports, client, requests } = fixture();
  ports.storage.isEncryptionAvailable = () => false;
  await assert.rejects(client.start(), /encryption/);
  assert.equal(requests.length, 0);
  ports.storage.isEncryptionAvailable = () => true;
  await client.start();
  ports.me = () => Response.json({ ...account, profile: { ...account.profile, avatarDataUrl: "https://example.com/avatar" } });
  await assert.rejects(client.poll(), /Invalid account/);
  assert.equal(ports.read(), "");
  ports.me = () => new Response(null, { status: 401 });
  assert.equal(await client.poll(), "expired");
});

test("a transient error preserves a session, an expired credential clears it", async () => {
  const { client, ports } = fixture();
  await client.start();
  await client.poll();
  ports.me = () => new Response(null, { status: 503 });
  await assert.rejects(client.current(), /unavailable/);
  assert.ok(ports.read());
  ports.me = () => new Response(null, { status: 401 });
  assert.equal(await client.current(), null);
  assert.equal(ports.read(), "");
});

test("IM requires a desktop login, pins the service origin and discards responses after sign-out", async () => {
  const { client, ports } = fixture();
  assert.deepEqual(await client.im("sync", {}), { error: "unauthorized" });
  await client.start();
  await client.poll();
  assert.deepEqual(await client.im("../account/me", {}), { error: "invalid" });
  for (const removed of ["send", "read", "image", "report"]) {
    assert.deepEqual(await client.im(removed, {}), { error: "invalid" });
  }
  assert.deepEqual(await client.im("momentPublish", { image: "a".repeat(1500001) }), { error: "invalid" });
  let complete;
  const logout = ports.fetch;
  ports.fetch = async (url, options) => {
    if (url.endsWith("/logout")) return logout(url, options);
    assert.equal(url, "https://fb.okrd.cn/v1/im/sync");
    assert.equal(options.headers.Authorization, "Bearer " + token);
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), { uid: account.uid });
    return new Promise(resolve => { complete = resolve; });
  };
  const pending = client.im("sync", { uid: account.uid });
  await client.logout();
  complete(Response.json({ joined: true, messages: ["private"] }));
  assert.deepEqual(await pending, { error: "unauthorized" });
});

test("captureDevAccountConfiguration validates loopback dev overrides and always strips env vars", () => {
  const secret = "d".repeat(43);
  const envPackaged = { FB_ACCOUNT_DEV_ORIGIN: "http://127.0.0.1:29083", FB_ACCOUNT_DEV_CONFIRM_SECRET: secret };
  assert.equal(captureDevAccountConfiguration({ isPackaged: true, isDev: true, environment: envPackaged }), undefined);
  assert.equal(envPackaged.FB_ACCOUNT_DEV_ORIGIN, undefined);
  assert.equal(envPackaged.FB_ACCOUNT_DEV_CONFIRM_SECRET, undefined);

  const envProd = { FB_ACCOUNT_DEV_ORIGIN: "http://127.0.0.1:29083", FB_ACCOUNT_DEV_CONFIRM_SECRET: secret };
  assert.equal(captureDevAccountConfiguration({ isPackaged: false, isDev: false, environment: envProd }), undefined);
  assert.equal(envProd.FB_ACCOUNT_DEV_ORIGIN, undefined);
  assert.equal(envProd.FB_ACCOUNT_DEV_CONFIRM_SECRET, undefined);

  for (const origin of [
    "https://fb.okrd.cn",
    "http://localhost:29083",
    "http://0.0.0.0:29083",
    "http://127.0.0.1:29083/extra",
    "http://127.0.0.1:29083?a=1",
    "http://127.0.0.1",
    "https://127.0.0.1:29083"
  ]) {
    const env = { FB_ACCOUNT_DEV_ORIGIN: origin, FB_ACCOUNT_DEV_CONFIRM_SECRET: secret };
    assert.equal(captureDevAccountConfiguration({ isPackaged: false, isDev: true, environment: env }), undefined, origin);
    assert.equal(env.FB_ACCOUNT_DEV_ORIGIN, undefined);
    assert.equal(env.FB_ACCOUNT_DEV_CONFIRM_SECRET, undefined);
  }

  for (const badSecret of ["", "short", "bad secret with spaces " + "x".repeat(20)]) {
    const env = { FB_ACCOUNT_DEV_ORIGIN: "http://127.0.0.1:29083", FB_ACCOUNT_DEV_CONFIRM_SECRET: badSecret };
    assert.equal(captureDevAccountConfiguration({ isPackaged: false, isDev: true, environment: env }), undefined);
    assert.equal(env.FB_ACCOUNT_DEV_ORIGIN, undefined);
    assert.equal(env.FB_ACCOUNT_DEV_CONFIRM_SECRET, undefined);
  }

  const validEnv = { FB_ACCOUNT_DEV_ORIGIN: "http://127.0.0.1:29083/", FB_ACCOUNT_DEV_CONFIRM_SECRET: secret };
  const captured = captureDevAccountConfiguration({ isPackaged: false, isDev: true, environment: validEnv });
  assert.deepEqual(captured, { origin: "http://127.0.0.1:29083", confirmSecret: secret });
  assert.equal(validEnv.FB_ACCOUNT_DEV_ORIGIN, undefined);
  assert.equal(validEnv.FB_ACCOUNT_DEV_CONFIRM_SECRET, undefined);
});

test("DesktopAccount supports captured dev override and ignores forged dev config objects", async () => {
  const secret = "c".repeat(43);
  const devOrigin = "http://127.0.0.1:29083";
  const dev = captureDevAccountConfiguration({
    isPackaged: false,
    isDev: true,
    environment: { FB_ACCOUNT_DEV_ORIGIN: devOrigin, FB_ACCOUNT_DEV_CONFIRM_SECRET: secret }
  });
  assert.ok(dev);

  const calls = [];
  let stored = "";
  const client = new DesktopAccount({
    dev,
    storage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from("wrapped:" + s),
      decryptString: (s) => s.toString().slice(8)
    },
    read: () => stored,
    write: (next) => { stored = next; },
    async fetch(url, init) {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url === devOrigin + "/v1/account/start") {
        return Response.json({ token, scan, expiresAt: new Date(Date.now() + 100000).toISOString() });
      }
      if (url === devOrigin + "/__dev/account/confirm") {
        assert.equal(init.headers["X-Dev-Confirm-Secret"], secret);
        assert.deepEqual(JSON.parse(init.body), { scan, persona: "admin" });
        return new Response(null, { status: 204 });
      }
      if (url === devOrigin + "/v1/account/me") {
        return Response.json(account);
      }
      if (url === devOrigin + "/v1/im/sync") {
        return Response.json({ joined: false });
      }
      if (url === devOrigin + "/v1/im/momentPeek") {
        return Response.json({ peeks: 3 });
      }
      throw new Error("Unexpected URL: " + url);
    }
  });

  const qr = await client.start();
  assert.equal(qr.qrPayload, devOrigin + "/pair/v1?login=" + scan);
  assert.deepEqual(qr.devPersonas, DEV_ACCOUNT_PERSONAS);
  assert.ok(!JSON.stringify(qr).includes(token));
  assert.ok(!JSON.stringify(qr).includes(secret));
  assert.equal(await client.devConfirm("admin"), true);
  assert.deepEqual(await client.poll(), account);
  assert.deepEqual(await client.im("sync", { uid: account.uid }), { joined: false });
  assert.deepEqual(await client.im("momentPeek", { uid: account.uid, id: 1 }), { peeks: 3 });
  assert.deepEqual(calls.map((c) => c.url), [
    devOrigin + "/v1/account/start",
    devOrigin + "/__dev/account/confirm",
    devOrigin + "/v1/account/me",
    devOrigin + "/v1/im/sync",
    devOrigin + "/v1/im/momentPeek"
  ]);

  // Forged plain object must be ignored completely.
  const forgedCalls = [];
  const forged = new DesktopAccount({
    dev: { origin: devOrigin, confirmSecret: secret },
    storage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s),
      decryptString: (s) => s.toString()
    },
    read: () => "",
    write: () => {},
    async fetch(url) {
      forgedCalls.push(url);
      return Response.json({ token, scan, expiresAt: new Date(Date.now() + 100000).toISOString() });
    }
  });
  const forgedQr = await forged.start();
  assert.equal(forgedQr.qrPayload, "https://fb.okrd.cn/pair/v1?login=" + scan);
  assert.equal(forgedQr.devPersonas, undefined);
  assert.deepEqual(forgedCalls, ["https://fb.okrd.cn/v1/account/start"]);
  await assert.rejects(forged.devConfirm("admin"), /unavailable/);
});

test("isPrivateAccountSettingKey protects both production and dev session keys", () => {
  assert.equal(isPrivateAccountSettingKey(ACCOUNT_SESSION_KEY), true);
  assert.equal(isPrivateAccountSettingKey(ACCOUNT_DEV_SESSION_KEY), true);
  assert.equal(isPrivateAccountSettingKey(ACCOUNT_HOST_SIGNIN_OPTOUT_KEY), true);
  assert.equal(isPrivateAccountSettingKey("theme"), false);
});

test("DesktopAccount bridges paired host session automatically, respects logout opt-out, and degrades gracefully", async () => {
  let stored = "";
  let optOut = "";
  let pairedHostId = "host_pair_1";
  let hostStatus = 200;
  let hostCalls = 0;
  let logoutCalls = 0;
  const hostTokens = ["h".repeat(43), "j".repeat(43), "k".repeat(43), "m".repeat(43)];
  let nextHostToken = 0;
  let pendingResponse;
  const hostBridge = {
    pairedHostId: () => pairedHostId,
    signHostSessionRequest: () => ({
      hostId: pairedHostId,
      keyId: "key_1",
      timestamp: new Date().toISOString(),
      nonce: "nonce_test_1234567890",
      proof: "p".repeat(86)
    }),
    readOptOutHostId: () => optOut || null,
    writeOptOutHostId: (next) => { optOut = next; }
  };
  const ports = {
    storage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from("wrapped:" + s),
      decryptString: (s) => s.toString().slice(8)
    },
    read: () => stored,
    write: (next) => { stored = next; },
    hostBridge,
    async fetch(url, init) {
      if (url === "https://fb.okrd.cn/v1/account/host-session") {
        hostCalls += 1;
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        if (pendingResponse) return pendingResponse.promise;
        if (hostStatus !== 200) return new Response(null, { status: hostStatus });
        return Response.json({ token: hostTokens[nextHostToken++], ...account });
      }
      if (url === "https://fb.okrd.cn/v1/account/me") {
        return Response.json(account);
      }
      if (url === "https://fb.okrd.cn/v1/account/logout") {
        logoutCalls += 1;
        return new Response(null, { status: 204 });
      }
      if (url === "https://fb.okrd.cn/v1/im/sync") {
        assert.equal(init.headers.Authorization, "Bearer " + hostTokens[0]);
        return Response.json({ joined: false });
      }
      if (url === "https://fb.okrd.cn/v1/account/start") {
        return Response.json({ token, scan, expiresAt: new Date(Date.now() + 100000).toISOString() });
      }
      throw new Error("Unexpected URL: " + url);
    }
  };
  const client = new DesktopAccount(ports);

  // 1. Auto-exchanges paired host proof and authorizes IM.
  assert.deepEqual(await client.current(), account);
  assert.equal(hostCalls, 1);
  assert.equal(Buffer.from(stored, "base64").toString(), "wrapped:" + hostTokens[0]);
  assert.deepEqual(await client.im("sync", { uid: account.uid }), { joined: false });

  // 2. Explicit logout sets per-host opt-out so auto-refresh does not re-login.
  assert.equal(await client.logout(), true);
  assert.equal(optOut, "host_pair_1");
  assert.equal(stored, "");
  assert.equal(await client.current(), null);
  assert.equal(hostCalls, 1);

  // 3. Explicit one-click sign-in clears opt-out and signs back in.
  assert.deepEqual(await client.signInFromPairedHost(), account);
  assert.equal(optOut, "");
  assert.equal(hostCalls, 2);

  // 4. Logout again, then re-pair a new hostId -> auto-bridge works for the new host.
  await client.logout();
  assert.equal(optOut, "host_pair_1");
  pairedHostId = "host_pair_2";
  assert.deepEqual(await client.current(), account);
  assert.equal(optOut, "");
  assert.equal(hostCalls, 3);

  // 5. 404 from older Relay degrades to null and respects cooldown; active QR suppresses auto-bridge.
  await client.logout();
  pairedHostId = "host_pair_3";
  hostStatus = 404;
  assert.equal(await client.current(), null);
  assert.equal(hostCalls, 4);
  assert.equal(await client.current(), null);
  assert.equal(hostCalls, 4);
  await assert.rejects(client.signInFromPairedHost(), /unsupported/);
  assert.equal(hostCalls, 5);
  hostStatus = 200;
  await client.start();
  pairedHostId = "host_pair_4";
  assert.equal(await client.current(), null);
  assert.equal(hostCalls, 5);
  client.cancel();

  // 6. Late in-flight host-session result after logout is discarded and revoked.
  const revokesBefore = logoutCalls;
  pendingResponse = Promise.withResolvers();
  const inFlight = client.current();
  await client.logout();
  pendingResponse.resolve(Response.json({ token: hostTokens[3], ...account }));
  pendingResponse = undefined;
  assert.equal(await inFlight, null);
  await Promise.resolve();
  assert.equal(stored, "");
  assert.ok(logoutCalls > revokesBefore);
});

test("DesktopAccount fetches IM images via binary GET with ETag caching, fallback, and logout cleanup", async () => {
  const { client, ports } = fixture();
  await client.start();
  await client.poll();

  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  const expectedDataUrl = "data:image/jpeg;base64," + jpegBytes.toString("base64");
  const seen = [];
  let mode = "ok";
  const accountFetch = ports.fetch;
  ports.fetch = async (url, init) => {
    if (url.includes("/v1/account/")) return accountFetch(url, init);
    seen.push({ url, method: init.method, headers: init.headers });
    if (url.endsWith("/v1/im/media/moment/7")) {
      if (mode === "ok") {
        return new Response(jpegBytes, { status: 200, headers: { "Content-Type": "image/jpeg", ETag: '"etag-7"' } });
      }
      if (mode === "304") {
        assert.equal(init.headers["If-None-Match"], '"etag-7"');
        return new Response(null, { status: 304, headers: { ETag: '"etag-7"' } });
      }
      if (mode === "missing-json") {
        return Response.json({ error: "missing" }, { status: 404 });
      }
      if (mode === "legacy-404") {
        return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
      }
    }
    if (url.endsWith("/v1/im/momentImage") && init.method === "POST") {
      return Response.json({ image: expectedDataUrl });
    }
    if (url.endsWith("/v1/im/media/evidence/3")) {
      return new Response(jpegBytes, { status: 200, headers: { "Content-Type": "image/jpeg", ETag: '"ev-3"' } });
    }
    throw new Error("Unexpected call: " + init.method + " " + url);
  };

  assert.deepEqual(await client.im("momentImage", { uid: account.uid, id: 7 }), { image: expectedDataUrl });
  mode = "304";
  assert.deepEqual(await client.im("momentImage", { uid: account.uid, id: 7 }), { image: expectedDataUrl });
  mode = "missing-json";
  assert.deepEqual(await client.im("momentImage", { uid: account.uid, id: 7 }), { error: "missing" });
  mode = "legacy-404";
  assert.deepEqual(await client.im("momentImage", { uid: account.uid, id: 7 }), { image: expectedDataUrl });
  assert.deepEqual(await client.im("evidence", { uid: account.uid, id: 3 }), { image: expectedDataUrl });

  await client.logout();
  await client.start();
  await client.poll();
  mode = "ok";
  await client.im("momentImage", { uid: account.uid, id: 7 });
  assert.equal(seen.at(-1).headers["If-None-Match"], undefined);
  assert.deepEqual(seen.map((s) => `${s.method} ${new URL(s.url).pathname}`), [
    "GET /v1/im/media/moment/7",
    "GET /v1/im/media/moment/7",
    "GET /v1/im/media/moment/7",
    "GET /v1/im/media/moment/7",
    "POST /v1/im/momentImage",
    "GET /v1/im/media/evidence/3",
    "GET /v1/im/media/moment/7"
  ]);
});
