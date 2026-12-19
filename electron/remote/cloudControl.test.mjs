import assert from "node:assert/strict";
import test from "node:test";

import { CloudRemoteControl, resolveDefaultDisplayName } from "../../dist-electron/remote/cloudControl.js";
import { RemotePairingError } from "../../dist-electron/remote/pairing.js";

class MemoryStorage {
  isEncryptionAvailable() { return true; }
  encryptString(value) { return Buffer.from(value); }
  decryptString(value) { return value.toString(); }
}

function createControl(options = {}) {
  const values = new Map();
  const timers = new Set();
  let credentials;
  let now = Date.parse("2026-09-01T10:00:00.000Z");
  const store = {
    load: () => credentials,
    save: value => { credentials = value; },
    clear: () => { credentials = undefined; }
  };
  const dependencies = {
    storage: new MemoryStorage(),
    credentialStore: store,
    getSetting: key => values.get(key) ?? null,
    setSetting: (key, value) => values.set(key, value),
    defaultDisplayName: () => "FreeBuddy desktop",
    now: () => now,
    schedule: (callback, delay) => {
      const timer = { callback, due: now + delay };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    postStart: async () => ({
      pairingId: "pair_test_001",
      displayCode: "AB12CD34",
      expiresAt: new Date(now + 5 * 60_000).toISOString()
    }),
    postCancel: async (_url, body) => ({ pairingId: body.pairingId, cancelled: true }),
    postOwnerProfile: async () => ({ profile: null }),
    createService: () => ({
      enabled: false,
      enablePaired() {},
      disable() {},
      reconnectNow() {}
    }),
    // No platform blocker by default; tests that care pass a recording port.
    sleepBlocker: { acquire: () => null },
    ...options
  };
  const control = new CloudRemoteControl(dependencies);
  return {
    control,
    store,
    restart: () => new CloudRemoteControl(dependencies),
    enabledSetting: () => values.get("cloudRemote.enabled.v1"),
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const next = [...timers].filter(timer => timer.due <= until).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        timers.delete(next);
        now = Math.max(now, next.due);
        next.callback();
      }
      now = until;
    },
    get now() { return now; },
    set now(value) { now = value; }
  };
}

function recordPairingConnections(options = {}) {
  const connections = [];
  const fixture = createControl({
    ...options,
    createService: () => {
      const entry = { enabled: false, resumes: 0 };
      connections.push(entry);
      return {
        get enabled() { return entry.enabled; },
        enablePaired(credentials, _storage, relay) {
          entry.credentials = credentials;
          entry.relay = relay;
          entry.enabled = true;
        },
        disable() { entry.enabled = false; },
        reconnectNow() { entry.resumes += 1; }
      };
    }
  });
  return { fixture, connections };
}

function recordSleepBlocker() {
  const blocker = { acquired: 0, released: 0, active: false };
  return {
    blocker,
    port: {
      acquire() {
        blocker.acquired += 1;
        blocker.active = true;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          blocker.released += 1;
          blocker.active = false;
        };
      }
    }
  };
}

const PAIRING_RELAY = "wss://relay.example/v1/ws/host";

test("a desktop waits for an authenticated pairing, then promotes the same live connection", async () => {
  const { fixture, connections } = recordPairingConnections();
  fixture.control.restore();
  fixture.advance(10_000);
  assert.equal(connections.length, 0);
  const material = await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");

  fixture.advance(4_000);
  assert.equal(connections.length, 1);
  const first = connections[0];
  assert.equal(first.relay.endpoint, PAIRING_RELAY);
  assert.equal(first.credentials, fixture.store.load());
  assert.equal(fixture.control.status().state, "pairing");
  assert.equal(fixture.control.status().pendingPairingId, material.pairingId);
  assert.equal(fixture.control.status().enabled, false);
  assert.notEqual(fixture.enabledSetting(), "1");
  first.relay.onStatus({ state: "unpaired", errorCode: "unauthorized", attempt: 0, recovery: "start_pairing" });
  assert.equal(first.enabled, false);
  fixture.advance(3_999);
  assert.equal(connections.length, 1);
  fixture.advance(1);
  const current = connections[1];
  assert.ok(current);

  first.relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.control.status().enabled, false);
  current.relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.control.status().state, "online");
  assert.equal(fixture.control.status().enabled, true);
  assert.equal(fixture.control.status().pendingPairingId, null);
  assert.equal(fixture.enabledSetting(), "1");
  fixture.advance(5 * 60_000);
  assert.equal(connections.length, 2);
  assert.equal(current.enabled, true);
});

