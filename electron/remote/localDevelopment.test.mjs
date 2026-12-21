import "../../tests/fixtures/electron-stub.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const {
  DEV_DESKTOP_REMOTE_ENDPOINT,
  DEV_DESKTOP_REMOTE_HOST_ID,
  DEV_REMOTE_CAPABILITY_APP_VERSION,
  captureDevDesktopRemoteConfiguration,
  captureRemoteDevelopmentStartupConfiguration,
  getCapturedDevRemoteAppVersion,
  isCloudRemoteActionAllowed,
  isCloudRemoteSettingsAvailable,
  isDevConversationSendEnabled,
  isDevDesktopRemoteEnabled,
  prepareDevDesktopRemoteOwner,
  resolveDevRemoteAppVersion,
  shouldMergeLoginShellVariable,
  startDevDesktopRemoteDevelopment,
  startReadOnlyRemoteDevelopment
} = await import("../../dist-electron/remote/localDevelopment.js");

let Database;
let sqliteAvailable = true;
try {
  Database = (await import("better-sqlite3")).default;
  new Database(":memory:").close();
} catch {
  sqliteAvailable = false;
}

async function makeCleanDatabase(t) {
  if (!sqliteAvailable) { t.skip("better-sqlite3 native binding unavailable"); return undefined; }
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  const { migrate, setDbForTest: setMainDb } = await import("../../dist-electron/cli/db.js");
  migrate(db);
  setMainDb(db);
  const users = await import("../../dist-electron/cli/users.js");
  users.setDbForTest(db);
  t.after(() => {
    users.setDbForTest(null);
    setMainDb(null);
    db.close();
  });
  return { db, users };
}

test("remote conversation.send requires the explicit isolated DEV and loopback gates", () => {
  const base = {
    isPackaged: false,
    readOnlyFlag: "1",
    sendFlag: "1",
    endpoint: "ws://127.0.0.1:8080/v1/ws/host"
  };
  assert.equal(isDevConversationSendEnabled(base), true);
  for (const input of [
    { ...base, isPackaged: true },
    { ...base, readOnlyFlag: undefined },
    { ...base, readOnlyFlag: "0" },
    { ...base, sendFlag: undefined },
    { ...base, sendFlag: "0" },
    { ...base, endpoint: "ws://relay.example/v1/ws/host" },
    { ...base, endpoint: "wss://127.0.0.1/v1/ws/host" },
    { ...base, endpoint: "ws://localhost:8080/v1/ws/host" }
  ]) assert.equal(isDevConversationSendEnabled(input), false);
});

test("read-only remote development cannot start from a packaged app", () => {
  const startup = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: false,
    environment: {
      FB_REMOTE_READONLY_DEV: "1",
      FB_REMOTE_DEV_ENDPOINT: "ws://127.0.0.1:8080/v1/ws/host",
      FB_REMOTE_DEV_HOST_TOKEN: "test-host-token",
      FB_REMOTE_DEV_HOST_ID: "host_packaged_test"
    }
  });
  assert.equal(startup.readOnly?.hostToken, "test-host-token");
  assert.equal(startReadOnlyRemoteDevelopment({ isPackaged: true, configuration: startup.readOnly }), undefined);
});

test("normal DEV desktop mode is pinned to its explicit loopback Relay identity", () => {
  assert.equal(DEV_DESKTOP_REMOTE_HOST_ID, "host_dev_desktop");
  assert.equal(DEV_DESKTOP_REMOTE_ENDPOINT, "ws://127.0.0.1:29082/v1/ws/host");
  const valid = {
    isPackaged: false,
    isDev: true,
    desktopFlag: "1",
    readOnlyFlag: undefined,
    hostToken: "ephemeral-host-token"
  };
  assert.equal(isDevDesktopRemoteEnabled(valid), true);
  for (const input of [
    { ...valid, isPackaged: true },
    { ...valid, isDev: false },
    { ...valid, desktopFlag: undefined },
    { ...valid, readOnlyFlag: "1" },
    { ...valid, hostToken: undefined }
  ]) assert.equal(isDevDesktopRemoteEnabled(input), false);
  assert.equal(isCloudRemoteSettingsAvailable(true), false);
  assert.equal(isCloudRemoteSettingsAvailable(false), true);
  assert.equal(isCloudRemoteActionAllowed({ devDesktopRemoteEnabled: false, appShutdownStarted: true }), false);
  assert.equal(isCloudRemoteActionAllowed({ devDesktopRemoteEnabled: true, appShutdownStarted: false }), false);
  assert.equal(isCloudRemoteActionAllowed({ devDesktopRemoteEnabled: false, appShutdownStarted: false }), true);
});

