import assert from "node:assert/strict";
import test from "node:test";
import fs, { mkdirSync, readFileSync, realpathSync, mkdtempSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";

import { MAX_FRAME_BYTES } from "@freebuddy/protocol/remote";
import { createReadonlyRemoteHost } from "../../dist-electron/remote/readonlyHost.js";
import { AdminDispatcher } from "../../dist-electron/remote/adminDispatcher.js";
import { projectMessageContent, SnapshotService } from "../../dist-electron/remote/snapshotService.js";
import { RemoteAttachmentService } from "../../dist-electron/remote/attachmentService.js";
import { createTurnWriteDispatcher } from "../../dist-electron/remote/turnWriteDispatcher.js";
import { appendMessage, bindConversationNotifier, bindConversationReadNotifier, createConversation } from "../../dist-electron/cli/conversations.js";
import { insertTask } from "../../dist-electron/cli/runtimeShared.js";
import { migrate, setDbForTest } from "../../dist-electron/cli/db.js";
import { createProject, listProjects } from "../../dist-electron/cli/projects.js";
import { upsertOverride } from "../../dist-electron/cli/store.js";
import { createUser } from "../../dist-electron/cli/users.js";
import { clearMainWindowPresence, getMainWindowPresence, setMainWindowPresence } from "../../dist-electron/uiPresence.js";
import { broadcastEvent, subscribeEventBroadcaster } from "../../dist-electron/eventBus.js";

const commonSchema = JSON.parse(readFileSync(path.join(process.cwd(), "protocol/remote/v1/common.schema.json"), "utf8"));
const validator = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
validator.addSchema(commonSchema);
const validateMessageSummary = validator.compile({ $ref: `${commonSchema.$id}#/$defs/MessageSummary` });
const conversationSchema = JSON.parse(readFileSync(path.join(process.cwd(), "protocol/remote/v1/methods/conversation.schema.json"), "utf8"));
validator.addSchema(conversationSchema);
const validateMessagePage = validator.compile({ $ref: `${conversationSchema.$id}#/$defs/message.list.result` });
const validateConversationPage = validator.compile({ $ref: `${conversationSchema.$id}#/$defs/conversation.list.result` });

const hostId = "host_projection";
const status = () => ({
  hostId,
  online: true,
  appVersion: "test",
  protocolVersion: 1,
  remoteEnabled: true,
  activeRunCount: 0,
  pendingDecisionCount: 0,
  activeTerminalCount: 0
});

function withStore(run) {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  try {
    const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
    const project = createProject({ name: "Projection", folders: [process.cwd()], primaryPath: process.cwd() });
    createConversation({ id: "conv_projection", title: "Projection", agentId: "agent_projection", agentName: "Agent", adapter: "codex", projectId: project.id, ownerId: user.id });
    return run({ owner: user });
  } finally {
    database.close();
    setDbForTest(null);
  }
}

function addMessage(id, role, content) {
  appendMessage({ id, conversationId: "conv_projection", role, status: "done", content });
}

function addTaskMessage(id, runId, content) {
  appendMessage({ id, conversationId: "conv_projection", role: "assistant", status: "done", content, taskId: runId });
}

test("conversation pages continue past the first hundred conversations", () => {
  withStore(({ owner }) => {
    for (let i = 0; i < 120; i++) {
      createConversation({ id: "conv_page_" + i, title: "Sample " + i, agentId: "agent_projection",
        agentName: "Agent", adapter: "codex", ownerId: owner.id });
    }
    const snapshots = new SnapshotService(status, () => 0);
    const first = snapshots.conversationPage(undefined, undefined, 50);
    assert.equal(first.nextCursor, "50");
    const second = snapshots.conversationPage(undefined, first.nextCursor, 50);
    assert.equal(second.nextCursor, "100");
    const third = snapshots.conversationPage(undefined, second.nextCursor, 50);
    assert.equal(third.nextCursor, null);
    const ids = [first, second, third].flatMap(page => page.items.map(item => item.conversationId));
    assert.equal(ids.length, 121);
    assert.equal(new Set(ids).size, 121);
  });
});

test("assistant metadata-only streams never become MessageSummary content", () => {
  const projected = projectMessageContent("assistant", JSON.stringify([
    { kind: "session", sessionId: "session_secret_should_not_show" },
    { kind: "config-options", options: [{ id: "apiKey", currentValue: "secret-value" }] },
    { kind: "usage", totalTokens: 42 },
    { kind: "thinking", content: "private chain of thought" }
  ]));
  assert.deepEqual(projected, { content: "", truncated: false });
});

test("assistant projection joins meaningful text, keeps safe error summaries, and hides tool payloads", () => {
  const projected = projectMessageContent("assistant", JSON.stringify([
    { kind: "text", role: "assistant", content: "First answer." },
    { kind: "text", role: "user", content: "must not appear" },
    { kind: "thinking", content: "must not appear" },
    { kind: "tool-result", tool: "read", content: "token=tool-secret" },
    { kind: "text", role: "assistant", content: "Second answer." },
    { kind: "error", message: "api_key=error-secret" }
  ]));
  assert.equal(projected.content, "First answer.\n\nSecond answer.\n\nError: api_key=[redacted]");
  assert.equal(projected.truncated, false);
  assert.doesNotMatch(projected.content, /must not appear|tool-secret|error-secret/);
});

test("legacy text remains readable while malformed or oversized assistant streams fail closed", () => {
  assert.deepEqual(projectMessageContent("assistant", "legacy assistant text"), { content: "legacy assistant text", truncated: false });
  assert.deepEqual(projectMessageContent("user", "legacy user text"), { content: "legacy user text", truncated: false });
  assert.deepEqual(projectMessageContent("system", "legacy system text"), { content: "legacy system text", truncated: false });
  const malformed = projectMessageContent("assistant", '[{"kind":"text","content":"token=malformed-secret"}');
  assert.equal(malformed.content, "");
  assert.equal(malformed.truncated, true);
  // Real multi-step coding turns exceed 256 KiB due to tool I/O and thinking,
  // yet still carry a normal assistant reply that must project cleanly.
  const largeValidStream = JSON.stringify([
    { kind: "thinking", content: "t".repeat(120_000) },
    { kind: "tool-result", tool: "read_file", content: "token=secret-output " + "x".repeat(260_000) },
    { kind: "text", role: "assistant", content: "已完成所有改动并验证通过。" }
  ]);
  assert.ok(Buffer.byteLength(largeValidStream) > 256 * 1024);
  assert.deepEqual(projectMessageContent("assistant", largeValidStream), {
    content: "已完成所有改动并验证通过。",
    truncated: false
  });
  const oversized = projectMessageContent("assistant", `[${"x".repeat(4 * 1024 * 1024)}]`);
  assert.deepEqual(oversized, { content: "", truncated: true });
});

test("message projection redacts bounded local references while preserving normal URLs and relative text", () => {
  const structured = projectMessageContent("assistant", JSON.stringify([
    { kind: "text", role: "assistant", content: "Open /tmp/private-token.txt, ‘/private/项目 文件/密钥.json’, and C:\\Users\\Alice Smith\\secrets\\api.key." },
    { kind: "error", message: "failed at /home/alice/project/config.json: token=error-secret" }
  ]));
  const legacyAssistant = projectMessageContent("assistant", "legacy /var/folders/a/private secret.txt and D:/Work Files/secret.txt");
  const user = projectMessageContent("user", "password=user-secret; user /tmp/user secret.txt");
  const system = projectMessageContent("system", "api_key=system-secret; system /etc/freebuddy/config.json");

  for (const projected of [structured, legacyAssistant, user, system]) {
    assert.doesNotMatch(projected.content, /private-token|项目 文件|Alice Smith|alice\/project|\/var\/folders|D:\/Work Files|\/tmp\/user|\/etc\/freebuddy|error-secret|user-secret|system-secret/);
  }
  assert.match(structured.content, /Error: failed at \[local-path\]/);
  assert.match(user.content, /password=\[redacted\]/);
  assert.match(system.content, /api_key=\[redacted\]/);

  const ordinary = "relative tmp/private-token.txt stays; https://example.test/tmp/private-token.txt stays; /api/v1 stays";
  assert.deepEqual(projectMessageContent("user", ordinary), { content: ordinary, truncated: false });
});

test("message projection redacts local paths independent of surrounding punctuation or encoding", () => {
  const examples = [
    ["file:///Users/Alice/秘密.txt", "[local-path]"],
    ["file:///Users/Alice/file_(v1).txt", "[local-path]"],
    ["（见 [App.tsx](file:///C:/Users/Alice/src/App.tsx#L10-L20)）。", "（见 [App.tsx]([local-path])）。"],
    ["([adminDispatcher.ts](file:///C:/Users/Alice/adminDispatcher.ts#L60-L107))。", "([adminDispatcher.ts]([local-path]))。"],
    ["file:///tmp/秘密.txt", "[local-path]"],
    ["全角连接：/home/用户/项目/秘密.txt；以及 /private/资料/秘密.txt。", "全角连接：[local-path]；以及 [local-path]。"],
    ["prefixC:\\Users\\Alice\\secret.txt suffix", "prefix[local-path] suffix"],
    ["before /tmp/foo-bar_(x).txt after", "before [local-path] after"],
    ["file%3A%2F%2F%2FUsers%2FAlice%2Fsecret.txt", "[local-path]"]
  ];

  for (const [example, expected] of examples) {
    const projected = projectMessageContent("user", example);
    assert.equal(projected.content, expected, `unexpected projection for ${example}`);
    assert.match(projected.content, /\[local-path\]/, example);
    assert.doesNotMatch(projected.content, /Alice|秘密|\/home\/用户|\/private\/资料|foo-bar_|secret\.txt/i, example);
  }

  assert.deepEqual(
    projectMessageContent("user", "relative C:notes.txt, tmp/秘密.txt, /api/v1, and https://example.test/tmp/秘密.txt"),
    { content: "relative C:notes.txt, tmp/秘密.txt, /api/v1, and https://example.test/tmp/秘密.txt", truncated: false }
  );
});

test("message projection redacts bounded UNC references for every projected message form", () => {
  const unc = "\\\\server\\共享 资料\\密钥_(v1).txt";
  const forwardSlashUnc = "//server/share/秘密 文件_(v1).txt";
  const assistant = projectMessageContent("assistant", JSON.stringify([
    { kind: "text", role: "assistant", content: `assistant ${unc}；` },
    { kind: "error", message: `failed at ${unc}` }
  ]));
  const user = projectMessageContent("user", `user ${unc}； ${forwardSlashUnc}。`);
  const system = projectMessageContent("system", `system ${unc}。`);

  assert.equal(assistant.content, "assistant [local-path]；\n\nError: failed at [local-path]");
  assert.equal(user.content, "user [local-path]； [local-path]。");
  assert.equal(system.content, "system [local-path]。");
  for (const projected of [assistant, user, system]) {
    assert.doesNotMatch(projected.content, /server|共享 资料|密钥_|秘密 文件|v1/);
  }
  assert.deepEqual(
    projectMessageContent("user", "https://example.test//server/share/秘密 文件_(v1).txt stays"),
    { content: "https://example.test//server/share/秘密 文件_(v1).txt stays", truncated: false }
  );
});

test("message summaries remain within the protocol 32 KiB chunk limit", () => {
  const projected = projectMessageContent("assistant", JSON.stringify([
    { kind: "text", role: "assistant", content: "你".repeat(20_000) }
  ]));
  assert.ok(Buffer.byteLength(projected.content) <= 32_768);
  assert.equal(projected.truncated, true);
  assert.doesNotMatch(projected.content, /^\[/);
});

test("message.list, SnapshotService reads, and live message.updated events share the projection", () => withStore(() => {
  const unc = "\\\\server\\share\\秘密 文件_(v1).txt";
  const stream = JSON.stringify([
    { kind: "session", sessionId: "session_hidden" },
    { kind: "text", role: "assistant", content: `remote-safe text from /tmp/private-token.txt, file%3A%2F%2F%2FUsers%2FAlice%2Fsecret.txt, and ${unc}` },
    { kind: "thinking", content: "hidden thought" }
  ]);
  addMessage("message_projection", "assistant", stream);
  const snapshots = new SnapshotService(status, () => 0);
  assert.equal(snapshots.messages("conv_projection")[0].content, "remote-safe text from [local-path], [local-path], and [local-path]");

  const host = createReadonlyRemoteHost({ hostId, status });
  const sent = [];
  const detach = host.attachEvents({ send: frame => { sent.push(frame); return true; } });
  try {
    broadcastEvent("messages://changed", { conversationId: "conv_projection" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.name, "message.updated");
    assert.equal(sent[0].payload.data.content, "remote-safe text from [local-path], [local-path], and [local-path]");
    assert.doesNotMatch(sent[0].payload.data.content, /session_hidden|hidden thought|private-token|Alice|secret\.txt|server|秘密 文件|v1/);
  } finally {
    detach();
  }
}));

test("a live update does not rescan old messages or their attachments", () => withStore(() => {
  const inspected = [];
  const host = createReadonlyRemoteHost({
    hostId, status,
    attachmentService: { projectMessageAttachments(message) { inspected.push(message.id); return []; } }
  });
  for (let i = 0; i < 100; i++) addMessage("old_" + i, "user", "history");
  addMessage("newest", "assistant", "reply");
  const sent = [];
  const detach = host.attachEvents({ send: frame => { sent.push(frame); return true; } });
  try {
    broadcastEvent("messages://changed", { conversationId: "conv_projection" });
    assert.equal(sent[0].payload.data.messageId, "newest");
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0], "newest");
  } finally {
    detach();
  }
}));

test("remote history skips oversized assistant bodies before scanning attachments and keeps the cursor", () => withStore(() => {
  addMessage("old", "user", "question");
  addMessage("large", "assistant", "图".repeat(1_500_000));
  const lengths = [];
  const snapshots = new SnapshotService(status, () => 0, Date.now, undefined, {
    projectMessageAttachments(message) { lengths.push(message.content.length); return []; }
  });
  const page = snapshots.messagePage("conv_projection", undefined, 1);
  assert.equal(page.items[0].content, "");
  assert.equal(page.items[0].truncated, true);
  assert.deepEqual(lengths, [0]);
  assert.ok(page.nextCursor);
  assert.equal(snapshots.messagePage("conv_projection", page.nextCursor, 1).items[0].messageId, "old");
}));

test("sending a follow-up never probes old files, and remote previews skip inferred network paths", (t) => withStore(() => {
  const host = createReadonlyRemoteHost({ hostId, status });
  const sent = [];
  const detach = host.attachEvents({ send: frame => { sent.push(frame); return true; } });
  const probes = [];
  // Never contact a real file server, even on Windows when the guard regresses.
  t.mock.method(fs, "realpathSync", file => {
    probes.push(file);
    throw new Error("unreachable fixture");
  });
  const content = JSON.stringify([
    { kind: "text", role: "assistant", content: "![remote](//cdn.example.invalid/game.png)" },
    { kind: "file-edit", path: "\\\\files.example.invalid\\share\\result.pdf" },
    { kind: "content-block", blockType: "resource_link", uri: "/api/attachment?path=%5C%5Cserver%5Cshare%5Cx.png" },
    { kind: "command-output", content: "//cdn.example.invalid/hero.png" },
    { kind: "file-edit", path: "/src/game.ts" },
    { kind: "file-edit", path: "/output/local.pdf" }
  ]);
  try {
    bindConversationNotifier(conversationId => broadcastEvent("messages://changed", { conversationId }));
    addMessage("previous_reply", "assistant", content);
    assert.deepEqual(probes, ["/output/local.pdf"], "only inspect supported local files");
    probes.length = 0;
    addMessage("follow_up", "user", "next");
    appendMessage({ id: "placeholder", conversationId: "conv_projection", role: "assistant", status: "running", content: "[]" });
    assert.deepEqual(sent.map(frame => frame.payload.data.messageId), ["previous_reply", "follow_up", "placeholder"]);
    assert.deepEqual(probes, [], "neither write should touch files in an earlier message");
    const page = host.snapshots.messagePage("conv_projection");
    assert.equal(page.items.length, 3);
    assert.ok(!page.items[0].attachments?.length);
    assert.deepEqual(probes, ["/output/local.pdf"]);
  } finally {
    bindConversationNotifier(null);
    detach();
  }
}));

test("repeated missing local paths are checked once per reply and can appear on the next read", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fb-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "result.pdf");
  const service = new RemoteAttachmentService({ managedDir: dir });
  const message = {
    role: "assistant",
    content: JSON.stringify(Array.from({ length: 130 }, () => ({ kind: "file-edit", path: "result.pdf" })))
  };
  let checks = 0;
  t.mock.method(fs, "realpathSync", (input, ...args) => {
    if (input === file) checks++;
    return realpathSync(input, ...args);
  });
  assert.deepEqual(service.projectMessageAttachments(message, { cwd: dir }), []);
  assert.equal(checks, 1);
  writeFileSync(file, "result");
  assert.equal(service.projectMessageAttachments(message, { cwd: dir }).length, 1);
  assert.equal(checks, 2);
});

