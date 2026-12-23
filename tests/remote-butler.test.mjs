import "./fixtures/electron-stub.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";
import { installHostIdempotencySchema } from "@freebuddy/storage-sqlite";
import { MAX_FRAME_BYTES } from "@freebuddy/protocol/remote";

const gitConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-remote-butler-gitcfg-"));
const gitConfigPath = path.join(gitConfigDir, "gitconfig");
fs.writeFileSync(gitConfigPath, "");
after(() => fs.rmSync(gitConfigDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// Git for Windows cannot read Node's \\.\nul device path as a config file.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: gitConfigPath,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "core.autocrlf",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
  GIT_CONFIG_KEY_2: "core.fsmonitor",
  GIT_CONFIG_VALUE_2: "false"
});

const v1 = (rel) =>
  JSON.parse(fs.readFileSync(path.join(process.cwd(), "protocol/remote/v1", rel), "utf8"));
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(v1("common.schema.json"));
ajv.addSchema(v1("stream-items.schema.json"));
ajv.addSchema(v1("methods/scheduledSend.schema.json"));
const butlerSchema = v1("methods/butler.schema.json");
ajv.addSchema(butlerSchema);
const eventsSchema = v1("events.schema.json");
ajv.addSchema(eventsSchema);

const validateOverview = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.overview.result` });
const validateInboxList = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.inbox.list.result` });
const validateDispatchList = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.dispatch.list.result` });
const validateWorktreeInspect = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.worktree.inspect.result` });
const validateMemoryList = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.memory.list.result` });
const validateSessionEnsure = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.session.ensure.result` });
const validateInboxResolve = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.inbox.resolve.result` });
const validateDispatchCancel = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.dispatch.cancel.result` });
const validateWorktreeApply = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.worktree.apply.result` });
const validateWorktreeCleanup = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.worktree.cleanup.result` });
const validateMemoryUpsert = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.memory.upsert.result` });
const validateMemoryDelete = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.memory.delete.result` });
const validateSettingsSet = ajv.compile({ $ref: `${butlerSchema.$id}#/$defs/butler.settings.set.result` });
const validateButlerUpdatedEvent = ajv.compile({ $ref: `${eventsSchema.$id}#/$defs/EventPayload` });

const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
const { safeRmSync } = await import("../dist-electron/cli/remoteWorkspaces.js");
const users = await import("../dist-electron/cli/users.js");
const { AdminDispatcher } = await import("../dist-electron/remote/adminDispatcher.js");
const { SnapshotService } = await import("../dist-electron/remote/snapshotService.js");
const { createTurnWriteDispatcher } = await import("../dist-electron/remote/turnWriteDispatcher.js");
const { RemoteTurnCoordinator } = await import("../dist-electron/remote/turnCoordinator.js");
const {
  createButlerInboxItem,
  upsertButlerMemory
} = await import("../dist-electron/cli/butlerStore.js");
const {
  dispatchButlerTask,
  waitForDispatchedButlerTask,
  clearDispatchedButlerTasksForTest
} = await import("../dist-electron/cli/butlerTaskDispatcher.js");
const {
  clearConversationButlerSilentUnread,
  getConversation,
  isConversationButlerSilentUnread
} = await import("../dist-electron/cli/conversations.js");
const { clearMainWindowPresence, setMainWindowPresence } = await import("../dist-electron/uiPresence.js");
const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");
const { getSetting, setSetting } = await import("../dist-electron/cli/settings.js");
const { cliAdapterDefinitions } = await import("../dist-electron/cli/adapters.js");
const {
  projectRemoteButlerDispatchedTask,
  setRemoteButlerSettings,
  projectRemoteButlerInboxItem,
  projectRemoteButlerUpdatedEvent
} = await import("../dist-electron/remote/butlerService.js");

let sqliteAvailable = true;
try {
  new Database(":memory:").close();
} catch {
  sqliteAvailable = false;
}