test("DEV desktop startup captures one configuration and refuses start after shutdown begins", () => {
  const configuration = captureDevDesktopRemoteConfiguration({
    isPackaged: false,
    isDev: true,
    desktopFlag: "1",
    readOnlyFlag: undefined,
    hostToken: "captured-temporary-token"
  });
  assert.deepEqual(configuration, { hostToken: "captured-temporary-token" });
  assert.equal(Object.isFrozen(configuration), true);
  assert.equal(startDevDesktopRemoteDevelopment({
    configuration: Object.freeze({ hostToken: "uncaptured-token" })
  }), undefined);
  assert.equal(startDevDesktopRemoteDevelopment({
    configuration,
    isShuttingDown: () => true
  }), undefined);
});

test("DEV desktop token is stripped before login-shell env merging", () => {
  const environment = {
    FB_REMOTE_DEV_DESKTOP: "1",
    FB_REMOTE_READONLY_DEV: undefined,
    FB_REMOTE_DEV_HOST_TOKEN: "temporary-host-token"
  };
  const startup = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: true,
    environment
  });
  const configuration = startup.devDesktop;
  assert.equal(configuration?.hostToken, "temporary-host-token");
  assert.equal(environment.FB_REMOTE_DEV_HOST_TOKEN, undefined);
  assert.equal(shouldMergeLoginShellVariable("FB_REMOTE_DEV_HOST_TOKEN"), false);
  assert.equal(shouldMergeLoginShellVariable("FB_ACCOUNT_DEV_ORIGIN"), false);
  assert.equal(shouldMergeLoginShellVariable("FB_ACCOUNT_DEV_CONFIRM_SECRET"), false);
  assert.equal(shouldMergeLoginShellVariable("PATH"), true);

  const conflicting = {
    FB_REMOTE_DEV_DESKTOP: "1",
    FB_REMOTE_READONLY_DEV: "1",
    FB_REMOTE_DEV_HOST_TOKEN: "unused-host-token"
  };
  const conflictingStartup = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: true,
    environment: conflicting
  });
  assert.equal(conflictingStartup.devDesktop, undefined);
  assert.equal(conflictingStartup.devDesktopRequested, true);
  assert.equal(conflictingStartup.readOnly, undefined);
  assert.equal(conflicting.FB_REMOTE_DEV_HOST_TOKEN, undefined);
});

test("login-shell-only read-only settings cannot create a startup configuration", () => {
  const environment = { FB_REMOTE_DEV_HOST_TOKEN: "shell-only-token" };
  const startup = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: false,
    environment
  });
  assert.equal(startup.readOnlyRequested, false);
  assert.equal(startup.readOnly, undefined);
  assert.equal(environment.FB_REMOTE_DEV_HOST_TOKEN, undefined);

  // Later shell values cannot change the configuration passed to the helper.
  environment.FB_REMOTE_READONLY_DEV = "1";
  environment.FB_REMOTE_DEV_ENDPOINT = "ws://127.0.0.1:8080/v1/ws/host";
  environment.FB_REMOTE_DEV_HOST_ID = "host_shell_only";
  assert.equal(startup.readOnly, undefined);
  assert.equal(startReadOnlyRemoteDevelopment({
    isPackaged: false,
    configuration: startup.readOnly
  }), undefined);
});