test("message summaries preserve stored message IDs and expose the linked run ID", () => withStore(() => {
  const messageId = "r_message_fixture";
  const runId = "r_run_fixture";
  addTaskMessage(messageId, runId, JSON.stringify([{ kind: "text", role: "assistant", content: "done" }]));

  const [summary] = new SnapshotService(status, () => 0).messages("conv_projection");
  assert.equal(summary.messageId, messageId);
  assert.equal(summary.runId, runId);
  assert.equal(validateMessageSummary(summary), true, JSON.stringify(validateMessageSummary.errors));
}));

test("message.list carries the current Agent and honors the historical author's desktop icon", () => withStore(() => {
  upsertOverride({ id: "cursor-agent-acp", icon: "lobehub:Gemini" });
  appendMessage({ id: "m_cursor", conversationId: "conv_projection", role: "assistant", status: "done",
    content: "Previous response", agentId: "cli-cursor-agent-acp", agentName: "Cursor", adapter: "cursor-agent-acp" });
  addMessage("m_legacy", "assistant", "Legacy response");
  addMessage("m_user", "user", "Question");

  const snapshots = new SnapshotService(status, () => 0);
  const page = snapshots.messagePage("conv_projection");
  assert.equal(validateMessagePage(page), true, JSON.stringify(validateMessagePage.errors));
  assert.deepEqual(page.conversationAgent, { agentId: "agent_projection", name: "Agent", iconKey: "openai" });
  assert.deepEqual(page.messageAgents, {
    m_cursor: { agentId: "cli-cursor-agent-acp", name: "Cursor", iconKey: "gemini" },
    m_legacy: page.conversationAgent
  });
  upsertOverride({ id: "cursor-agent-acp", icon: "https://example.test/avatar.png" });
  assert.equal(snapshots.messagePage("conv_projection").messageAgents.m_cursor.iconKey, undefined);
}));

