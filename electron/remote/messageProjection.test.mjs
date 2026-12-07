import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";

import { MAX_FRAME_BYTES } from "@freebuddy/protocol/remote";
import { createReadonlyRemoteHost } from "../../dist-electron/remote/readonlyHost.js";
import { AdminDispatcher } from "../../dist-electron/remote/adminDispatcher.js";
import { projectMessageContent, SnapshotService } from "../../dist-electron/remote/snapshotService.js";
import { createTurnWriteDispatcher } from "../../dist-electron/remote/turnWriteDispatcher.js";
import { appendMessage, bindConversationReadNotifier, createConversation } from "../../dist-electron/cli/conversations.js";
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

test("message.list omits invalid legacy task IDs without dropping message content", () => withStore(() => {
  const content = JSON.stringify([{ kind: "text", role: "assistant", content: "legacy message content" }]);
  const fixtures = [
    ["r_message_old_dash", "-legacy-run"],
    ["r_message_old_underscore", "_legacy-run"],
    ["r_message_too_long", `r${"x".repeat(128)}`],
    ["r_message_bad_format", "legacy run id"]
  ];
  for (const [messageId, taskId] of fixtures) addTaskMessage(messageId, taskId, content);
  addMessage("r_message_without_task", "assistant", content);

  const summaries = new SnapshotService(status, () => 0).messages("conv_projection");
  assert.equal(summaries.length, fixtures.length + 1);
  for (const summary of summaries) {
    assert.equal(validateMessageSummary(summary), true, JSON.stringify(validateMessageSummary.errors));
    assert.equal(summary.content, "legacy message content");
    assert.equal(Object.hasOwn(summary, "runId"), false);
  }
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

test("SnapshotService enforces UTF-8 byte limits and excludes legacy leading-underscore/dash IDs from snapshots and events", () => withStore(({ owner }) => {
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

  const snapshots = new SnapshotService(status, () => 0);
  const snap = snapshots.snapshot();

  const projectedProject = snap.projects.find(item => item.projectId === longProject.id);
  assert.ok(projectedProject);
  assert.ok(Buffer.byteLength(projectedProject.name, "utf8") <= 120);

  const projectedConv = snap.conversations.find(item => item.conversationId === longConv.id);
  assert.ok(projectedConv);
  assert.ok(Buffer.byteLength(projectedConv.title, "utf8") <= 200);
  assert.equal(snap.conversations.some(item => item.conversationId.startsWith("-") || item.conversationId.startsWith("_")), false);

  const projectedTask = snap.activeTasks.find(item => item.taskId === "task_long_utf8_title");
  assert.ok(projectedTask);
  assert.ok(Buffer.byteLength(projectedTask.title, "utf8") <= 200);
  assert.equal(snap.activeTasks.some(item => item.taskId.startsWith("-") || item.taskId.startsWith("_")), false);

  // Legacy leading-underscore message ID stays readable in message.list, but must not emit invalid message.updated events.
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
    assert.equal(sent.length, 0);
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