test("DEV desktop bootstrap adopts ownerless legacy conversations in a clean database", async t => {
  const fixture = await makeCleanDatabase(t);
  if (!fixture) return;
  const { db } = fixture;
  const { createConversation, getConversation } = await import("../../dist-electron/cli/conversations.js");
  createConversation({
    id: "conv_legacy_ownerless", title: "Legacy conversation", agentId: "agent_local",
    agentName: "Local Agent", adapter: "codex", cwd: process.cwd(), ownerId: null
  });

  const output = [];
  const originalLog = console.log;
  let owner;
  console.log = (...args) => output.push(args.join(" "));
  try { owner = prepareDevDesktopRemoteOwner(true); }
  finally { console.log = originalLog; }

  assert.equal(owner?.isOwner, true);
  assert.equal(owner?.disabled, false);
  assert.deepEqual(fixture.users.listUsers().map(user => user.id), [owner.id]);
  assert.equal(getConversation("conv_legacy_ownerless")?.ownerId, owner.id);
  assert.deepEqual(output, [], "generated owner password must not be printed");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM remote_users WHERE is_owner = 1").get().count, 1);
});

test("DEV desktop bootstrap preserves an existing owner and explicit conversation ownership", async t => {
  const fixture = await makeCleanDatabase(t);
  if (!fixture) return;
  const { createConversation, getConversation } = await import("../../dist-electron/cli/conversations.js");
  const { user: owner } = fixture.users.createUser({ username: "owner_existing", isOwner: true });
  const { user: member } = fixture.users.createUser({ username: "member_existing", isOwner: false });
  createConversation({
    id: "conv_ownerless_existing", title: "Legacy conversation", agentId: "agent_local",
    agentName: "Local Agent", adapter: "codex", cwd: process.cwd(), ownerId: null
  });
  createConversation({
    id: "conv_member_owned", title: "Member conversation", agentId: "agent_local",
    agentName: "Local Agent", adapter: "codex", cwd: process.cwd(), ownerId: member.id
  });

  assert.equal(prepareDevDesktopRemoteOwner(true)?.id, owner.id);
  assert.equal(fixture.users.listUsers().length, 2);
  assert.equal(getConversation("conv_ownerless_existing")?.ownerId, owner.id);
  assert.equal(getConversation("conv_member_owned")?.ownerId, member.id);
});

test("DEV desktop bootstrap does not replace a disabled owner or promote an existing member", async t => {
  const fixture = await makeCleanDatabase(t);
  if (!fixture) return;
  const { db, users } = fixture;
  const { user: disabledOwner } = users.createUser({ username: "owner_disabled", isOwner: true });
  db.prepare("UPDATE remote_users SET disabled = 1 WHERE id = ?").run(disabledOwner.id);
  const returnedDisabledOwner = prepareDevDesktopRemoteOwner(true);
  assert.equal(returnedDisabledOwner?.id, disabledOwner.id);
  assert.equal(returnedDisabledOwner?.disabled, true);
  assert.equal(users.listUsers().filter(user => user.isOwner).length, 1);

  db.prepare("DELETE FROM remote_users WHERE id = ?").run(disabledOwner.id);
  users.setDbForTest(db);
  const { user: member } = users.createUser({ username: "member_no_owner", isOwner: false });
  assert.equal(prepareDevDesktopRemoteOwner(true), undefined);
  assert.equal(users.listUsers().length, 1);
  assert.equal(users.getUserById(member.id)?.isOwner, false);
});

test("dev remote appVersion defaults to capability floor and honors explicit overrides", () => {
  assert.equal(DEV_REMOTE_CAPABILITY_APP_VERSION, "0.11.15");
  assert.equal(resolveDevRemoteAppVersion(undefined, "0.11.7"), "0.11.15");
  assert.equal(resolveDevRemoteAppVersion(undefined, "0.11.16"), "0.11.16");
  assert.equal(resolveDevRemoteAppVersion("0.11.7", "0.11.7"), "0.11.7");
  assert.equal(resolveDevRemoteAppVersion(" 0.11.8 ", "0.11.7"), "0.11.8");
});