test("message.list preserves leading dash/underscore task IDs and omits invalid task IDs without dropping content", () => withStore(() => {
  const content = JSON.stringify([{ kind: "text", role: "assistant", content: "legacy message content" }]);
  const validLegacyFixtures = [
    ["r_message_old_dash", "-legacy-run"],
    ["r_message_old_underscore", "_legacy-run"]
  ];
  const invalidFixtures = [
    ["r_message_leading_dot", ".legacy-run"],
    ["r_message_too_long", `r${"x".repeat(128)}`],
    ["r_message_bad_format", "legacy run id"]
  ];
  for (const [messageId, taskId] of [...validLegacyFixtures, ...invalidFixtures]) {
    addTaskMessage(messageId, taskId, content);
  }
  addMessage("r_message_without_task", "assistant", content);

  const summaries = new SnapshotService(status, () => 0).messages("conv_projection");
  assert.equal(summaries.length, validLegacyFixtures.length + invalidFixtures.length + 1);
  const byId = new Map(summaries.map(summary => [summary.messageId, summary]));
  for (const summary of summaries) {
    assert.equal(validateMessageSummary(summary), true, JSON.stringify(validateMessageSummary.errors));
    assert.equal(summary.content, "legacy message content");
  }
  for (const [messageId, taskId] of validLegacyFixtures) {
    assert.equal(byId.get(messageId)?.runId, taskId);
  }
  for (const [messageId] of invalidFixtures) {
    assert.equal(Object.hasOwn(byId.get(messageId), "runId"), false);
  }
  assert.equal(Object.hasOwn(byId.get("r_message_without_task"), "runId"), false);
}));