test("manual connection cannot bypass pending pairing or persist enablement before auth.ok", async () => {
  const { fixture, connections } = recordPairingConnections();
  await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  assert.throws(() => fixture.control.connect(), /Wait for WeChat pairing confirmation/);
  fixture.advance(4_000);
  assert.throws(() => fixture.control.connect(), /Wait for WeChat pairing confirmation/);
  assert.equal(fixture.control.status().enabled, false);
  assert.notEqual(fixture.enabledSetting(), "1");

  fixture.control.shutdown();
  const restarted = fixture.restart();
  restarted.connect();
  const manuallyConnected = connections[1];
  manuallyConnected.relay.onStatus({ state: "authenticating", attempt: 0, recovery: "none" });
  assert.notEqual(fixture.enabledSetting(), "1");
  manuallyConnected.relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.enabledSetting(), "1");
  assert.equal(restarted.status().state, "online");
});

test("stalled upgrades and authentication each time out and retry within the QR deadline", async () => {
  const { fixture, connections } = recordPairingConnections();
  await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  fixture.advance(4_000);
  const stalledUpgrade = connections[0];
  fixture.advance(7_999);
  assert.equal(stalledUpgrade.enabled, true);
  fixture.advance(1);
  assert.equal(stalledUpgrade.enabled, false);
  fixture.advance(4_000);
  const stalledAuth = connections[1];
  stalledAuth.relay.onStatus({ state: "authenticating", attempt: 0, recovery: "none" });
  fixture.advance(8_000);
  assert.equal(stalledAuth.enabled, false);
  assert.equal(fixture.control.status().state, "pairing");
  assert.notEqual(fixture.enabledSetting(), "1");
  fixture.advance(4_000);
  assert.equal(connections.length, 3);
  stalledAuth.relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.notEqual(fixture.enabledSetting(), "1");
  connections[2].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.enabledSetting(), "1");
});

test("an auth.ok at the attempt deadline cannot promote the connection before its timeout runs", async () => {
  const { fixture, connections } = recordPairingConnections();
  const material = await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  fixture.advance(4_000);
  const expired = connections[0];

  // Advance the clock without dispatching the attempt's timer.
  fixture.now += 8_000;
  expired.relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(expired.enabled, false);
  assert.equal(fixture.control.status().state, "pairing");
  assert.equal(fixture.control.status().enabled, false);
  assert.equal(fixture.control.status().pendingPairingId, material.pairingId);
  assert.notEqual(fixture.enabledSetting(), "1");

  fixture.advance(3_999);
  assert.equal(connections.length, 1);
  fixture.advance(1);
  assert.equal(connections.length, 2);
  connections[1].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.control.status().state, "online");
  assert.equal(fixture.enabledSetting(), "1");
});

test("cancellation, disconnect and shutdown discard pending automatic connection callbacks", async () => {
  for (const stop of ["cancelPendingPairing", "disconnect", "clearLocalCredentials", "shutdown"]) {
    const { fixture, connections } = recordPairingConnections();
    await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
    fixture.advance(4_000);
    await fixture.control[stop]();
    connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
    fixture.restart().restore();
    fixture.advance(5 * 60_000);
    assert.equal(connections.length, 1, stop);
    assert.equal(connections[0].enabled, false, stop);
    assert.equal(fixture.control.status().enabled, false, stop);
    assert.notEqual(fixture.enabledSetting(), "1", stop);
  }
});

test("late Relay cancellation replies preserve explicit disconnect or shutdown", async () => {
  for (const [stop, state] of [["disconnect", "disabled"], ["shutdown", "stopped"]]) {
    for (const reply of ["confirmed", "claimed", "timeout"]) {
      let receive;
      const { fixture, connections } = recordPairingConnections({
        postCancel: (_url, body) => new Promise((resolve, reject) => {
          receive = () => {
            if (reply === "confirmed") {
              resolve({ pairingId: body.pairingId, cancelled: true });
            } else if (reply === "claimed") {
              reject(new RemotePairingError("already claimed", "conflict", 409, "cancel"));
            } else {
              reject(new RemotePairingError("request timed out"));
            }
          };
        })
      });
      await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
      fixture.advance(4_000);
      const cancelling = fixture.control.cancelPendingPairing();
      fixture.control[stop]();
      receive();
      assert.equal((await cancelling).state, state, `${stop} / ${reply}`);
      fixture.advance(30_000);
      assert.equal(connections.length, 1);
      assert.equal(fixture.control.status().state, state);
      assert.notEqual(fixture.enabledSetting(), "1");
    }
  }
});