test("captured dev startup configs keep initial appVersion across later process.env overwrites", t => {
  const originalEnvVersion = process.env.FB_APP_VERSION;
  t.after(() => {
    if (originalEnvVersion === undefined) delete process.env.FB_APP_VERSION;
    else process.env.FB_APP_VERSION = originalEnvVersion;
  });

  const devDefault = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: true,
    environment: {
      FB_REMOTE_DEV_DESKTOP: "1",
      FB_REMOTE_DEV_HOST_TOKEN: "token-default"
    }
  });
  const devDowngraded = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: true,
    environment: {
      FB_REMOTE_DEV_DESKTOP: "1",
      FB_REMOTE_DEV_HOST_TOKEN: "token-downgrade",
      FB_APP_VERSION: "0.11.7"
    }
  });
  const devUpgraded = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: true,
    environment: {
      FB_REMOTE_DEV_DESKTOP: "1",
      FB_REMOTE_DEV_HOST_TOKEN: "token-upgrade",
      FB_APP_VERSION: "0.11.8"
    }
  });
  const readOnlyDefault = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: true,
    environment: {
      FB_REMOTE_READONLY_DEV: "1",
      FB_REMOTE_DEV_ENDPOINT: "ws://127.0.0.1:8080/v1/ws/host",
      FB_REMOTE_DEV_HOST_TOKEN: "token-ro-default",
      FB_REMOTE_DEV_HOST_ID: "host_ro_default"
    }
  });
  const readOnlyDowngraded = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: true,
    environment: {
      FB_REMOTE_READONLY_DEV: "1",
      FB_REMOTE_DEV_ENDPOINT: "ws://127.0.0.1:8080/v1/ws/host",
      FB_REMOTE_DEV_HOST_TOKEN: "token-ro-downgrade",
      FB_REMOTE_DEV_HOST_ID: "host_ro_downgrade",
      FB_APP_VERSION: "0.11.7"
    }
  });
  const readOnlyUpgraded = captureRemoteDevelopmentStartupConfiguration({
    isPackaged: false,
    isDev: true,
    environment: {
      FB_REMOTE_READONLY_DEV: "1",
      FB_REMOTE_DEV_ENDPOINT: "ws://127.0.0.1:8080/v1/ws/host",
      FB_REMOTE_DEV_HOST_TOKEN: "token-ro-upgrade",
      FB_REMOTE_DEV_HOST_ID: "host_ro_upgrade",
      FB_APP_VERSION: "0.11.8"
    }
  });

  // Simulate main.ts overwriting process.env.FB_APP_VERSION = APP_VERSION ("0.11.7").
  process.env.FB_APP_VERSION = "0.11.7";

  assert.ok(devDefault.devDesktop);
  assert.ok(devDowngraded.devDesktop);
  assert.ok(devUpgraded.devDesktop);
  assert.ok(readOnlyDefault.readOnly);
  assert.ok(readOnlyDowngraded.readOnly);
  assert.ok(readOnlyUpgraded.readOnly);

  assert.equal(getCapturedDevRemoteAppVersion(devDefault.devDesktop, "0.11.7"), "0.11.15");
  assert.equal(getCapturedDevRemoteAppVersion(devDowngraded.devDesktop, "0.11.7"), "0.11.7");
  assert.equal(getCapturedDevRemoteAppVersion(devUpgraded.devDesktop, "0.11.7"), "0.11.8");

  assert.equal(getCapturedDevRemoteAppVersion(readOnlyDefault.readOnly, "0.11.7"), "0.11.15");
  assert.equal(getCapturedDevRemoteAppVersion(readOnlyDowngraded.readOnly, "0.11.7"), "0.11.7");
  assert.equal(getCapturedDevRemoteAppVersion(readOnlyUpgraded.readOnly, "0.11.7"), "0.11.8");
});