test("SnapshotService resolves cwd-matched projectId, respects projectDetached, and AdminDispatcher pages older project conversations", async () => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  try {
    createUser({ username: "owner", password: "password123", isOwner: true });
    const projectA = createProject({ name: "Project A", folders: ["/tmp/proj-a"], primaryPath: "/tmp/proj-a" });
    const projectB = createProject({ name: "Project B", folders: ["/tmp/proj-b"], primaryPath: "/tmp/proj-b" });
    listProjects();

    createConversation({
      id: "conv_cwd_fallback",
      title: "Cwd fallback",
      agentId: "agent_projection",
      agentName: "Agent",
      adapter: "codex",
      cwd: "/tmp/proj-a"
    }, { autoAssignProject: false });
    database.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run("2026-09-02T10:00:00.000Z", "conv_cwd_fallback");

    createConversation({
      id: "conv_detached",
      title: "Detached",
      agentId: "agent_projection",
      agentName: "Agent",
      adapter: "codex",
      cwd: "/tmp/proj-a",
      metadata: { projectDetached: true }
    }, { autoAssignProject: false });
    database.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run("2026-09-02T09:00:00.000Z", "conv_detached");

    createConversation({
      id: "conv_old_a",
      title: "Older Project A",
      agentId: "agent_projection",
      agentName: "Agent",
      adapter: "codex",
      projectId: projectA.id
    });
    database.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", "conv_old_a");

    const baseMs = Date.parse("2026-09-10T00:00:00.000Z");
    const updateStmt = database.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?");
    for (let i = 0; i < 105; i += 1) {
      const id = `conv_b_${String(i).padStart(3, "0")}`;
      createConversation({
        id,
        title: `Project B ${i}`,
        agentId: "agent_projection",
        agentName: "Agent",
        adapter: "codex",
        projectId: projectB.id
      });
      updateStmt.run(new Date(baseMs + i * 1000).toISOString(), id);
    }

    setMainWindowPresence({
      workspaceView: "chat",
      settingsOpen: false,
      settingsTab: null,
      activeConversation: null,
      streaming: false,
      runningTasks: [],
      completedUnreadTasks: [],
      unreadConversations: {
        conv_cwd_fallback: { kind: "success", at: "2026-09-02T10:05:00.000Z" },
        conv_detached: { kind: "message", at: "2026-09-02T09:05:00.000Z" }
      },
      unreadCount: 2,
      updatedAt: "2026-09-02T10:05:00.000Z"
    });
    const snapshots = new SnapshotService(status, () => 0);
    assert.equal(snapshots.conversation("conv_cwd_fallback")?.projectId, projectA.id);
    assert.equal(snapshots.conversation("conv_detached")?.projectId, undefined);
    assert.equal(snapshots.conversations().some(item => item.projectId === projectA.id), false);

    const dispatcher = new AdminDispatcher(hostId, snapshots);
    const response = await dispatcher.dispatch({
      v: 1,
      type: "rpc.request",
      id: "msg_proj_a_list",
      hostId,
      sentAt: new Date().toISOString(),
      payload: {
        method: "conversation.list",
        params: { projectId: projectA.id, limit: 50 }
      }
    });
    assert.equal(response?.type, "rpc.response");
    assert.equal(response?.payload.ok, true);
    if (response?.payload.ok) {
      assert.equal(validateConversationPage(response.payload.result), true, JSON.stringify(validateConversationPage.errors));
      const ids = response.payload.result.items.map(item => item.conversationId);
      assert.deepEqual(ids, ["conv_cwd_fallback", "conv_old_a"]);
      assert.deepEqual(response.payload.result.conversationAgents, {
        conv_cwd_fallback: { agentId: "agent_projection", name: "Agent", iconKey: "openai" },
        conv_old_a: { agentId: "agent_projection", name: "Agent", iconKey: "openai" }
      });
      assert.deepEqual(response.payload.result.unreadConversations, {
        conv_cwd_fallback: { kind: "success", at: "2026-09-02T10:05:00.000Z" }
      });
    }
  } finally {
    clearMainWindowPresence();
    database.close();
    setDbForTest(null);
  }
});

test("conversation.markRead clears desktop presence, notifies desktop listeners, and replays idempotently", async () => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  try {
    createUser({ username: "owner", password: "password123", isOwner: true });
    const project = createProject({ name: "Read Sync Project", folders: [process.cwd()], primaryPath: process.cwd() });
    createConversation({
      id: "conv_mark_read_1",
      title: "Unread Conversation",
      agentId: "agent_projection",
      agentName: "Agent",
      adapter: "codex",
      projectId: project.id
    });
    createConversation({
      id: "conv_mark_read_2",
      title: "Other Unread Conversation",
      agentId: "agent_projection",
      agentName: "Agent",
      adapter: "codex",
      projectId: project.id
    });

    setMainWindowPresence({
      workspaceView: "chat",
      settingsOpen: false,
      settingsTab: null,
      activeConversation: null,
      streaming: false,
      runningTasks: [],
      completedUnreadTasks: [
        {
          id: "conv_mark_read_1",
          title: "Unread Conversation",
          result: "success",
          completedAt: "2026-09-02T10:05:00.000Z"
        }
      ],
      unreadConversations: {
        conv_mark_read_1: { kind: "success", at: "2026-09-02T10:05:00.000Z" },
        conv_mark_read_2: { kind: "message", at: "2026-09-02T09:05:00.000Z" }
      },
      unreadCount: 2,
      updatedAt: "2026-09-02T10:05:00.000Z"
    });

    const snapshots = new SnapshotService(status, () => 0);
    const dispatcher = new AdminDispatcher(hostId, snapshots);
    const readNotifications = [];
    const busEvents = [];
    bindConversationReadNotifier(id => readNotifications.push(id));
    const unsubscribeBus = subscribeEventBroadcaster((channel, payload) => {
      if (channel === "conversations://read") busEvents.push(payload);
    });
    try {
      const fixedNow = Date.parse("2026-09-02T10:06:00.000Z");
      const writeDispatcher = createTurnWriteDispatcher({
        hostId,
        authenticatedAdminId: "paired-admin:host_projection",
        coordinator: {},
        now: () => fixedNow
      });
      const markReadReq = {
        v: 1,
        type: "rpc.request",
        id: "msg_mark_read_1",
        hostId,
        sentAt: new Date(fixedNow).toISOString(),
        expiresAt: new Date(fixedNow + 30_000).toISOString(),
        idempotencyKey: "idem_mark_read_conv_000001",
        payload: {
          method: "conversation.markRead",
          params: { conversationId: "conv_mark_read_1" }
        }
      };
      const markReadResult = await writeDispatcher(markReadReq, () => {});
      assert.equal(markReadResult.ok, true);
      if (markReadResult.ok) {
        assert.deepEqual(markReadResult.value, {
          conversationId: "conv_mark_read_1",
          readAt: "2026-09-02T10:06:00.000Z"
        });
      }
      assert.deepEqual(readNotifications, ["conv_mark_read_1"]);
      assert.equal(busEvents.length, 1);
      assert.equal(busEvents[0]?.conversationId, "conv_mark_read_1");
      assert.equal(getMainWindowPresence()?.unreadCount, 1);
      assert.deepEqual(getMainWindowPresence()?.completedUnreadTasks, []);
      assert.deepEqual(getMainWindowPresence()?.unreadConversations, {
        conv_mark_read_2: { kind: "message", at: "2026-09-02T09:05:00.000Z" }
      });

      const afterReadList = await dispatcher.dispatch({
        v: 1,
        type: "rpc.request",
        id: "msg_proj_list_after_read",
        hostId,
        sentAt: new Date(fixedNow).toISOString(),
        payload: {
          method: "conversation.list",
          params: { projectId: project.id, limit: 50 }
        }
      });
      assert.equal(afterReadList?.payload.ok, true);
      if (afterReadList?.payload.ok) {
        assert.deepEqual(afterReadList.payload.result.unreadConversations, {
          conv_mark_read_2: { kind: "message", at: "2026-09-02T09:05:00.000Z" }
        });
      }

      // Same idempotency key replays cached receipt without re-notifying desktop.
      const replayed = await writeDispatcher(markReadReq, () => {});
      assert.equal(replayed.ok, true);
      assert.deepEqual(readNotifications, ["conv_mark_read_1"]);

      // Unknown conversation yields not_found.
      const missingResult = await writeDispatcher({
        ...markReadReq,
        id: "msg_mark_read_missing",
        idempotencyKey: "idem_mark_read_missing_001",
        payload: {
          method: "conversation.markRead",
          params: { conversationId: "conv_does_not_exist" }
        }
      }, () => {});
      assert.equal(missingResult.ok, false);
      if (!missingResult.ok) {
        assert.equal(missingResult.error.code, "not_found");
      }
    } finally {
      unsubscribeBus();
      bindConversationReadNotifier(null);
    }
  } finally {
    clearMainWindowPresence();
    database.close();
    setDbForTest(null);
  }
});

