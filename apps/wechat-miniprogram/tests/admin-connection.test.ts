import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createHostTargetRegistry } from "../miniprogram/config/hostTarget";
import { createOperatorTokenSession } from "../miniprogram/services/adminSession";
import { createAdminConnection } from "../miniprogram/services/adminConnection";
import type { EventFrame, SnapshotFrame } from "../miniprogram/protocol/remote.generated";

import {
  ISOTIME,
  adminAuthOkFrame,
  createManualScheduler,
  createSocketHub,
  createTestIdFactory,
  errorFrame,
  eventFrame,
  framesOfMethod,
  requestErrorFrame,
  rpcFailureFrame,
  rpcResponseFrame,
  snapshotFrame,
  snapshotPayload,
  type SocketHub
} from "./helpers/fakeTransport";

const TOKEN = "local-dev-token";
const HOST_ID = "host-1";
const URL = "ws://127.0.0.1:8080/v1/ws/admin";

interface Harness {
  connection: ReturnType<typeof createAdminConnection>;
  hub: SocketHub;
  advance(ms: number): void;
}

function harness(lockHostId = false): Harness {
  const hub = createSocketHub();
  const scheduler = createManualScheduler();
  const hostTarget = createHostTargetRegistry();
  if (lockHostId) hostTarget.setHostId(HOST_ID);
  const connection = createAdminConnection({
    adminSocketUrl: URL,
    clientVersion: "0.0.0",
    createSocket: (url) => hub.createSocket(url),
    scheduler,
    isoNow: () => ISOTIME,
    nextId: createTestIdFactory(),
    random: () => 0.5,
    tokenSession: createOperatorTokenSession(),
    hostTarget,
    lockHostId
  });
  return { connection, hub, advance: (ms) => scheduler.advance(ms) };
}

