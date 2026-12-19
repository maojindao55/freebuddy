import test from "node:test";
import assert from "node:assert/strict";
import { DesktopAccount } from "../dist-electron/account.js";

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
  assert.deepEqual(await client.im("send", { image: "a".repeat(1500001) }), { error: "invalid" });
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