test("an expired approval or revoked host cannot automatically come online", async () => {
  const expired = recordPairingConnections();
  await expired.fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  expired.fixture.advance(4_000);
  expired.fixture.now += 5 * 60_000 - 4_000;
  expired.connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(expired.fixture.control.status().state, "unpaired");
  assert.equal(expired.fixture.control.status().pendingPairingId, null);
  assert.notEqual(expired.fixture.enabledSetting(), "1");
  assert.equal(expired.connections[0].enabled, false);

  const revoked = recordPairingConnections();
  await revoked.fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  revoked.fixture.advance(4_000);
  revoked.connections[0].relay.onStatus({ state: "revoked", errorCode: "forbidden", attempt: 0, recovery: "re_pair" });
  revoked.fixture.advance(30_000);
  assert.equal(revoked.connections.length, 1);
  assert.equal(revoked.fixture.control.status().state, "revoked");
  assert.notEqual(revoked.fixture.enabledSetting(), "1");
});

test("cloud status switches to starting a new pairing at the expiry boundary", async () => {
  const fixture = createControl();
  await fixture.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop");

  fixture.now += 5 * 60_000 - 1;
  const valid = fixture.control.status();
  assert.equal(valid.pendingPairingId, "pair_test_001");
  assert.equal(valid.state, "pairing");
  assert.equal(valid.recovery, "complete_pairing");

  fixture.now += 1;
  const expired = fixture.control.status();
  assert.equal(expired.pendingPairingId, null);
  assert.equal(expired.state, "unpaired");
  assert.equal(expired.recovery, "start_pairing");
});

test("pending pairing expiry preserves the current Relay authentication state", async () => {
  const fixture = createControl({
    createService: () => ({
      enabled: true,
      enablePaired(_credentials, _storage, { onStatus }) {
        onStatus({ state: "authenticating", attempt: 0, recovery: "none" });
      },
      disable() {}
    })
  });
  await fixture.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop");
  fixture.control.disconnect();
  fixture.control.connect();

  fixture.now += 5 * 60_000;
  const status = fixture.control.status();
  assert.equal(status.pendingPairingId, null);
  assert.equal(status.state, "authenticating");
  assert.equal(status.recovery, "none");
});

test("concurrent pairing actions and local credential clearing cannot race a start", async () => {
  let finishStart;
  const deferred = new Promise(resolve => { finishStart = resolve; });
  const fixture = createControl({ postStart: () => deferred });
  const starting = fixture.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop");

  await assert.rejects(
    fixture.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop"),
    /Pairing start is already in progress/
  );
  await assert.rejects(fixture.control.cancelPendingPairing(), /Pairing start is already in progress/);
  assert.throws(() => fixture.control.clearLocalCredentials(), /Wait for the pairing operation to finish/);
  assert.ok(fixture.store.load(), "a rejected concurrent clear must keep the local key intact");

  finishStart({
    pairingId: "pair_test_001",
    displayCode: "AB12CD34",
    expiresAt: new Date(fixture.now + 5 * 60_000).toISOString()
  });
  await starting;
});

test("cancel releases the pairing lock when credential lookup fails", async () => {
  const fixture = createControl();
  await fixture.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop");
  const load = fixture.store.load;
  fixture.store.load = () => { throw new Error("credential store unavailable"); };
  await assert.rejects(fixture.control.cancelPendingPairing(), /credential store unavailable/);

  fixture.store.load = load;
  const status = await fixture.control.cancelPendingPairing();
  assert.equal(status.pendingPairingId, null, "a later cancel must acquire the released operation lock");
});

test("claimed pairing cleanup stays distinct from local credential deletion", async () => {
  let cancelCalls = 0;
  let serviceOptions;
  let enabled = false;
  const fixture = createControl({
    postCancel: async () => {
      cancelCalls += 1;
      throw new RemotePairingError("claimed", "conflict", 409);
    },
    createService: () => ({
      get enabled() { return enabled; },
      enablePaired(_credentials, _storage, options) {
        serviceOptions = options;
        enabled = true;
        options.onStatus({ state: "online", attempt: 0, recovery: "none" });
      },
      disable() { enabled = false; }
    })
  });
  await fixture.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop");

  await assert.rejects(fixture.control.cancelPendingPairing(), /already claimed/);
  assert.equal(cancelCalls, 1);
  assert.equal(fixture.control.status().pendingPairingId, null);
  assert.equal(fixture.control.status().state, "disconnected");

  const connected = fixture.control.connect();
  assert.equal(connected.enabled, true);
  assert.equal(fixture.control.status().pendingPairingId, null, "host authentication clears the claimed pairing handle");
  assert.ok(serviceOptions);

  const cleared = fixture.control.clearLocalCredentials();
  assert.equal(cleared.localCredentialsCleared, true);
  assert.equal(cleared.relayBinding, "unknown");
  assert.equal(cleared.status.hostId, null);
  assert.equal(cleared.status.pendingPairingId, null);
  assert.equal(cancelCalls, 1, "local key deletion must not call an administrator revoke or claim to revoke Relay state");
});