describe("fixed development desktop baseline", () => {
  async function beginWithOfflineHost(h: Harness): Promise<void> {
    h.connection.setToken(TOKEN);
    h.connection.connect("test");
    h.hub.last().fireOpen();
    h.hub.deliver(adminAuthOkFrame());
    const [request] = framesOfMethod(h.hub.last(), "sync.snapshot");
    assert.ok(request);
    h.hub.deliver(requestErrorFrame(request.id as string, "host_offline", HOST_ID));
    await new Promise(resolve => setImmediate(resolve));
  }

  test("retries only the snapshot after host startup, then stops once it has a baseline", async () => {
    const h = harness(true);
    await beginWithOfflineHost(h);
    h.advance(249);
    assert.equal(framesOfMethod(h.hub.last(), "sync.snapshot").length, 1);
    h.advance(1);
    const snapshots = framesOfMethod(h.hub.last(), "sync.snapshot");
    assert.equal(snapshots.length, 2);
    h.hub.deliver(rpcResponseFrame(HOST_ID, snapshots[1].id as string, snapshotPayload(HOST_ID, 0)));
    await new Promise(resolve => setImmediate(resolve));
    h.advance(7_000);
    assert.equal(h.connection.resume.state(HOST_ID).materialized, true);
    assert.equal(framesOfMethod(h.hub.last(), "sync.snapshot").length, 2);
    assert.equal(framesOfMethod(h.hub.last(), "conversation.send").length, 0);
  });

  test("backgrounding cancels the scheduled development snapshot retry", async () => {
    const h = harness(true);
    await beginWithOfflineHost(h);
    h.connection.notifyBackground();
    h.advance(250);
    assert.equal(framesOfMethod(h.hub.last(), "sync.snapshot").length, 1);
  });

  test("paired non-locked hosts retry baseline snapshot on host_offline and stop once materialized", async () => {
    const h = harness(false);
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    h.connection.connect("test");
    h.hub.last().fireOpen();
    h.hub.deliver(adminAuthOkFrame());

    const [first] = framesOfMethod(h.hub.last(), "sync.snapshot");
    assert.ok(first);
    h.hub.deliver(requestErrorFrame(first.id as string, "host_offline", HOST_ID));
    await new Promise(resolve => setImmediate(resolve));

    h.advance(249);
    assert.equal(framesOfMethod(h.hub.last(), "sync.snapshot").length, 1);
    h.advance(1);
    const afterFirstRetry = framesOfMethod(h.hub.last(), "sync.snapshot");
    assert.equal(afterFirstRetry.length, 2);

    h.hub.deliver(requestErrorFrame(afterFirstRetry[1].id as string, "host_offline", HOST_ID));
    await new Promise(resolve => setImmediate(resolve));
    h.advance(500);
    const afterSecondRetry = framesOfMethod(h.hub.last(), "sync.snapshot");
    assert.equal(afterSecondRetry.length, 3);

    h.hub.deliver(rpcResponseFrame(HOST_ID, afterSecondRetry[2].id as string, snapshotPayload(HOST_ID, 0)));
    await new Promise(resolve => setImmediate(resolve));
    h.advance(20_000);
    assert.equal(h.connection.resume.state(HOST_ID).materialized, true);
    assert.equal(framesOfMethod(h.hub.last(), "sync.snapshot").length, 3);
  });

  test("noteHostJustPaired tracks waiting state across retries and clears on snapshot, exhaustion, non-offline error, switch or signOut", async () => {
    // 1. Clears when snapshot succeeds during retry window.
    const h = harness(false);
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    h.connection.noteHostJustPaired(HOST_ID);
    assert.equal(h.connection.isAwaitingPairedHost(HOST_ID), true);
    h.connection.connect("test");
    h.hub.last().fireOpen();
    h.hub.deliver(adminAuthOkFrame());
    assert.equal(h.connection.isAwaitingPairedHost(), true);

    const [req1] = framesOfMethod(h.hub.last(), "sync.snapshot");
    h.hub.deliver(requestErrorFrame(req1.id as string, "host_offline", HOST_ID));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.connection.isAwaitingPairedHost(), true);

    h.advance(250);
    const snapshots = framesOfMethod(h.hub.last(), "sync.snapshot");
    assert.equal(snapshots.length, 2);
    h.hub.deliver(rpcResponseFrame(HOST_ID, snapshots[1].id as string, snapshotPayload(HOST_ID, 0)));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.connection.isAwaitingPairedHost(), false);

    // 2. Clears on non-host_offline error and resets retry budget on explicit online connect().
    const h2 = harness(false);
    h2.connection.setToken(TOKEN);
    h2.connection.setHostId(HOST_ID);
    h2.connection.noteHostJustPaired(HOST_ID);
    h2.connection.connect("test");
    h2.hub.last().fireOpen();
    h2.hub.deliver(adminAuthOkFrame());
    const [firstReq] = framesOfMethod(h2.hub.last(), "sync.snapshot");
    h2.hub.deliver(requestErrorFrame(firstReq.id as string, "rpc_timeout", HOST_ID));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h2.connection.isAwaitingPairedHost(), false);
    h2.advance(10_000);
    assert.equal(framesOfMethod(h2.hub.last(), "sync.snapshot").length, 1);

    // Calling connect() while already online and unmaterialized requests a fresh snapshot immediately.
    h2.connection.connect("manual retry while online");
    assert.equal(framesOfMethod(h2.hub.last(), "sync.snapshot").length, 2);

    // 3. Clears on host switch, signOut, and retry exhaustion.
    const h3 = harness(false);
    h3.connection.setToken(TOKEN);
    h3.connection.setHostId(HOST_ID);
    h3.connection.noteHostJustPaired(HOST_ID);
    assert.equal(h3.connection.isAwaitingPairedHost(), true);
    h3.connection.setHostId("host-2");
    assert.equal(h3.connection.isAwaitingPairedHost(HOST_ID), false);
    assert.equal(h3.connection.isAwaitingPairedHost("host-2"), false);

    h3.connection.noteHostJustPaired("host-2");
    assert.equal(h3.connection.isAwaitingPairedHost("host-2"), true);
    h3.connection.signOut("bye");
    assert.equal(h3.connection.isAwaitingPairedHost("host-2"), false);

    const h4 = harness(false);
    h4.connection.setToken(TOKEN);
    h4.connection.setHostId(HOST_ID);
    h4.connection.noteHostJustPaired(HOST_ID);
    h4.connection.connect("test");
    h4.hub.last().fireOpen();
    h4.hub.deliver(adminAuthOkFrame());
    for (const delay of [250, 500, 1_000, 1_500, 2_000, 3_000, 3_000, 4_000]) {
      const latest = framesOfMethod(h4.hub.last(), "sync.snapshot").at(-1);
      assert.ok(latest);
      h4.hub.deliver(requestErrorFrame(latest.id as string, "host_offline", HOST_ID));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(h4.connection.isAwaitingPairedHost(), true);
      h4.advance(delay);
    }
    const finalAttempt = framesOfMethod(h4.hub.last(), "sync.snapshot").at(-1);
    assert.ok(finalAttempt);
    h4.hub.deliver(requestErrorFrame(finalAttempt.id as string, "host_offline", HOST_ID));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h4.connection.isAwaitingPairedHost(), false);
  });
});