test("SnapshotService enforces UTF-8 byte limits, projects leading-dash/underscore IDs, and excludes invalid leading-dot/whitespace IDs", () => withStore(({ owner }) => {
  const longProject = createProject({
    name: "超长中文项目名称".repeat(30),
    folders: [process.cwd()],
    primaryPath: process.cwd()
  });
  const longConv = createConversation({
    id: "conv_long_utf8_title",
    title: "超长中文会话标题内容用于测试协议字节上限".repeat(20),
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    projectId: longProject.id,
    ownerId: owner.id
  });
  createConversation({
    id: "-legacy_dash_conv",
    title: "Legacy dash conversation",
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    projectId: longProject.id,
    ownerId: owner.id
  });
  createConversation({
    id: "_legacy_underscore_conv",
    title: "Legacy underscore conversation",
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    projectId: longProject.id,
    ownerId: owner.id
  });
  createConversation({
    id: ".dot_conv",
    title: "Invalid dot conversation",
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    projectId: longProject.id,
    ownerId: owner.id
  });
  createConversation({
    id: "bad id conv",
    title: "Invalid whitespace conversation",
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    projectId: longProject.id,
    ownerId: owner.id
  });
  insertTask({
    sessionId: "task_long_utf8_title",
    conversationId: longConv.id,
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    prompt: "超长中文任务标题测试内容".repeat(40)
  }, "");
  insertTask({
    sessionId: "-legacy_dash_task",
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    prompt: "Legacy dash task"
  }, "");
  insertTask({
    sessionId: "..traversal_task",
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    prompt: "Invalid traversal task"
  }, "");

  const snapshots = new SnapshotService(status, () => 0);
  const snap = snapshots.snapshot();

  const projectedProject = snap.projects.find(item => item.projectId === longProject.id);
  assert.ok(projectedProject);
  assert.ok(Buffer.byteLength(projectedProject.name, "utf8") <= 120);

  const projectedConv = snap.conversations.find(item => item.conversationId === longConv.id);
  assert.ok(projectedConv);
  assert.ok(Buffer.byteLength(projectedConv.title, "utf8") <= 200);
  assert.equal(snap.conversations.some(item => item.conversationId === "-legacy_dash_conv"), true);
  assert.equal(snap.conversations.some(item => item.conversationId === "_legacy_underscore_conv"), true);
  assert.equal(snap.conversations.some(item => item.conversationId === ".dot_conv"), false);
  assert.equal(snap.conversations.some(item => item.conversationId === "bad id conv"), false);

  const convPage = snapshots.conversationPage(longProject.id);
  assert.equal(convPage.items.some(item => item.conversationId === "-legacy_dash_conv"), true);
  assert.equal(convPage.items.some(item => item.conversationId === "_legacy_underscore_conv"), true);
  assert.equal(convPage.items.some(item => item.conversationId === ".dot_conv"), false);
  assert.equal(convPage.items.some(item => item.conversationId === "bad id conv"), false);

  const projectedTask = snap.activeTasks.find(item => item.taskId === "task_long_utf8_title");
  assert.ok(projectedTask);
  assert.ok(Buffer.byteLength(projectedTask.title, "utf8") <= 200);
  assert.equal(snap.activeTasks.some(item => item.taskId === "-legacy_dash_task"), true);
  assert.equal(snap.activeTasks.some(item => item.taskId === "..traversal_task"), false);

  // Leading-underscore message ID is readable in message.list and emits message.updated.
  appendMessage({
    id: "_legacy_underscore_msg",
    conversationId: longConv.id,
    role: "assistant",
    status: "done",
    content: JSON.stringify([{ kind: "text", role: "assistant", content: "legacy reply" }])
  });
  const page = snapshots.messagePage(longConv.id);
  assert.ok(page);
  assert.equal(page.items.some(item => item.messageId === "_legacy_underscore_msg"), true);

  const host = createReadonlyRemoteHost({ hostId, status });
  const sent = [];
  const detach = host.attachEvents({ send: frame => { sent.push(frame); return true; } });
  try {
    broadcastEvent("messages://changed", { conversationId: longConv.id });
    broadcastEvent("conversations://changed", { conversationId: "-legacy_dash_conv" });
    broadcastEvent("tasks://changed", { taskId: "-legacy_dash_task" });
    broadcastEvent("conversations://changed", { conversationId: ".dot_conv" });
    broadcastEvent("conversations://changed", { conversationId: "bad id conv" });
    broadcastEvent("tasks://changed", { taskId: "..traversal_task" });
    assert.deepEqual(
      sent.map(frame => [frame.payload?.name, frame.payload?.data?.conversationId ?? frame.payload?.data?.taskId]),
      [
        ["message.updated", longConv.id],
        ["conversation.updated", "-legacy_dash_conv"],
        ["task.updated", "-legacy_dash_task"]
      ]
    );
  } finally {
    detach();
  }
}));