test("an already paired saved Relay offers connection with the existing host key", async () => {
  let starts = 0;
  let connectedCredentials;
  const fixture = createControl({
    postStart: async () => {
      starts += 1;
      if (starts > 1) throw new RemotePairingError("host already paired", "conflict", 409, "start");
      return {
        pairingId: "pair_test_001",
        displayCode: "AB12CD34",
        expiresAt: new Date(fixture.now + 5 * 60_000).toISOString()
      };
    },
    createService: () => ({
      enabled: true,
      enablePaired(credentials, _storage, { onStatus }) {
        connectedCredentials = credentials;
        onStatus({ state: "online", attempt: 0, recovery: "none" });
      },
      disable() {}
    })
  });
  const endpoint = "wss://relay.example/v1/ws/host";
  await fixture.control.startPairing(endpoint, "Test desktop");
  const credentials = fixture.store.load();
  const restarted = fixture.restart();

  assert.equal(await restarted.startPairing(endpoint, "Test desktop"), null);
  const status = restarted.status();
  assert.equal(status.state, "disconnected");
  assert.equal(status.recovery, "connect_paired");
  assert.equal(status.endpoint, endpoint);
  assert.equal(status.pendingPairingId, null);
  assert.equal(restarted.connect().state, "online");
  assert.equal(connectedCredentials, credentials);
});

test("refreshing a claimed code offers connection and clears the old QR", async () => {
  const fixture = createControl({
    postCancel: async () => { throw new RemotePairingError("already claimed", "conflict", 409, "cancel"); }
  });
  const endpoint = "wss://relay.example/v1/ws/host";
  const pairing = await fixture.control.startPairing(endpoint, "Test desktop");
  const credentials = fixture.store.load();
  assert.equal(fixture.control.status().pendingPairingId, pairing.pairingId);

  assert.equal(await fixture.control.startPairing(endpoint, "Test desktop"), null);
  const status = fixture.control.status();
  assert.equal(status.pendingPairingId, null);
  assert.equal(status.state, "disconnected");
  assert.equal(status.recovery, "connect_paired");
  assert.equal(fixture.store.load(), credentials);
});