function createCoordinator(owner) {
  return new RemoteTurnCoordinator({
    getOwner: () => owner,
    runAsOwner: (_id, fn) => fn(),
    requireOwnedConversation: () => undefined,
    getProject: () => undefined,
    getMembers: () => [],
    listMessages: () => [],
    appendTurnMessages: () => [],
    updateMessage: () => {},
    claimConversationSend: () => true,
    acceptConversationSend: () => {},
    releaseConversationSend: () => {},
    conversationSendEvent: () => {},
    acknowledgeConversationSend: () => {},
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: async () => {},
    loadStop: () => () => false,
    resolvePermission: () => false,
    resolveAuthentication: () => false,
    resolveWorkspaceRoots: () => [],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "codex-json", protocol: "acp", capabilities: {} })
  });
}

test("remote Butler Git isolation uses a regular config file and disables autocrlf", () => {
  assert.equal(fs.statSync(process.env.GIT_CONFIG_GLOBAL).isFile(), true);
  assert.equal(execFileSync("git", ["config", "--get", "core.autocrlf"], { encoding: "utf8" }).trim(), "false");
});

test("remote Butler projections strip local paths, redact secrets, and validate event payloads", () => {
  const projectedInbox = projectRemoteButlerInboxItem({
    id: "inbox_1",
    kind: "approval",
    status: "pending",
    title: "Inspect /Users/alice/secret-repo api_key=sk-secret-value",
    summary: "Run check on C:\\Users\\alice\\app with Bearer abcdefghijklmnopqrstuv",
    detail: "Line 1 /Users/alice/private.env\nLine 2 token=tok-secret-999",
    proposedAction: {
      type: "run_prompt",
      label: "批准并继续",
      prompt: "SECRET INTERNAL PROMPT",
      conversationId: "conv_1",
      agentId: "cli-codex-acp",
      cwd: "/Users/alice/secret-repo"
    },
    sourceKind: "butler",
    conversationId: "conv_1",
    replyConversationId: "conv_butler",
    replyMessageId: "msg_reply_1",
    dispatchId: "dispatch_1",
    createdAt: "2026-12-16T10:00:00.000Z",
    updatedAt: "2026-12-16T10:00:00.000Z"
  });

  const inboxSerialized = JSON.stringify(projectedInbox);
  assert.equal(inboxSerialized.includes("/Users/alice"), false);
  assert.equal(inboxSerialized.includes("C:\\Users\\alice"), false);
  assert.equal(inboxSerialized.includes("sk-secret-value"), false);
  assert.equal(inboxSerialized.includes("tok-secret-999"), false);
  assert.equal(inboxSerialized.includes("abcdefghijklmnopqrstuv"), false);
  assert.equal(inboxSerialized.includes("SECRET INTERNAL PROMPT"), false);
  assert.equal("cwd" in (projectedInbox.proposedAction ?? {}), false);
  assert.equal("prompt" in (projectedInbox.proposedAction ?? {}), false);

  const projectedDispatch = projectRemoteButlerDispatchedTask({
    dispatchId: "dispatch_1",
    conversationId: "conv_1",
    assistantMessageId: "msg_asst_1",
    title: "Fix /Users/alice/project",
    agentId: "cli-codex-acp",
    agentName: "Codex",
    mode: "write",
    workspaceMode: "worktree",
    cwd: "/Users/alice/worktree/dispatch_1",
    sourceCwd: "/Users/alice/project",
    gitRoot: "/Users/alice/project",
    worktreeRoot: "/Users/alice/worktree/dispatch_1",
    baseCommit: "deadbeef",
    worktreeStatus: "active",
    reportToInbox: "always",
    status: "completed",
    startedAt: "2026-12-16T10:00:00.000Z",
    endedAt: "2026-12-16T10:01:00.000Z"
  });
  const dispatchSerialized = JSON.stringify(projectedDispatch);
  assert.equal(dispatchSerialized.includes("/Users/alice"), false);
  assert.equal("cwd" in projectedDispatch, false);
  assert.equal("sourceCwd" in projectedDispatch, false);
  assert.equal("gitRoot" in projectedDispatch, false);
  assert.equal("worktreeRoot" in projectedDispatch, false);
  assert.equal("baseCommit" in projectedDispatch, false);

  const eventPayload = {
    name: "butler.updated",
    data: projectRemoteButlerUpdatedEvent("dispatch", Date.parse("2026-12-16T10:02:00.000Z"))
  };
  assert.equal(validateButlerUpdatedEvent(eventPayload), true, JSON.stringify(validateButlerUpdatedEvent.errors));
});