test("message.list dynamically splits oversized pages within MAX_FRAME_BYTES without dropping or duplicating messages", async () => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  try {
    const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
    const project = createProject({ name: "Projection", folders: [process.cwd()], primaryPath: process.cwd() });
    createConversation({
      id: "conv_projection",
      title: "Projection",
      agentId: "agent_projection",
      agentName: "Agent",
      adapter: "codex",
      projectId: project.id,
      ownerId: user.id
    });

    const expectedIds = [];
    const longText = "超长对话消息测试内容".repeat(950); // ~28.5 KiB UTF-8 per message
    for (let i = 0; i < 12; i += 1) {
      const messageId = `m_budget_${String(i).padStart(2, "0")}`;
      expectedIds.push(messageId);
      appendMessage({
        id: messageId,
        conversationId: "conv_projection",
        role: "assistant",
        status: "done",
        content: JSON.stringify([{ kind: "text", role: "assistant", content: longText }]),
        agentId: "agent_projection",
        agentName: "Agent",
        adapter: "codex-acp"
      });
    }

    const dispatcher = new AdminDispatcher(hostId, new SnapshotService(status, () => 0), () => Date.parse("2026-12-06T00:00:00.000Z"));
    const pages = [];
    let cursor;
    let pageCount = 0;

    do {
      const response = await dispatcher.dispatch({
        v: 1,
        type: "rpc.request",
        id: `req_budget_${pageCount}`,
        hostId,
        sentAt: "2026-12-06T00:00:00.000Z",
        payload: {
          method: "message.list",
          params: { conversationId: "conv_projection", limit: 50, ...(cursor ? { cursor } : {}) }
        }
      });
      assert.ok(response);
      assert.equal(response.payload.ok, true, JSON.stringify(response.payload));
      const frameBytes = Buffer.byteLength(JSON.stringify(response), "utf8");
      assert.ok(frameBytes <= MAX_FRAME_BYTES, `page ${pageCount} response frame exceeded MAX_FRAME_BYTES: ${frameBytes}`);
      assert.equal(validateMessagePage(response.payload.result), true, JSON.stringify(validateMessagePage.errors));
      pages.push(response.payload.result.items.map((item) => item.messageId));
      cursor = response.payload.result.nextCursor ?? undefined;
      pageCount += 1;
    } while (cursor);

    assert.ok(pageCount >= 2, `expected multi-page split for >340 KiB conversation, got ${pageCount} page(s)`);
    assert.equal(pages[0].at(-1), expectedIds.at(-1), "first page must contain the newest messages");
    const collectedIds = [...pages].reverse().flat();
    assert.deepEqual(collectedIds, expectedIds);
  } finally {
    database.close();
    setDbForTest(null);
  }
});

test("message.list paginates newest-first with stable keyset cursors across concurrent inserts", async () => {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  try {
    const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
    const project = createProject({ name: "Keyset", folders: [process.cwd()], primaryPath: process.cwd() });
    createConversation({
      id: "conv_keyset",
      title: "Keyset",
      agentId: "agent_keyset",
      agentName: "Agent",
      adapter: "codex",
      projectId: project.id,
      ownerId: user.id
    });

    for (let i = 0; i < 55; i += 1) {
      appendMessage({
        id: `m_ks_${String(i).padStart(2, "0")}`,
        conversationId: "conv_keyset",
        role: i % 2 === 0 ? "user" : "assistant",
        status: "done",
        content: i % 2 === 0 ? `prompt ${i}` : JSON.stringify([{ kind: "text", role: "assistant", content: `reply ${i}` }]),
        agentId: "agent_keyset",
        agentName: "Agent",
        adapter: "codex-acp"
      });
    }

    const snapshots = new SnapshotService(status, () => 0);
    const page1 = snapshots.messagePage("conv_keyset", undefined, 20);
    assert.ok(page1);
    assert.equal(validateMessagePage(page1), true, JSON.stringify(validateMessagePage.errors));
    assert.equal(page1.items.length, 20);
    assert.equal(page1.items[0].messageId, "m_ks_35");
    assert.equal(page1.items[19].messageId, "m_ks_54");
    assert.ok(page1.nextCursor);

    // Concurrent new message inserted after page 1 must not shift or duplicate older keyset pages.
    appendMessage({
      id: "m_ks_55",
      conversationId: "conv_keyset",
      role: "user",
      status: "sent",
      content: "new prompt 55"
    });

    const page2 = snapshots.messagePage("conv_keyset", page1.nextCursor, 20);
    assert.ok(page2);
    assert.equal(page2.items.length, 20);
    assert.equal(page2.items[0].messageId, "m_ks_15");
    assert.equal(page2.items[19].messageId, "m_ks_34");
    assert.ok(page2.nextCursor);

    const page3 = snapshots.messagePage("conv_keyset", page2.nextCursor, 20);
    assert.ok(page3);
    assert.equal(page3.items.length, 15);
    assert.equal(page3.items[0].messageId, "m_ks_00");
    assert.equal(page3.items[14].messageId, "m_ks_14");
    assert.equal(page3.nextCursor, null);
  } finally {
    database.close();
    setDbForTest(null);
  }
});