test("start conflict is visible, and a cancel conflict cannot overwrite a live online state", async () => {
  const rejectedStart = createControl({
    postStart: async () => { throw new RemotePairingError("conflict", "conflict", 409, "start"); }
  });
  await assert.rejects(rejectedStart.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop"), /conflict/);
  assert.equal(rejectedStart.control.status().state, "auth_failed");
  assert.equal(rejectedStart.control.status().errorCode, "conflict");
  assert.equal(rejectedStart.control.status().pendingPairingId, null);

  let rejectCancel;
  let relayOptions;
  let enabled = false;
  const fixture = createControl({
    postCancel: () => new Promise((_resolve, reject) => { rejectCancel = reject; }),
    createService: () => ({
      get enabled() { return enabled; },
      enablePaired(_credentials, _storage, options) { enabled = true; relayOptions = options; },
      disable() { enabled = false; }
    })
  });
  await fixture.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop");
  fixture.control.disconnect();
  fixture.control.connect();
  const cancelling = fixture.control.cancelPendingPairing();
  relayOptions.onStatus({ state: "online", attempt: 0, recovery: "none" });
  rejectCancel(new RemotePairingError("claimed", "conflict", 409, "cancel"));
  await assert.rejects(cancelling, /already claimed/);
  assert.equal(fixture.control.status().enabled, true);
  assert.equal(fixture.control.status().state, "online");
  assert.equal(fixture.control.status().pendingPairingId, null);
});

test("a cancellation timeout cannot overwrite an established online state", async () => {
  let rejectCancel;
  let relayOptions;
  let enabled = false;
  const fixture = createControl({
    postCancel: () => new Promise((_resolve, reject) => { rejectCancel = reject; }),
    createService: () => ({
      get enabled() { return enabled; },
      enablePaired(_credentials, _storage, options) { enabled = true; relayOptions = options; },
      disable() { enabled = false; }
    })
  });
  await fixture.control.startPairing("wss://relay.example/v1/ws/host", "Test desktop");
  fixture.control.disconnect();
  fixture.control.connect();
  const cancelling = fixture.control.cancelPendingPairing();
  relayOptions.onStatus({ state: "online", attempt: 0, recovery: "none" });
  rejectCancel(new RemotePairingError("Relay pairing cancel timed out", undefined, undefined, "cancel"));

  await assert.rejects(cancelling, /timed out/);
  assert.equal(fixture.control.status().enabled, true);
  assert.equal(fixture.control.status().state, "online");
  assert.equal(fixture.control.status().pendingPairingId, null);
});

test("the sleep blocker follows the live connection, not the pairing flow or reconnect churn", async () => {
  const sleep = recordSleepBlocker();
  const { fixture, connections } = recordPairingConnections({ sleepBlocker: sleep.port });
  fixture.control.restore();
  assert.equal(sleep.blocker.acquired, 0, "nothing is held before pairing");

  await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  fixture.advance(4_000);
  connections[0].relay.onStatus({ state: "authenticating", attempt: 0, recovery: "none" });
  assert.equal(sleep.blocker.acquired, 0, "pairing attempts never hold: the user is at the desk");
  connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(sleep.blocker.acquired, 1, "the promoted connection holds exactly one assertion");
  assert.equal(fixture.control.status().sleepBlockerActive, true);

  const live = connections[0];
  live.relay.onStatus({ state: "backoff", attempt: 1, recovery: "retry_backoff" });
  live.relay.onStatus({ state: "connecting", attempt: 1, recovery: "retry_backoff" });
  live.relay.onStatus({ state: "authenticating", attempt: 1, recovery: "none" });
  live.relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(sleep.blocker.acquired, 1, "reconnect churn must not stack assertions");
  assert.equal(sleep.blocker.released, 0, "a network blip must not let the machine sleep");

  fixture.control.disconnect();
  assert.equal(sleep.blocker.released, 1);
  assert.equal(fixture.control.status().sleepBlockerActive, false);
  fixture.control.disconnect();
  assert.equal(sleep.blocker.released, 1, "releasing is edge-triggered");
});

test("the prevent-sleep preference defaults on, opts out explicitly and applies live", async () => {
  const sleep = recordSleepBlocker();
  const { fixture, connections } = recordPairingConnections({ sleepBlocker: sleep.port });
  assert.equal(fixture.control.status().preventSleep, true, "an absent setting means enabled");

  fixture.control.setPreventSleep(false);
  assert.equal(fixture.control.status().preventSleep, false);
  await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  fixture.advance(4_000);
  connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.control.status().state, "online");
  assert.equal(sleep.blocker.acquired, 0, "an explicit opt-out never holds while online");
  assert.equal(fixture.control.status().sleepBlockerActive, false);

  fixture.control.setPreventSleep(true);
  assert.equal(sleep.blocker.acquired, 1, "enabling while connected takes effect without a reconnect");
  assert.equal(fixture.control.status().sleepBlockerActive, true);
  fixture.control.setPreventSleep(false);
  assert.equal(sleep.blocker.released, 1, "disabling while connected releases immediately");
  assert.throws(() => fixture.control.setPreventSleep("yes"), /Invalid prevent-sleep preference/);
});

test("fail-closed states release the blocker although the service still reports enabled", async () => {
  const terminal = [
    ["revoked", "forbidden"],
    ["protocol_incompatible", "unsupported_version"],
    ["auth_failed", undefined],
    ["unpaired", "unauthorized"]
  ];
  for (const [state, errorCode] of terminal) {
    const sleep = recordSleepBlocker();
    const { fixture, connections } = recordPairingConnections({ sleepBlocker: sleep.port });
    await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
    fixture.advance(4_000);
    connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
    assert.equal(sleep.blocker.acquired, 1, state);
    connections[0].relay.onStatus({ state, errorCode, attempt: 0, recovery: "none" });
    assert.equal(fixture.control.status().state, state);
    assert.equal(fixture.control.status().enabled, true, `${state}: the service stays enabled until the user disconnects`);
    assert.equal(sleep.blocker.released, 1, `${state}: nothing reconnects without a local user action`);
    assert.equal(fixture.control.status().sleepBlockerActive, false, state);
  }

  const sleep = recordSleepBlocker();
  const { fixture, connections } = recordPairingConnections({ sleepBlocker: sleep.port });
  await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  fixture.advance(4_000);
  connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  fixture.control.shutdown();
  assert.equal(sleep.blocker.released, 1, "shutdown releases before the process exits");
  assert.equal(fixture.control.status().sleepBlockerActive, false);
});

test("a platform without powerSaveBlocker still connects and reports no active assertion", async () => {
  const { fixture, connections } = recordPairingConnections({ sleepBlocker: { acquire: () => null } });
  await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  fixture.advance(4_000);
  connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.control.status().state, "online");
  assert.equal(fixture.control.status().preventSleep, true);
  assert.equal(fixture.control.status().sleepBlockerActive, false);
  fixture.control.disconnect();
});