test("AdminDispatcher and TurnWriteDispatcher execute full remote Butler lifecycle under owner context", async (t) => {
  if (!sqliteAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-remote-butler-"));
  const tempUserData = path.join(tempRoot, "user-data");
  const repoDir = path.join(tempRoot, "repo");
  fs.mkdirSync(tempUserData, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  globalThis.__freebuddyElectronGetPath = () => tempUserData;

  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  installHostIdempotencySchema(db);
  setDbForTest(db);
  users.setDbForTest(db);

  t.after(() => {
    clearDispatchedButlerTasksForTest();
    clearMainWindowPresence();
    delete globalThis.__freebuddyElectronGetPath;
    users.setDbForTest(null);
    setDbForTest(null);
    db.close();
    safeRmSync(tempRoot);
  });

  const { user: owner } = users.createUser({
    username: "remote_butler_owner",
    password: "password123",
    isOwner: true
  });

  const hostId = "host_butler_test";
  const adminId = "admin_butler_test";
  const snapshots = new SnapshotService(
    () => ({
      hostId,
      online: true,
      appVersion: "0.11.15",
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: 0,
      pendingDecisionCount: 0,
      activeTerminalCount: 0
    }),
    () => 1
  );
  const dispatcher = new AdminDispatcher(hostId, snapshots);
  const writeDispatch = createTurnWriteDispatcher({
    database: db,
    hostId,
    authenticatedAdminId: adminId,
    coordinator: createCoordinator({ id: owner.id, username: owner.username, isOwner: true, disabled: false }),
    notifyMessagesChanged: () => {},
    notifyConversationsChanged: () => {}
  });

  const readRpc = async (method, params = {}) => {
    const res = await dispatcher.dispatch({
      v: 1,
      type: "rpc.request",
      id: `read_${Math.random().toString(36).slice(2, 8)}`,
      hostId,
      sentAt: new Date().toISOString(),
      payload: { method, params }
    });
    assert.ok(res);
    return res.payload;
  };

  let writeSeq = 0;
  const publishedEvents = [];
  const writeRpc = async (method, params = {}, idempotencyKey) => {
    writeSeq += 1;
    const key = idempotencyKey ?? `idem_butler_${String(writeSeq).padStart(16, "0")}`;
    return writeDispatch(
      {
        v: 1,
        type: "rpc.request",
        id: `write_${writeSeq}`,
        hostId,
        sentAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        idempotencyKey: key,
        payload: { method, params }
      },
      (event) => publishedEvents.push(event)
    );
  };

  // Seed one worktree dispatch, one memory, and one inbox item for owner.
  const dispatched = await runAsCaller(owner.id, () =>
    dispatchButlerTask(
      {
        title: "Worktree Remote Test",
        prompt: "Update app.ts",
        agentId: "cli-codex-acp",
        cwd: repoDir,
        workspaceMode: "worktree",
        mode: "write"
      },
      {
        runAgent: async (args, onEvent) => {
          fs.writeFileSync(path.join(args.cwd, "app.ts"), "export const v = 2;\n", "utf8");
          onEvent({ type: "items", items: [{ kind: "text", role: "assistant", content: "Updated." }] });
          onEvent({ type: "done", exitCode: 0 });
        }
      }
    )
  );
  await waitForDispatchedButlerTask(dispatched.dispatchId);

  const inboxItem = runAsCaller(owner.id, () =>
    createButlerInboxItem({
      kind: "approval",
      title: "Need signoff in /Users/alice/repo",
      summary: "Check changes with token=tok-secret",
      sourceKind: "butler",
      dispatchId: dispatched.dispatchId,
      conversationId: dispatched.conversationId,
      proposedAction: {
        type: "open_conversation",
        conversationId: dispatched.conversationId
      }
    })
  );

  runAsCaller(owner.id, () =>
    upsertButlerMemory({
      category: "preference",
      title: "Preferred Style",
      content: "Concise replies"
    })
  );

  // 1. Read RPCs + schema validation + zero local path leakage.
  const overviewRes = await readRpc("butler.overview");
  assert.equal(overviewRes.ok, true);
  assert.equal(validateOverview(overviewRes.result), true, JSON.stringify(validateOverview.errors));
  assert.deepEqual(overviewRes.result.runtime.options, cliAdapterDefinitions
    .filter(({ protocol }) => protocol === "acp")
    .map(({ id, label }) => ({ key: id, label })));
  assert.ok(Buffer.byteLength(JSON.stringify(overviewRes.result), "utf8") <= MAX_FRAME_BYTES);
  assert.equal(JSON.stringify(overviewRes.result).includes(tempRoot), false);
  assert.equal(JSON.stringify(overviewRes.result).includes("/Users/alice"), false);
  assert.equal(JSON.stringify(overviewRes.result).includes("tok-secret"), false);

  const inboxRes = await readRpc("butler.inbox.list", { status: "pending", limit: 10 });
  assert.equal(inboxRes.ok, true);
  assert.equal(validateInboxList(inboxRes.result), true, JSON.stringify(validateInboxList.errors));
  assert.equal(inboxRes.result.items.length >= 1, true);

  const dispatchRes = await readRpc("butler.dispatch.list", { status: "all", limit: 10 });
  assert.equal(dispatchRes.ok, true);
  assert.equal(validateDispatchList(dispatchRes.result), true, JSON.stringify(validateDispatchList.errors));
  assert.equal(dispatchRes.result.items[0].dispatchId, dispatched.dispatchId);
  assert.equal("worktreeRoot" in dispatchRes.result.items[0], false);

  const inspectRes = await readRpc("butler.worktree.inspect", { dispatchId: dispatched.dispatchId });
  assert.equal(inspectRes.ok, true);
  assert.equal(validateWorktreeInspect(inspectRes.result), true, JSON.stringify(validateWorktreeInspect.errors));
  assert.equal(inspectRes.result.exists, true);
  assert.equal(inspectRes.result.mainRepoClean, true);
  assert.ok(inspectRes.result.changedFiles.some((f) => f.path === "app.ts"));
  assert.equal("worktreeRoot" in inspectRes.result, false);
  assert.equal(JSON.stringify(inspectRes.result).includes(tempRoot), false);

  const missingInspectRes = await readRpc("butler.worktree.inspect", { dispatchId: "dispatch_missing" });
  assert.equal(missingInspectRes.ok, false);
  assert.equal(missingInspectRes.error.code, "not_found");

  const memListRes = await readRpc("butler.memory.list", { category: "preference", limit: 20 });
  assert.equal(memListRes.ok, true);
  assert.equal(validateMemoryList(memListRes.result), true, JSON.stringify(validateMemoryList.errors));
  assert.equal(memListRes.result.items.length, 1);

  const badParamsRes = await readRpc("butler.inbox.list", { status: "bogus" });
  assert.equal(badParamsRes.ok, false);
  assert.equal(badParamsRes.error.code, "invalid_request");

  // 2. Session ensure + idempotent replay.
  const sessionKey = "idem_butler_ensure_session_01";
  const ensureFirst = await writeRpc("butler.session.ensure", {}, sessionKey);
  assert.equal(ensureFirst.ok, true);
  assert.equal(validateSessionEnsure(ensureFirst.value), true, JSON.stringify(validateSessionEnsure.errors));
  assert.equal(ensureFirst.value.created, true);
  assert.equal(ensureFirst.value.agentId, "cli-butlerbuddy");
  assert.equal(publishedEvents.some((e) => e.name === "conversation.created"), true);

  const ensureReplay = await writeRpc("butler.session.ensure", {}, sessionKey);
  assert.deepEqual(ensureReplay, ensureFirst, "same idempotency key returns original receipt");

  const ensureReuse = await writeRpc("butler.session.ensure", {});
  assert.equal(ensureReuse.ok, true);
  assert.equal(ensureReuse.value.created, false);
  assert.equal(ensureReuse.value.conversationId, ensureFirst.value.conversationId);

  const petBindingBefore = runAsCaller(owner.id, () => getSetting("butlerbuddy.petConversationId"));
  assert.equal(petBindingBefore, ensureFirst.value.conversationId);

  const ensureNew = await writeRpc("butler.session.ensure", { createNew: true });
  assert.equal(ensureNew.ok, true);
  assert.equal(ensureNew.value.created, true);
  assert.notEqual(ensureNew.value.conversationId, ensureFirst.value.conversationId);
  assert.equal(
    runAsCaller(owner.id, () => getSetting("butlerbuddy.petConversationId")),
    petBindingBefore,
    "creating a new remote Butler conversation must not overwrite an active pet window binding"
  );

  // 3. Memory upsert / delete & settings update + validation.
  const upsertRes = await writeRpc("butler.memory.upsert", {
    category: "workflow",
    title: "PR Check",
    content: "Run typecheck and go test before PR",
    pinned: true
  });
  assert.equal(upsertRes.ok, true);
  assert.equal(validateMemoryUpsert(upsertRes.value), true, JSON.stringify(validateMemoryUpsert.errors));

  const delRes = await writeRpc("butler.memory.delete", { id: upsertRes.value.item.id });
  assert.equal(delRes.ok, true);
  assert.equal(validateMemoryDelete(delRes.value), true, JSON.stringify(validateMemoryDelete.errors));
  assert.equal(delRes.value.deleted, true);

  const settingsRes = await writeRpc("butler.settings.set", {
    replyMode: "attention_only",
    quietHoursEnabled: true,
    quietHoursStart: "22:30",
    quietHoursEnd: "07:30"
  });
  assert.equal(settingsRes.ok, true);
  assert.equal(validateSettingsSet(settingsRes.value), true, JSON.stringify(validateSettingsSet.errors));
  assert.equal(settingsRes.value.settings.replyMode, "attention_only");

  const badSettings = await writeRpc("butler.settings.set", { quietHoursStart: "99:99" });
  assert.equal(badSettings.ok, false);
  assert.equal(badSettings.error.code, "invalid_request");

  // Remote changes use the desktop persona override and leave the other personas alone.
  const overridesKey = "member.runtimeOverrides";
  setSetting(overridesKey, JSON.stringify({ "cli-onboarding-guide": "pi-acp", "cli-butlerbuddy": "codex-acp" }));
  assert.equal((await readRpc("butler.overview")).result.runtime.key, "codex-acp");
  const switchKey = "idem_butler_switch_agent_01";
  const switched = await writeRpc("butler.settings.set", { runtimeKey: "opencode-acp" }, switchKey);
  assert.equal(switched.ok, true);
  assert.equal(validateSettingsSet(switched.value), true, JSON.stringify(validateSettingsSet.errors));
  assert.equal(switched.value.runtimeKey, "opencode-acp");
  assert.deepEqual(switched.value.settings, settingsRes.value.settings);
  assert.deepEqual(JSON.parse(getSetting(overridesKey)), {
    "cli-onboarding-guide": "pi-acp", "cli-butlerbuddy": "opencode-acp"
  });
  const switchedOverview = (await readRpc("butler.overview")).result;
  assert.equal(switchedOverview.runtime.key, "opencode-acp");
  assert.equal(switchedOverview.agentId, "cli-butlerbuddy");
  assert.equal(switchedOverview.memories.length, 1);
  const switchedChat = await writeRpc("butler.session.ensure", { createNew: true });
  const created = runAsCaller(owner.id, () => getConversation(switchedChat.value.conversationId));
  assert.equal(created.agentId, "cli-butlerbuddy");
  assert.equal(created.adapter, "opencode-acp");
  assert.equal(getSetting("butlerbuddy.petConversationId"), petBindingBefore);
  const invalid = await writeRpc("butler.settings.set", { runtimeKey: "unknown-acp", replyMode: "off" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "invalid_request");
  assert.equal((await readRpc("butler.overview")).result.proactiveSettings.replyMode, "attention_only");
  const rejectedPatch = runAsCaller(owner.id, () =>
    setRemoteButlerSettings({ runtimeKey: "codex-acp", quietHoursStart: "99:99" }));
  assert.equal(rejectedPatch.ok, false);
  assert.equal((await readRpc("butler.overview")).result.runtime.key, "opencode-acp");
  await writeRpc("butler.settings.set", { runtimeKey: "codex-acp" });
  assert.deepEqual(await writeRpc("butler.settings.set", { runtimeKey: "opencode-acp" }, switchKey), switched);
  assert.equal((await readRpc("butler.overview")).result.runtime.key, "codex-acp");

  // 4. Inbox resolve + idempotency + worktree apply & cleanup.
  const resolveKey = "idem_butler_resolve_inbox_01";
  const resolveRes = await writeRpc("butler.inbox.resolve", {
    id: inboxItem.id,
    action: "approve"
  }, resolveKey);
  assert.equal(resolveRes.ok, true);
  assert.equal(validateInboxResolve(resolveRes.value), true, JSON.stringify(validateInboxResolve.errors));
  assert.equal(resolveRes.value.item?.status, "approved");

  const dupResolve = await writeRpc("butler.inbox.resolve", {
    id: inboxItem.id,
    action: "approve"
  }, resolveKey);
  assert.equal(dupResolve.ok, false);
  assert.equal(dupResolve.error.code, "duplicate_request");

  const applyRes = await writeRpc("butler.worktree.apply", {
    dispatchId: dispatched.dispatchId,
    cleanup: false
  });
  assert.equal(applyRes.ok, true);
  assert.equal(validateWorktreeApply(applyRes.value), true, JSON.stringify(validateWorktreeApply.errors));
  assert.equal(applyRes.value.worktreeStatus, "applied");
  assert.equal(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const v = 2;\n");

  const cleanupRes = await writeRpc("butler.worktree.cleanup", {
    dispatchId: dispatched.dispatchId
  });
  assert.equal(cleanupRes.ok, true);
  assert.equal(validateWorktreeCleanup(cleanupRes.value), true, JSON.stringify(validateWorktreeCleanup.errors));
  assert.equal(cleanupRes.value.worktreeStatus, "cleaned");
  assert.equal(fs.existsSync(dispatched.worktreeRoot), false);

  const cancelDoneRes = await writeRpc("butler.dispatch.cancel", {
    dispatchId: dispatched.dispatchId
  });
  assert.equal(cancelDoneRes.ok, true);
  assert.equal(validateDispatchCancel(cancelDoneRes.value), true, JSON.stringify(validateDispatchCancel.errors));

  // Verify emitted butler.updated events pass schema validation too.
  const butlerEvents = publishedEvents.filter((e) => e.name === "butler.updated");
  assert.equal(butlerEvents.length >= 4, true);
  for (const ev of butlerEvents) {
    assert.equal(validateButlerUpdatedEvent(ev), true, JSON.stringify(validateButlerUpdatedEvent.errors));
  }

  // 5. Silent Butler worker conversations stay out of remote unreadConversations until user takeover.
  assert.equal(dispatched.dispatchId.startsWith("butler-bg-"), true);
  assert.equal(isConversationButlerSilentUnread(dispatched.conversationId), true);
  assert.equal(
    setMainWindowPresence({
      workspaceView: "chat",
      settingsOpen: false,
      activeConversation: null,
      streaming: false,
      unreadCount: 2,
      unreadConversations: {
        [dispatched.conversationId]: { kind: "success", at: new Date().toISOString() },
        [ensureFirst.value.conversationId]: { kind: "message", at: new Date().toISOString() }
      },
      completedUnreadTasks: [
        {
          id: dispatched.conversationId,
          title: dispatched.title,
          result: "success",
          completedAt: new Date().toISOString()
        }
      ],
      updatedAt: new Date().toISOString()
    }),
    true
  );

  const listWhileSilent = await readRpc("conversation.list", { limit: 20 });
  assert.equal(listWhileSilent.ok, true);
  assert.equal(dispatched.conversationId in listWhileSilent.result.unreadConversations, false);
  assert.equal(ensureFirst.value.conversationId in listWhileSilent.result.unreadConversations, true);

  assert.equal(clearConversationButlerSilentUnread(dispatched.conversationId), true);
  const listAfterTakeover = await readRpc("conversation.list", { limit: 20 });
  assert.equal(listAfterTakeover.ok, true);
  assert.equal(dispatched.conversationId in listAfterTakeover.result.unreadConversations, true);
});