/**
 * Brings the socket online and, when a host is configured, answers the baseline `sync.snapshot`
 * W3 requests right after `auth.ok`. These W2 assertions count *their own* requests, so the
 * baseline must not stay pending.
 */
function goOnline(h: Harness): void {
  h.connection.connect("test");
  h.hub.last().fireOpen();
  h.hub.deliver(adminAuthOkFrame());
  const hostId = h.connection.getHostId();
  if (hostId === null) {
    return;
  }
  for (const frame of framesOfMethod(h.hub.last(), "sync.snapshot")) {
    h.hub.deliver(rpcResponseFrame(hostId, frame.id as string, snapshotPayload(hostId, 0)));
  }
}

describe("credential lifecycle", () => {
  test("connecting without an accepted credential opens nothing", () => {
    const h = harness();
    h.connection.connect("test");
    assert.equal(h.hub.tasks.length, 0);
    assert.equal(h.connection.getSnapshot().status, "signedOut");
  });

  test("an impossible token is refused and does not enable a connection", () => {
    const h = harness();
    assert.equal(h.connection.setToken("has space").accepted, false);
    h.connection.connect("test");
    assert.equal(h.hub.tasks.length, 0);
    assert.equal(h.connection.hasToken(), false);
  });

  test("sign-out drops the credential so a reconnect cannot reuse it", () => {
    const h = harness();
    assert.equal(h.connection.setToken(TOKEN).accepted, true);
    goOnline(h);
    assert.equal(h.connection.getSnapshot().status, "online");

    h.connection.signOut("operator signed out");
    assert.equal(h.connection.hasToken(), false);
    assert.equal(h.connection.getSnapshot().status, "signedOut");

    h.connection.connect("reconnect after sign-out");
    assert.equal(h.hub.tasks.length, 1, "no new socket without a credential");
    assert.equal(h.connection.getSnapshot().status, "signedOut");
  });

  test("sign-out clears cached usage summary", async () => {
    const h = harness();
    assert.equal(h.connection.setToken(TOKEN).accepted, true);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    const refresh = h.connection.usage.refresh();
    const requestId = framesOfMethod(h.hub.last(), "usage.summary").at(-1)?.id as string;
    assert.ok(requestId);
    h.hub.deliver(
      rpcResponseFrame(HOST_ID, requestId, {
        fetchedAt: ISOTIME,
        providers: [
          {
            provider: "codex",
            status: "ok",
            agentIds: ["cli-codex-acp"],
            windows: [{ windowSeconds: 18_000, leftPercent: 80 }]
          }
        ]
      })
    );
    await refresh;
    assert.ok(h.connection.usage.getState().summary !== null);

    h.connection.signOut("operator signed out");
    assert.equal(h.connection.usage.getState().hostId, null);
    assert.equal(h.connection.usage.getState().summary, null);
    assert.equal(h.connection.usage.getState().unsupported, false);
  });

  test("usage refresh reads host status and retries once when required by the Relay", async () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    const refresh = h.connection.usage.refresh();
    const [initial] = framesOfMethod(h.hub.last(), "usage.summary");
    const retry = JSON.parse(requestErrorFrame(initial.id as string, "conflict", HOST_ID));
    retry.payload.retryable = true;
    h.hub.deliver(JSON.stringify(retry));
    await new Promise(resolve => setImmediate(resolve));

    const [status] = framesOfMethod(h.hub.last(), "host.status");
    assert.ok(status);
    h.hub.deliver(rpcResponseFrame(HOST_ID, status.id as string, snapshotPayload(HOST_ID, 0).host));
    await new Promise(resolve => setImmediate(resolve));

    const requests = framesOfMethod(h.hub.last(), "usage.summary");
    assert.equal(requests.length, 2);
    h.hub.deliver(requestErrorFrame(requests[1].id as string, "method_not_allowed", HOST_ID));
    await refresh;
    assert.equal(h.connection.usage.getState().unsupported, true);
    assert.equal(h.connection.getSnapshot().status, "online");
  });

  test("replacing a DEV token clears sticky forbidden so reconnect can dial", () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.connect("test");
    h.hub.last().fireOpen();
    h.hub.deliver(errorFrame("forbidden"));
    assert.equal(h.connection.getSnapshot().status, "forbidden");

    assert.equal(h.connection.setToken("replacement-dev-token").accepted, true);
    assert.equal(h.connection.getSnapshot().status, "signedOut");
    h.connection.connect("with replacement token");
    assert.equal(h.hub.tasks.length, 2);
  });
});