/** A control whose settings reads and writes can be made to fail mid-test. */
function createWithFlakyStore(sleepBlocker) {
  const values = new Map();
  const store = { failReads: false, failWrites: false, values };
  const recorded = recordPairingConnections({
    sleepBlocker,
    getSetting: key => {
      if (store.failReads) throw new Error("settings store unavailable");
      return values.get(key) ?? null;
    },
    setSetting: (key, value) => {
      if (store.failWrites) throw new Error("settings store unavailable");
      values.set(key, value);
    }
  });
  return { fixture: { ...recorded.fixture, connections: recorded.connections }, store };
}

async function bringOnline(fixture) {
  await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  fixture.advance(4_000);
  fixture.connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.control.status().sleepBlockerActive, true);
}

test("releasing the sleep blocker never depends on the settings store", async () => {
  // Relay fails closed while the store cannot be read.
  {
    const sleep = recordSleepBlocker();
    const { fixture, store } = createWithFlakyStore(sleep.port);
    await bringOnline(fixture);
    store.failReads = true;
    assert.doesNotThrow(() =>
      fixture.connections[0].relay.onStatus({ state: "revoked", errorCode: "forbidden", attempt: 0, recovery: "re_pair" })
    );
    assert.equal(sleep.blocker.released, 1, "a fail-closed state must release without reading settings");
  }

  // The user disconnects while the store cannot be read. The connection is torn down
  // and the assertion released first; only the returned status snapshot still fails
  // loudly, exactly as it did before this feature.
  {
    const sleep = recordSleepBlocker();
    const { fixture, store } = createWithFlakyStore(sleep.port);
    await bringOnline(fixture);
    store.failReads = true;
    assert.throws(() => fixture.control.disconnect(), /settings store unavailable/);
    assert.equal(sleep.blocker.released, 1, "disconnect must release before reading settings for its status snapshot");
  }

  // The user disconnects while the store cannot be read or written: the enablement
  // write also fails loudly, but only after the assertion is already gone.
  {
    const sleep = recordSleepBlocker();
    const { fixture, store } = createWithFlakyStore(sleep.port);
    await bringOnline(fixture);
    store.failReads = true;
    store.failWrites = true;
    assert.throws(() => fixture.control.disconnect(), /settings store unavailable/);
    assert.equal(sleep.blocker.released, 1, "the assertion must be released before the enablement write");
  }

  // Shutdown while the store cannot be read.
  {
    const sleep = recordSleepBlocker();
    const { fixture, store } = createWithFlakyStore(sleep.port);
    await bringOnline(fixture);
    store.failReads = true;
    assert.doesNotThrow(() => fixture.control.shutdown());
    assert.equal(sleep.blocker.released, 1, "shutdown must release without reading settings");
  }

  // While the connection is still active, an unreadable store keeps the last known
  // preference (here the untouched default) instead of dropping the assertion mid-reconnect.
  {
    const sleep = recordSleepBlocker();
    const { fixture, store } = createWithFlakyStore(sleep.port);
    await bringOnline(fixture);
    store.failReads = true;
    fixture.connections[0].relay.onStatus({ state: "backoff", attempt: 1, recovery: "retry_backoff" });
    fixture.connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
    assert.equal(sleep.blocker.released, 0, "an active connection keeps its assertion across a store read failure");
    assert.equal(sleep.blocker.acquired, 1, "and never stacks a second one");
  }
});

test("a failed settings read never overrides a preference the user explicitly turned off", async () => {
  // Opting out through the settings action is remembered even if later reads fail.
  {
    const sleep = recordSleepBlocker();
    const { fixture, store } = createWithFlakyStore(sleep.port);
    await bringOnline(fixture);
    fixture.control.setPreventSleep(false);
    assert.equal(sleep.blocker.released, 1);

    store.failReads = true;
    fixture.connections[0].relay.onStatus({ state: "backoff", attempt: 1, recovery: "retry_backoff" });
    fixture.connections[0].relay.onStatus({ state: "connecting", attempt: 1, recovery: "retry_backoff" });
    fixture.connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
    assert.equal(sleep.blocker.acquired, 1, "a reconnect must not re-acquire against the remembered opt-out");

    store.failReads = false;
    const recovered = fixture.control.status();
    assert.equal(recovered.preventSleep, false);
    assert.equal(recovered.sleepBlockerActive, false, "the switch and the indicator agree once reads recover");
  }

  // A preference learned from an earlier successful read counts the same way.
  {
    const sleep = recordSleepBlocker();
    const { fixture, store } = createWithFlakyStore(sleep.port);
    store.values.set("cloudRemote.preventSleep.v1", "0");
    assert.equal(fixture.control.status().preventSleep, false, "the status read learns the stored opt-out");
    store.failReads = true;
    await bringOnline(fixture).catch(() => {});
    store.failReads = false;
    assert.equal(fixture.control.status().state, "online");
    assert.equal(sleep.blocker.acquired, 0, "coming online with unreadable settings honours the remembered opt-out");
    assert.equal(fixture.control.status().sleepBlockerActive, false);
  }

  // The default applies only while no preference has ever been obtained.
  {
    const sleep = recordSleepBlocker();
    const { fixture, store } = createWithFlakyStore(sleep.port);
    store.failReads = true;
    await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
    fixture.advance(4_000);
    fixture.connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
    assert.equal(sleep.blocker.acquired, 1, "with nothing remembered, the default (enabled) is used");
    store.failReads = false;
    assert.equal(fixture.control.status().sleepBlockerActive, true);
  }
});