test("SnapshotService projects user attachments and assistant workspace deliverables without leaking host paths, and rehydrates on cold start", async (t) => {
  const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "freebuddy-att-proj-"));
  const outsideDir = mkdtempSync(path.join(os.tmpdir(), "freebuddy-att-out-"));
  t.after(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  const chartPath = path.join(workspaceDir, "chart.png");
  const reportPath = path.join(workspaceDir, "summary.md");
  const deletedPath = path.join(workspaceDir, "deleted.txt");
  const outsideDocPath = path.join(outsideDir, "secret.txt");
  writeFileSync(chartPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
  writeFileSync(reportPath, "# Report\n\nAll good.\n");
  writeFileSync(deletedPath, "should not appear");
  writeFileSync(outsideDocPath, "outside secret");

  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(() => {
    database.close();
    setDbForTest(null);
  });

  const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
  const project = createProject({ name: "Workspace", folders: [workspaceDir], primaryPath: workspaceDir });
  createConversation({
    id: "conv_att_proj",
    title: "Attachment Projection",
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    cwd: workspaceDir,
    projectId: project.id,
    ownerId: user.id
  });

  const attService = new RemoteAttachmentService({ managedDir: workspaceDir });
  const stagedUser = attService.stageUploadedBuffer({
    name: "upload.png",
    mimeType: "image/png",
    data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01])
  });
  const [consumedUser] = attService.consumeForSend([stagedUser.attachmentId]);

  appendMessage({
    id: "msg_att_user",
    conversationId: "conv_att_proj",
    role: "user",
    status: "sent",
    content: "",
    attachments: [consumedUser]
  });
  appendMessage({
    id: "msg_att_assistant",
    conversationId: "conv_att_proj",
    role: "assistant",
    status: "done",
    content: JSON.stringify([
      {
        kind: "text",
        role: "assistant",
        content: `Rendered ![Chart](chart.png) and wrote [Summary](${reportPath}) and tried [Outside](${outsideDocPath}).`
      },
      { kind: "file-edit", path: deletedPath, action: "delete" }
    ])
  });

  const snapshots = new SnapshotService(status, () => 0, Date.now, undefined, attService);
  const page = snapshots.messagePage("conv_att_proj");
  assert.ok(page);
  assert.equal(validateMessagePage(page), true, JSON.stringify(validateMessagePage.errors));

  const userSummary = page.items.find(m => m.messageId === "msg_att_user");
  assert.ok(userSummary?.attachments?.length === 1);
  assert.equal(userSummary.attachments[0].kind, "image");
  assert.match(userSummary.attachments[0].attachmentId, /^att_[A-Za-z0-9_-]{32}$/);
  assert.equal(JSON.stringify(userSummary).includes(workspaceDir), false);

  const assistantSummary = page.items.find(m => m.messageId === "msg_att_assistant");
  assert.ok(assistantSummary);
  assert.equal(JSON.stringify(assistantSummary).includes(workspaceDir), false);
  assert.equal(JSON.stringify(assistantSummary).includes(outsideDir), false);
  assert.deepEqual(
    assistantSummary.attachments?.map(a => ({ kind: a.kind, name: a.name })),
    [
      { kind: "image", name: "Chart" },
      { kind: "document", name: "Summary" }
    ]
  );

  // Cold restart: a brand-new RemoteAttachmentService + SnapshotService resolves via rehydrateAttachments()
  const coldAttService = new RemoteAttachmentService({ managedDir: workspaceDir });
  const coldSnapshots = new SnapshotService(status, () => 0, Date.now, undefined, coldAttService);
  assert.throws(() => coldAttService.resolveForDownload(assistantSummary.attachments[1].attachmentId));
  const resolved = coldAttService.resolveForDownload(assistantSummary.attachments[1].attachmentId, () => {
    coldSnapshots.rehydrateAttachments();
  });
  assert.equal(resolved.realPath, realpathSync(reportPath));
  assert.equal(resolved.mimeType, "text/markdown");
});

test("SnapshotService projects Phase 2 agent-generated images (backticks, bare paths, SVG, fresh tool outputs, inline content-blocks) while excluding read_file and stale images", async (t) => {
  const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "freebuddy-gen-ws-"));
  const managedDir = mkdtempSync(path.join(os.tmpdir(), "freebuddy-gen-managed-"));
  const tempMediaDir = mkdtempSync(path.join(os.tmpdir(), "freebuddy-gen-tmp-"));
  t.after(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(managedDir, { recursive: true, force: true });
    rmSync(tempMediaDir, { recursive: true, force: true });
  });

  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makePng = (tag) => Buffer.concat([pngHeader, Buffer.from(tag, "utf8")]);

  mkdirSync(path.join(workspaceDir, "charts"), { recursive: true });
  mkdirSync(path.join(workspaceDir, "diagrams"), { recursive: true });

  const backtickPngPath = path.join(workspaceDir, "charts", "revenue.png");
  const svgPath = path.join(workspaceDir, "diagrams", "flow.svg");
  const bareTempPlotPath = path.join(tempMediaDir, "plot.png");
  const freshToolImgPath = path.join(tempMediaDir, "fresh_render.png");
  const staleRepoImgPath = path.join(workspaceDir, "old_logo.png");

  writeFileSync(backtickPngPath, makePng("revenue-chart"));
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
  writeFileSync(bareTempPlotPath, makePng("bare-plot"));
  writeFileSync(freshToolImgPath, makePng("fresh-tool"));
  writeFileSync(staleRepoImgPath, makePng("stale-logo"));
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
  utimesSync(staleRepoImgPath, twoHoursAgo, twoHoursAgo);

  const inlinePngBytes = makePng("inline-content-block-png");

  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(() => {
    database.close();
    setDbForTest(null);
  });

  const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
  const project = createProject({ name: "GenWorkspace", folders: [workspaceDir], primaryPath: workspaceDir });
  createConversation({
    id: "conv_gen_img",
    title: "Generated Images",
    agentId: "agent_gen",
    agentName: "Agent",
    adapter: "codex-acp",
    cwd: workspaceDir,
    projectId: project.id,
    ownerId: user.id
  });

  const attService = new RemoteAttachmentService({ managedDir });
  // Simulate a fresh user-uploaded image stored in top-level managedDir
  const stagedUser = attService.stageUploadedBuffer({
    name: "user_photo.png",
    mimeType: "image/png",
    data: makePng("user-snow-photo")
  });
  const [userUpload] = attService.consumeForSend([stagedUser.attachmentId]);

  appendMessage({
    id: "msg_gen_asst",
    conversationId: "conv_gen_img",
    role: "assistant",
    status: "done",
    content: JSON.stringify([
      // read_file inspecting the user's fresh upload MUST NOT re-attach it
      {
        kind: "tool-call",
        id: "tc_read_1",
        tool: "read_file",
        toolKind: "read",
        input: { Path: userUpload.path },
        output: `Read image ${userUpload.path}`,
        toolOutputs: [
          { kind: "content-block", blockType: "image", mimeType: "image/png", data: makePng("echoed-user-photo").toString("base64") }
        ]
      },
      {
        kind: "tool-result",
        id: "tc_read_1",
        tool: "read_file",
        content: `Loaded ${userUpload.path}`
      },
      // Non-read execute tool producing a fresh image while mentioning an old logo + user upload
      {
        kind: "tool-call",
        id: "tc_exec_1",
        tool: "run_command",
        toolKind: "execute",
        input: { CommandLine: `python render.py ${userUpload.path} ${staleRepoImgPath} -o ${freshToolImgPath}` },
        output: `Wrote ${freshToolImgPath} (referenced old ${staleRepoImgPath})`
      },
      // File-edit creating an SVG diagram
      {
        kind: "file-edit",
        path: "diagrams/flow.svg",
        action: "create"
      },
      // Inline base64 content-block emitted by MCP / ACP tool
      {
        kind: "content-block",
        blockType: "image",
        mimeType: "image/png",
        data: inlinePngBytes.toString("base64")
      },
      // Assistant text referencing backtick workspace-relative PNG + bare temp PNG + web URL (ignored)
      {
        kind: "text",
        role: "assistant",
        content: `已生成图表 \`charts/revenue.png\` 和 ${bareTempPlotPath}（参考 https://example.com/tmp/ignore.png）。`
      }
    ])
  });

  const snapshots = new SnapshotService(status, () => 0, Date.now, undefined, attService);
  const page = snapshots.messagePage("conv_gen_img");
  assert.ok(page);
  assert.equal(validateMessagePage(page), true, JSON.stringify(validateMessagePage.errors));

  const asst = page.items.find(m => m.messageId === "msg_gen_asst");
  assert.ok(asst);
  // Zero host path leakage in projected text or attachment metadata
  assert.equal(JSON.stringify(asst).includes(workspaceDir), false);
  assert.equal(JSON.stringify(asst).includes(managedDir), false);
  assert.equal(JSON.stringify(asst).includes(tempMediaDir), false);
  assert.match(asst.content, /\[local-path\]/);

  const attachments = asst.attachments ?? [];
  assert.equal(attachments.length, 5, JSON.stringify(attachments));
  assert.equal(attachments.every(a => a.kind === "image"), true);

  // Verify the exact 5 expected files were projected (excluding userUpload & staleRepoImgPath)
  const resolvedPaths = new Set(attachments.map(a => attService.resolveForDownload(a.attachmentId).realPath));
  assert.equal(resolvedPaths.has(realpathSync(backtickPngPath)), true);
  assert.equal(resolvedPaths.has(realpathSync(svgPath)), true);
  assert.equal(resolvedPaths.has(realpathSync(bareTempPlotPath)), true);
  assert.equal(resolvedPaths.has(realpathSync(freshToolImgPath)), true);
  assert.equal(resolvedPaths.has(realpathSync(userUpload.path)), false);
  assert.equal(resolvedPaths.has(realpathSync(staleRepoImgPath)), false);

  const svgAtt = attachments.find(a => a.name === "flow.svg");
  assert.ok(svgAtt);
  assert.equal(svgAtt.mimeType, "image/svg+xml");

  const inlineAtt = attachments.find(a => a.name.startsWith("gen-") && a.name.endsWith(".png"));
  assert.ok(inlineAtt);
  assert.deepEqual(readFileSync(attService.resolveForDownload(inlineAtt.attachmentId).realPath), inlinePngBytes);
});