describe("host binding", () => {
  test("responses for another host are dropped before they can settle", async () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    const pending = h.connection.reads.hostStatus();
    const requestId = JSON.parse(h.hub.last().sent.at(-1) as string).id as string;

    h.hub.deliver(rpcResponseFrame("host-2", requestId, { online: true }));
    assert.equal(h.connection.pendingCount(), 1, "another host's answer must not resolve our request");
    h.hub.deliver(rpcResponseFrame(HOST_ID, requestId, { online: true }));

    const result = await pending;
    assert.equal(result.ok, true);
    assert.deepEqual(result.ok ? result.value : null, { online: true });
    assert.equal(h.connection.pendingCount(), 0);
  });

  test("read requests are refused while no host is configured", async () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    goOnline(h);
    const result = await h.connection.reads.listConversations();
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.error.code, "invalid_request");
    assert.match(result.ok === false ? result.error.message : "", /hostId/);
  });

  test("events from the configured host reach listeners, others do not", () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    const seenEventHosts: string[] = [];
    const seenSnapshotHosts: string[] = [];
    h.connection.onEvent((frame: EventFrame) => seenEventHosts.push(frame.hostId));
    h.connection.onSnapshot((frame: SnapshotFrame) => seenSnapshotHosts.push(frame.hostId));

    h.hub.deliver(eventFrame("host-2", "host.status.changed", 1, {}));
    h.hub.deliver(snapshotFrame("host-2", 1));
    h.hub.deliver(eventFrame(HOST_ID, "host.status.changed", 2, {}));
    h.hub.deliver(snapshotFrame(HOST_ID, 2));

    assert.deepEqual(seenEventHosts, [HOST_ID]);
    assert.deepEqual(seenSnapshotHosts, [HOST_ID]);
    assert.equal(h.connection.getSnapshot().violations, 2);
  });
});

describe("disconnect cleanup", () => {
  test("a drop fails every pending read with an unknown outcome, immediately", async () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    const first = h.connection.reads.hostStatus();
    const second = h.connection.reads.listProjects();
    assert.equal(h.connection.pendingCount(), 2);

    h.hub.last().fireClose(1006, "gone");
    assert.equal(h.connection.pendingCount(), 0, "nothing may wait for its own timeout after a drop");

    for (const settled of [await first, await second]) {
      assert.equal(settled.ok, false);
      assert.equal(settled.ok === false && settled.error.unknownOutcome, true);
      assert.equal(settled.ok === false && settled.error.retryable, true);
    }
  });

  test("a failed read keeps the server's error code", async () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    const pending = h.connection.reads.hostStatus();
    const requestId = JSON.parse(h.hub.last().sent.at(-1) as string).id as string;
    h.hub.deliver(rpcFailureFrame(HOST_ID, requestId, "host_offline"));

    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.error.code, "host_offline");
  });

  test("a Relay error frame for a pending read reaches the caller as host_offline", async () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    const pending = h.connection.reads.hostStatus();
    const requestId = JSON.parse(h.hub.last().sent.at(-1) as string).id as string;
    h.hub.deliver(requestErrorFrame(requestId, "host_offline", HOST_ID));

    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.error.code, "host_offline");
    assert.equal(h.connection.pendingCount(), 0);
    assert.equal(h.connection.getSnapshot().status, "online", "host_offline 不是连接级错误");
  });

  test("a Relay error frame for another host never settles a pending read", async () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    const pending = h.connection.reads.hostStatus();
    const requestId = JSON.parse(h.hub.last().sent.at(-1) as string).id as string;
    h.hub.deliver(requestErrorFrame(requestId, "host_offline", "host-2"));

    h.advance(15_000);
    const result = await pending;
    assert.equal(result.ok === false && result.error.code, "rpc_timeout");
    assert.equal(h.connection.pendingCount(), 0);
  });

  test("background no longer proves liveness, foreground resumes it", () => {
    const h = harness();
    h.connection.setToken(TOKEN);
    h.connection.setHostId(HOST_ID);
    goOnline(h);

    h.connection.notifyBackground();
    const sentBeforeBackground = h.hub.last().sent.length;
    h.advance(60_000);
    assert.equal(h.hub.last().sent.length, sentBeforeBackground, "no heartbeat while suspended");

    h.connection.notifyForeground();
    const ping = JSON.parse(h.hub.last().sent.at(-1) as string);
    assert.equal(ping.type, "ping");
  });
});