test("a system resume reconnects only the live paired connection", async () => {
  const { fixture, connections } = recordPairingConnections();
  fixture.control.handleSystemResume();
  assert.equal(connections.length, 0, "an unpaired desktop has nothing to reconnect");

  await fixture.control.startPairing(PAIRING_RELAY, "Test desktop");
  fixture.advance(4_000);
  const pairing = connections[0];
  fixture.control.handleSystemResume();
  assert.equal(pairing.resumes, 0, "a pairing attempt keeps its own service");

  pairing.relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  assert.equal(fixture.control.status().enabled, true);
  fixture.control.handleSystemResume();
  assert.equal(pairing.resumes, 1, "the promoted connection reconnects at once");

  pairing.relay.onStatus({ state: "revoked", errorCode: "forbidden", attempt: 0, recovery: "re_pair" });
  assert.equal(fixture.control.status().enabled, true);
  fixture.control.handleSystemResume();
  assert.equal(pairing.resumes, 1, "a fail-closed terminal state does not reconnect on resume");

  fixture.control.disconnect();
  fixture.control.handleSystemResume();
  assert.equal(pairing.resumes, 1, "a disconnected desktop stays disconnected");
});

test("official relay uses WeChat universal link QR while custom relay keeps freebuddy-remote QR", async () => {
  const official = createControl();
  const officialPairing = await official.control.startPairing("wss://fb.okrd.cn/v1/ws/host", "Official Mac");
  assert.match(officialPairing.qrPayload, /^https:\/\/fb\.okrd\.cn\/pair\/v1\?pairingId=pair_test_001&secret=[A-Za-z0-9_-]+$/);

  const custom = createControl();
  const customPairing = await custom.control.startPairing("wss://relay.example/v1/ws/host", "Custom Mac");
  assert.match(customPairing.qrPayload, /^freebuddy-remote:\/\/pair\/v1\?pairingId=pair_test_001&secret=[A-Za-z0-9_-]+$/);
});

test("authorized owner profile is fetched on online, cached across disconnect/restart, throttled on status poll, and cleared on credential wipe/revocation", async () => {
  let profileCalls = 0;
  let currentProfile = {
    nickname: "Alice",
    avatarDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    avatarStatus: "approved",
    updatedAt: "2026-09-01T10:00:05.000Z"
  };

  const { fixture, connections } = recordPairingConnections({
    postOwnerProfile: async (url, body, onUid) => {
      profileCalls += 1;
      assert.equal(url.toString(), "https://fb.okrd.cn/v1/hosts/owner-profile");
      assert.ok(body.hostId && body.keyId && body.proof && body.nonce && body.timestamp);
      onUid("123456789ABC");
      return { profile: currentProfile };
    }
  });

  await fixture.control.startPairing("wss://fb.okrd.cn/v1/ws/host", "Test desktop");
  assert.equal(fixture.control.status().ownerProfile, null);
  fixture.advance(4_000);
  connections[0].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(profileCalls, 1);
  assert.deepEqual(fixture.control.status().ownerProfile, currentProfile);
  assert.equal(fixture.control.status().ownerUid, "123456789ABC");

  // Throttled status polling within 15s does not re-fetch; advancing >=15s triggers refresh
  fixture.advance(5_000);
  fixture.control.status();
  assert.equal(profileCalls, 1);

  currentProfile = {
    nickname: "Alice Updated",
    avatarStatus: "pending",
    updatedAt: "2026-09-01T10:00:20.000Z"
  };
  fixture.advance(11_000);
  fixture.control.status();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(profileCalls, 2);
  assert.deepEqual(fixture.control.status().ownerProfile, currentProfile);

  // Disconnect & restart retains cached profile locally while host credentials stay paired
  fixture.control.disconnect();
  assert.deepEqual(fixture.control.status().ownerProfile, currentProfile);
  const restarted = fixture.restart();
  assert.deepEqual(restarted.status().ownerProfile, currentProfile);

  // Revoked status clears cached profile
  restarted.connect();
  connections[1].relay.onStatus({ state: "revoked", errorCode: "forbidden", attempt: 0, recovery: "re_pair" });
  assert.equal(restarted.status().ownerProfile, null);
  assert.equal(restarted.status().ownerUid, undefined);

  // Clear local credentials also clears cached profile
  restarted.disconnect();
  await restarted.startPairing("wss://fb.okrd.cn/v1/ws/host", "Test desktop 2");
  fixture.advance(4_000);
  connections[2].relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(restarted.status().ownerProfile, currentProfile);
  assert.equal(restarted.clearLocalCredentials().status.ownerProfile, null);
});