test("SnapshotService excludes code/config/log files from assistant deliverables while preserving user code uploads and md/pdf/image deliverables", async (t) => {
  const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "freebuddy-code-filter-ws-"));
  const managedDir = mkdtempSync(path.join(os.tmpdir(), "freebuddy-code-filter-managed-"));
  t.after(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(managedDir, { recursive: true, force: true });
  });

  const wavEncoderPath = path.join(workspaceDir, "wavEncoder.ts");
  const voiceButtonPath = path.join(workspaceDir, "VoiceInputButton.tsx");
  const stylesPath = path.join(workspaceDir, "styles.css");
  const zhJsonPath = path.join(workspaceDir, "zh-CN.json");
  const debugLogPath = path.join(workspaceDir, "debug.log");
  const notesTxtPath = path.join(workspaceDir, "notes.txt");
  const reportMdPath = path.join(workspaceDir, "report.md");
  const summaryPdfPath = path.join(workspaceDir, "summary.pdf");
  const diagramSvgPath = path.join(workspaceDir, "diagram.svg");

  writeFileSync(wavEncoderPath, "export function encode() {}");
  writeFileSync(voiceButtonPath, "export const VoiceInputButton = () => null;");
  writeFileSync(stylesPath, "body { color: #000; }");
  writeFileSync(zhJsonPath, "{\"hello\": \"世界\"}");
  writeFileSync(debugLogPath, "ok\n");
  writeFileSync(notesTxtPath, "internal notes");
  writeFileSync(reportMdPath, "# Report\n\nSummary.\n");
  writeFileSync(summaryPdfPath, "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n");
  writeFileSync(diagramSvgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');

  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  t.after(() => {
    database.close();
    setDbForTest(null);
  });

  const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
  const project = createProject({ name: "CodeFilter", folders: [workspaceDir], primaryPath: workspaceDir });
  createConversation({
    id: "conv_code_filter",
    title: "Code Filter",
    agentId: "agent_projection",
    agentName: "Agent",
    adapter: "codex-acp",
    cwd: workspaceDir,
    projectId: project.id,
    ownerId: user.id
  });

  const attService = new RemoteAttachmentService({ managedDir });
  const stagedUserCode = attService.stageUploadedBuffer({
    name: "app.ts",
    mimeType: "application/octet-stream",
    data: Buffer.from("console.log('hi');", "utf8")
  });
  const stagedUserJson = attService.stageUploadedBuffer({
    name: "zh-CN.json",
    mimeType: "application/json",
    data: Buffer.from("{\"k\":1}", "utf8")
  });
  const consumedUserAtts = attService.consumeForSend([stagedUserCode.attachmentId, stagedUserJson.attachmentId]);

  appendMessage({
    id: "msg_user_code",
    conversationId: "conv_code_filter",
    role: "user",
    status: "sent",
    content: "Please check these",
    attachments: consumedUserAtts
  });

  appendMessage({
    id: "msg_asst_code_and_deliverables",
    conversationId: "conv_code_filter",
    role: "assistant",
    status: "done",
    content: JSON.stringify([
      { kind: "file-edit", path: wavEncoderPath, action: "update" },
      { kind: "file-edit", path: voiceButtonPath, action: "create" },
      { kind: "file-edit", path: stylesPath, action: "update" },
      { kind: "file-edit", path: zhJsonPath, action: "update" },
      { kind: "file-edit", path: debugLogPath, action: "create" },
      { kind: "file-edit", path: notesTxtPath, action: "create" },
      { kind: "file-edit", path: reportMdPath, action: "create" },
      { kind: "file-edit", path: summaryPdfPath, action: "create" },
      { kind: "file-edit", path: diagramSvgPath, action: "create" },
      {
        kind: "text",
        role: "assistant",
        content: [
          `Updated [wavEncoder.ts](${wavEncoderPath}), [VoiceInputButton.tsx](${voiceButtonPath}),`,
          `[styles.css](${stylesPath}), [zh-CN.json](${zhJsonPath}), [debug.log](${debugLogPath}), [notes.txt](${notesTxtPath}).`,
          `Deliverables: [report.md](${reportMdPath}), [summary.pdf](${summaryPdfPath}), [diagram.svg](${diagramSvgPath}).`
        ].join("\n")
      }
    ])
  });

  const snapshots = new SnapshotService(status, () => 0, Date.now, undefined, attService);
  const page = snapshots.messagePage("conv_code_filter");
  assert.ok(page);
  assert.equal(validateMessagePage(page), true, JSON.stringify(validateMessagePage.errors));

  const userSummary = page.items.find(m => m.messageId === "msg_user_code");
  assert.ok(userSummary);
  assert.deepEqual(
    userSummary.attachments?.map(a => ({ kind: a.kind, name: a.name })),
    [
      { kind: "code", name: "app.ts" },
      { kind: "document", name: "zh-CN.json" }
    ]
  );

  const asstSummary = page.items.find(m => m.messageId === "msg_asst_code_and_deliverables");
  assert.ok(asstSummary);
  assert.deepEqual(
    asstSummary.attachments?.map(a => ({ kind: a.kind, name: a.name })),
    [
      { kind: "document", name: "report.md" },
      { kind: "document", name: "summary.pdf" },
      { kind: "image", name: "diagram.svg" }
    ]
  );
});