test("cloud remote persists trimmed displayName across restarts and propagates it into host status", async () => {
  const postedBodies = [];
  const statusCallbacks = [];
  const fixture = createControl({
    postStart: async (_url, body) => {
      postedBodies.push(body);
      return {
        pairingId: "pair_name_001",
        displayCode: "AB12CD34",
        expiresAt: new Date(fixture.now + 5 * 60_000).toISOString()
      };
    },
    createService: (input) => {
      statusCallbacks.push(input.status);
      const state = { enabled: false };
      return {
        get enabled() { return state.enabled; },
        enablePaired(_credentials, _storage, relay) {
          state.enabled = true;
          relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
        },
        disable() { state.enabled = false; },
        reconnectNow() {}
      };
    }
  });

  assert.equal(fixture.control.status().displayName, "FreeBuddy desktop");

  await fixture.control.startPairing("wss://fb.okrd.cn/v1/ws/host", "  mac-book-dev  ");
  assert.equal(postedBodies.length, 1);
  assert.equal(postedBodies[0].displayName, "mac-book-dev");
  assert.equal(fixture.control.status().displayName, "mac-book-dev");

  // Wait for pairing connection attempt -> live status callback receives saved displayName.
  fixture.advance(4_000);
  assert.equal(statusCallbacks.length, 1);
  assert.equal(statusCallbacks[0]().displayName, "mac-book-dev");

  // Disconnect, restart, and clear credentials all keep the configured desktop displayName.
  fixture.control.disconnect();
  assert.equal(fixture.control.status().displayName, "mac-book-dev");
  const restarted = fixture.restart();
  assert.equal(restarted.status().displayName, "mac-book-dev");
  assert.equal(restarted.clearLocalCredentials().status.displayName, "mac-book-dev");
});

test("resolveDefaultDisplayName strips .local and connect() persists updated displayName on reconnect", async () => {
  assert.equal(resolveDefaultDisplayName("Hongbins-MacBook-Pro.local"), "Hongbins-MacBook-Pro");
  assert.equal(resolveDefaultDisplayName("   my-linux-box  "), "my-linux-box");
  assert.equal(resolveDefaultDisplayName("   "), "FreeBuddy desktop");
  assert.equal(resolveDefaultDisplayName(undefined), "FreeBuddy desktop");

  const statusCallbacks = [];
  const fixture = createControl({
    defaultDisplayName: () => "Hongbins-MacBook-Pro",
    createService: (input) => {
      statusCallbacks.push(input.status);
      const state = { enabled: false };
      return {
        get enabled() { return state.enabled; },
        enablePaired(_credentials, _storage, relay) {
          state.enabled = true;
          relay.onStatus({ state: "online", attempt: 0, recovery: "none" });
        },
        disable() { state.enabled = false; },
        reconnectNow() {}
      };
    }
  });

  // Before any pairing/custom name, status() returns the cleaned hostname.
  assert.equal(fixture.control.status().displayName, "Hongbins-MacBook-Pro");

  await fixture.control.startPairing("wss://fb.okrd.cn/v1/ws/host", "Hongbins-MacBook-Pro");
  fixture.advance(4_000);
  assert.equal(statusCallbacks[0]().displayName, "Hongbins-MacBook-Pro");

  // Disconnect, rename on connect({ displayName }), and verify persistence + live callback.
  fixture.control.disconnect();
  assert.throws(() => fixture.control.connect({ displayName: "   " }), /Invalid desktop display name/);
  assert.throws(() => fixture.control.connect({ displayName: "x".repeat(121) }), /Invalid desktop display name/);

  const connected = fixture.control.connect({ displayName: "  mac-book-dev  " });
  assert.equal(connected.displayName, "mac-book-dev");
  assert.equal(statusCallbacks.length, 2);
  assert.equal(statusCallbacks[1]().displayName, "mac-book-dev");
  assert.equal(fixture.restart().status().displayName, "mac-book-dev");
});
