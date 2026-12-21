import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

import { createReadonlyRemoteHost } from "../../dist-electron/remote/readonlyHost.js";
import { projectRemoteStreamItems, sanitizeRemoteSummaryText } from "../../dist-electron/remote/streamProjection.js";
import { createRemoteTurnCoordinator } from "../../dist-electron/remote/turnCoordinator.js";
import { createTurnWriteDispatcher } from "../../dist-electron/remote/turnWriteDispatcher.js";
import {
  finishDesktopRunForMessage,
  markDesktopRunStopped,
  onDesktopRunEvent,
  resetDesktopRunsForTests,
  startDesktopRun
} from "../../dist-electron/remote/desktopRuns.js";
import { applyAgentLanguagePreference } from "../../dist-electron/cli/agentLanguage.js";
import { appendMessage, createConversation, updateMessage } from "../../dist-electron/cli/conversations.js";
import { insertTask, updateTaskStatus } from "../../dist-electron/cli/runtimeShared.js";
import { migrate, setDbForTest } from "../../dist-electron/cli/db.js";
import { createProject } from "../../dist-electron/cli/projects.js";
import { createUser } from "../../dist-electron/cli/users.js";

const HOST_ID = "host_desktop_runs";

async function withEnv(run) {
  const database = new Database(":memory:");
  migrate(database);
  setDbForTest(database);
  resetDesktopRunsForTests();
  try {
    const { user: owner } = createUser({ username: "owner", password: "password123", isOwner: true });
    const { user: other } = createUser({ username: "other", password: "password123", isOwner: false });
    const project = createProject({ name: "Desktop Sync", folders: [process.cwd()], primaryPath: process.cwd() });
    const conv = createConversation({
      id: "conv_desktop_sync",
      title: "Desktop Sync Chat",
      agentId: "cli-agy-acp",
      agentName: "Antigravity",
      adapter: "agy-acp",
      projectId: project.id,
      ownerId: owner.id
    });
    return await run({ database, owner, other, conv });
  } finally {
    resetDesktopRunsForTests();
    database.close();
    setDbForTest(null);
  }
}

test("desktop-initiated runs sync run.started, run.stream, snapshot activeRuns, and run.finished to remote host", async () => {
  await withEnv(async ({ owner, other, conv }) => {
    const coordinator = createRemoteTurnCoordinator({
      loadStop: () => () => true
    });
    const sent = [];
    const relay = { send: frame => { sent.push(frame); return true; } };
    const host = createReadonlyRemoteHost({
      hostId: HOST_ID,
      status: () => ({
        hostId: HOST_ID,
        online: true,
        appVersion: "test",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: coordinator.activeRuns().length,
        pendingDecisionCount: coordinator.pendingDecisions().length,
        activeTerminalCount: 0
      }),
      runtimeState: {
        activeRuns: () => coordinator.activeRuns(),
        pendingDecisions: () => coordinator.pendingDecisions()
      }
    });
    const detach = host.attachEvents(relay);
    try {
      // Non-owner run must never leak to the owner's remote stream or snapshot.
      startDesktopRun({
        runId: "run_other_user",
        conversationId: conv.id,
        ownerId: other.id,
        agentId: "cli-agy-acp"
      });
      assert.equal(sent.length, 0);
      assert.equal(coordinator.activeRuns().length, 0);

      // Owner desktop run starts with placeholder assistant message.
      const assistantMsg = appendMessage({
        id: "msg_desktop_asst_1",
        conversationId: conv.id,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: "run_desktop_1"
      });
      startDesktopRun({
        runId: "run_desktop_1",
        conversationId: conv.id,
        ownerId: owner.id,
        agentId: "cli-agy-acp",
        cwd: process.cwd(),
        workspaceRoots: [process.cwd()]
      });

      assert.equal(sent.length, 1);
      assert.equal(sent[0].type, "event");
      assert.equal(sent[0].payload.name, "run.started");
      assert.deepEqual(sent[0].payload.data, {
        runId: "run_desktop_1",
        conversationId: conv.id,
        agentId: "cli-agy-acp"
      });
      assert.equal("ownerId" in sent[0].payload.data, false);

      // Snapshot and activeRuns include the running desktop turn.
      const snap = host.snapshots.snapshot();
      assert.equal(snap.activeRuns.length, 1);
      assert.equal(snap.activeRuns[0].runId, "run_desktop_1");
      assert.equal(snap.activeRuns[0].conversationId, conv.id);
      assert.equal(snap.host.activeRunCount, 1);

      // Streamed ACP items are sanitized and forwarded as run.stream.
      onDesktopRunEvent("run_desktop_1", {
        type: "items",
        items: [{ kind: "text", role: "assistant", content: "Working on ([App.tsx](file:///C:/Users/Alice/App.tsx#L1)) with token=secret123", append: true }]
      });
      const streamFrame = sent.find(frame => frame.payload?.name === "run.stream");
      assert.ok(streamFrame, "expected run.stream event");
      assert.equal(streamFrame.payload.data.runId, "run_desktop_1");
      assert.equal(streamFrame.payload.data.index, 0);
      assert.equal(streamFrame.payload.data.item.content, "Working on ([App.tsx]([local-path])) with token=[redacted]");

      // `done` waits for cli:updateMessage so remote message.list sees the finalized content.
      onDesktopRunEvent("run_desktop_1", { type: "done", exitCode: 0 });
      assert.equal(sent.some(frame => frame.payload?.name === "run.finished"), false);
      assert.equal(coordinator.activeRuns().length, 1);

      // Once desktop renderer commits the final assistant message, run.finished fires.
      updateMessage({
        id: assistantMsg.id,
        status: "done",
        content: JSON.stringify([{ kind: "text", role: "assistant", content: "All done." }])
      });
      finishDesktopRunForMessage(assistantMsg.id, "done");

      const finishedFrame = sent.find(frame => frame.payload?.name === "run.finished");
      assert.ok(finishedFrame, "expected run.finished event");
      assert.deepEqual(finishedFrame.payload.data, {
        runId: "run_desktop_1",
        conversationId: conv.id
      });
      assert.equal(coordinator.activeRuns().length, 0);
    } finally {
      detach();
    }
  });
});

test("remote run.stop cancels a desktop-initiated run without emitting duplicate run.stopped events", async () => {
  await withEnv(async ({ owner, conv }) => {
    const killedIds = [];
    const coordinator = createRemoteTurnCoordinator({
      loadStop: () => (sessionId) => {
        killedIds.push(sessionId);
        return true;
      }
    });
    const writeDispatcher = createTurnWriteDispatcher({
      hostId: HOST_ID,
      authenticatedAdminId: `paired-admin:${HOST_ID}`,
      coordinator,
      notifyMessagesChanged: () => {},
      notifyConversationsChanged: () => {}
    });
    const sent = [];
    const relay = { send: frame => { sent.push(frame); return true; } };
    const host = createReadonlyRemoteHost({
      hostId: HOST_ID,
      status: () => ({
        hostId: HOST_ID,
        online: true,
        appVersion: "test",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: coordinator.activeRuns().length,
        pendingDecisionCount: 0,
        activeTerminalCount: 0
      }),
      writeDispatcher,
      runtimeState: {
        activeRuns: () => coordinator.activeRuns(),
        pendingDecisions: () => []
      }
    });
    const detach = host.attachEvents(relay);
    try {
      const assistantMsg = appendMessage({
        id: "msg_desktop_stop_1",
        conversationId: conv.id,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: "run_desktop_stop_1"
      });
      startDesktopRun({
        runId: "run_desktop_stop_1",
        conversationId: conv.id,
        ownerId: owner.id,
        agentId: "cli-agy-acp"
      });

      const now = Date.now();
      host.onFrame({
        v: 1,
        type: "rpc.request",
        id: "msg_stop_desktop_req",
        hostId: HOST_ID,
        sentAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 30_000).toISOString(),
        idempotencyKey: "idem_stop_desktop_run_0001",
        payload: { method: "run.stop", params: { runId: "run_desktop_stop_1" } }
      }, relay);
      await new Promise(resolve => setImmediate(resolve));

      assert.deepEqual(killedIds, ["run_desktop_stop_1"], JSON.stringify(sent));
      const resp = sent.find(frame => frame.type === "rpc.response" && frame.payload?.requestId === "msg_stop_desktop_req");
      assert.equal(resp?.payload?.ok, true);
      assert.deepEqual(resp?.payload?.result, { runId: "run_desktop_stop_1", status: "stopped" });
      assert.equal(coordinator.activeRuns().length, 0);

      // Desktop finalizes the killed message afterwards -> no duplicate run.stopped.
      onDesktopRunEvent("run_desktop_stop_1", { type: "done", exitCode: -1 });
      updateMessage({ id: assistantMsg.id, status: "killed", content: "[]" });
      finishDesktopRunForMessage(assistantMsg.id, "killed");

      const stoppedEvents = sent.filter(frame => frame.type === "event" && frame.payload?.name === "run.stopped");
      assert.equal(stoppedEvents.length, 1);

      // Desktop-side stop emits run.stopped cleanly too.
      const msg2 = appendMessage({
        id: "msg_desktop_stop_2",
        conversationId: conv.id,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: "run_desktop_stop_2"
      });
      startDesktopRun({
        runId: "run_desktop_stop_2",
        conversationId: conv.id,
        ownerId: owner.id
      });
      markDesktopRunStopped("run_desktop_stop_2");
      onDesktopRunEvent("run_desktop_stop_2", { type: "done", exitCode: -1 });
      updateMessage({ id: msg2.id, status: "killed", content: "[]" });
      finishDesktopRunForMessage(msg2.id, "killed");

      const desktopStopped = sent.filter(
        frame => frame.type === "event" && frame.payload?.name === "run.stopped" && frame.payload?.data?.runId === "run_desktop_stop_2"
      );
      assert.equal(desktopStopped.length, 1);
    } finally {
      detach();
    }
  });
});

test("cli_tasks broadcasts task.updated on completion and snapshot deduplicates tasks already in activeRuns", async () => {
  await withEnv(async ({ owner, conv }) => {
    const coordinator = createRemoteTurnCoordinator({
      loadStop: () => () => true
    });
    const sent = [];
    const relay = { send: frame => { sent.push(frame); return true; } };
    const host = createReadonlyRemoteHost({
      hostId: HOST_ID,
      status: () => ({
        hostId: HOST_ID,
        online: true,
        appVersion: "test",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: coordinator.activeRuns().length,
        pendingDecisionCount: 0,
        activeTerminalCount: 0
      }),
      runtimeState: {
        activeRuns: () => coordinator.activeRuns(),
        pendingDecisions: () => []
      }
    });
    const detach = host.attachEvents(relay);
    try {
      startDesktopRun({
        runId: "run_task_dedup_1",
        conversationId: conv.id,
        ownerId: owner.id,
        agentId: "cli-agy-acp"
      });
      insertTask({
        sessionId: "run_task_dedup_1",
        conversationId: conv.id,
        agentId: "cli-agy-acp",
        agentName: "Antigravity",
        adapter: "agy-acp",
        prompt: "Check home task deduplication"
      }, "");
      insertTask({
        sessionId: "task_standalone_1",
        agentId: "cli-agy-acp",
        agentName: "Antigravity",
        adapter: "agy-acp",
        prompt: "Standalone background task"
      }, "");

      const snapWhileRunning = host.snapshots.snapshot();
      assert.equal(snapWhileRunning.activeRuns.length, 1);
      assert.deepEqual(
        snapWhileRunning.activeTasks.map(item => item.taskId),
        ["task_standalone_1"],
        "snapshot.activeTasks omits runs already shown in activeRuns"
      );

      updateTaskStatus("task_standalone_1", "done", 0);
      const taskDoneEvents = sent.filter(
        frame => frame.type === "event" && frame.payload?.name === "task.updated" && frame.payload?.data?.taskId === "task_standalone_1"
      );
      assert.equal(taskDoneEvents.at(-1)?.payload?.data?.status, "completed");
      assert.equal(host.snapshots.snapshot().activeTasks.length, 0);
    } finally {
      detach();
    }
  });
});

test("cli_tasks project conversationId when linked via conversation_messages and omit it for standalone tasks", async () => {
  await withEnv(async ({ conv }) => {
    const sent = [];
    const relay = { send: frame => { sent.push(frame); return true; } };
    const host = createReadonlyRemoteHost({
      hostId: HOST_ID,
      status: () => ({
        hostId: HOST_ID,
        online: true,
        appVersion: "test",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: 0,
        pendingDecisionCount: 0,
        activeTerminalCount: 0
      })
    });
    const detach = host.attachEvents(relay);
    try {
      appendMessage({
        id: "msg_task_linked_1",
        conversationId: conv.id,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: "task_linked_1"
      });
      insertTask({
        sessionId: "task_linked_1",
        conversationId: conv.id,
        agentId: "cli-agy-acp",
        agentName: "Antigravity",
        adapter: "agy-acp",
        prompt: "Linked conversation task"
      }, "");
      insertTask({
        sessionId: "task_unlinked_1",
        agentId: "cli-agy-acp",
        agentName: "Antigravity",
        adapter: "agy-acp",
        prompt: "Standalone task"
      }, "");

      const snapshot = host.dispatcher.runAsLocalOwner(() => host.snapshots.snapshot());
      const linkedInSnap = snapshot.activeTasks.find(item => item.taskId === "task_linked_1");
      const unlinkedInSnap = snapshot.activeTasks.find(item => item.taskId === "task_unlinked_1");
      assert.equal(linkedInSnap?.conversationId, conv.id);
      assert.equal(unlinkedInSnap?.conversationId, undefined);

      const listed = host.dispatcher.runAsLocalOwner(() => host.snapshots.tasks());
      assert.equal(listed.find(item => item.taskId === "task_linked_1")?.conversationId, conv.id);
      assert.equal(listed.find(item => item.taskId === "task_unlinked_1")?.conversationId, undefined);

      assert.equal(
        host.dispatcher.runAsLocalOwner(() => host.snapshots.task("task_linked_1"))?.conversationId,
        conv.id
      );
      assert.equal(
        host.dispatcher.runAsLocalOwner(() => host.snapshots.task("task_unlinked_1"))?.conversationId,
        undefined
      );

      updateTaskStatus("task_linked_1", "done", 0);
      const linkedEvents = sent.filter(
        frame => frame.type === "event" && frame.payload?.name === "task.updated" && frame.payload?.data?.taskId === "task_linked_1"
      );
      assert.equal(linkedEvents.length, 2);
      assert.equal(linkedEvents[0]?.payload?.data?.conversationId, conv.id);
      assert.equal(linkedEvents[1]?.payload?.data?.conversationId, conv.id);
    } finally {
      detach();
    }
  });
});

test("projectRemoteStreamItems and sanitizeRemoteSummaryText enforce UTF-8 byte limits on multibyte text", () => {
  const longChineseTool = `git grep -n "主机离线" ${"中文工具名称".repeat(30)}`;
  const longChineseInput = { query: "主机离线排查".repeat(1200) };
  const longChineseCmd = `echo ${"长中文命令内容".repeat(900)}`;
  const longChinesePath = `docs/${"中文目录/".repeat(200)}file.md`;
  const longChineseError = "主机同步失败详情：".repeat(120);

  const projected = projectRemoteStreamItems([
    { kind: "tool-call", id: "call_utf8_1", tool: longChineseTool, status: "running", input: longChineseInput },
    { kind: "tool-result", id: "call_utf8_1", tool: longChineseTool, content: "ok" },
    { kind: "command", command: longChineseCmd },
    { kind: "file-edit", path: longChinesePath, action: "update" },
    { kind: "error", message: longChineseError, terminal: true }
  ]);

  assert.equal(projected.length, 5);
  assert.equal(projected[0].kind, "tool-call");
  assert.ok(Buffer.byteLength(projected[0].tool, "utf8") <= 128);
  assert.ok(Buffer.byteLength(projected[0].inputPreview ?? "", "utf8") <= 4096);
  assert.equal(projected[1].kind, "tool-result");
  assert.ok(Buffer.byteLength(projected[1].tool, "utf8") <= 128);
  assert.equal(projected[2].kind, "command");
  assert.ok(Buffer.byteLength(projected[2].command, "utf8") <= 4096);
  assert.equal(projected[3].kind, "file-edit");
  assert.ok(Buffer.byteLength(projected[3].path, "utf8") <= 1024);
  assert.equal(projected[4].kind, "error");
  assert.ok(Buffer.byteLength(projected[4].message, "utf8") <= 512);

  const summary = sanitizeRemoteSummaryText("需要审批执行包含中文的长摘要内容".repeat(60), 512);
  assert.ok(summary.length > 0);
  assert.ok(Buffer.byteLength(summary, "utf8") <= 512);
});

test("leading-dash conversations track in activeRuns, appear in project lists, and strip language headers from task summaries", async () => {
  await withEnv(async ({ owner }) => {
    const project = createProject({ name: "freebuddy", folders: ["/tmp/freebuddy-proj"], primaryPath: "/tmp/freebuddy-proj" });
    const dashConvId = "-Qn4-xb6KuiQ4-_PdGucd";
    const runId = "DzIZS0HWM33JQixyBH_YH";
    const standaloneTaskId = "task_standalone_lang_1";
    createConversation({
      id: dashConvId,
      title: "FreeBuddy Context Reference Analysis",
      agentId: "cli-agy-acp",
      agentName: "Antigravity",
      adapter: "agy-acp",
      projectId: project.id,
      ownerId: owner.id
    });

    const coordinator = createRemoteTurnCoordinator({
      getOwner: () => owner,
      runAsOwner: (_ownerId, cb) => cb(),
      requireOwnedConversation: () => undefined,
      getProject: () => undefined,
      getMembers: () => [],
      listMessages: () => [],
      appendTurnMessages: () => { throw new Error("unused"); },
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
      loadStop: () => () => true,
      resolvePermission: () => false,
      resolveAuthentication: () => false,
      resolveWorkspaceRoots: () => [],
      getContextReferences: () => [],
      getContextPrompt: () => "",
      getAdapterDefinition: () => undefined,
      listDesktopRuns: ownerId => {
        // imported dynamically via startDesktopRun / listActiveDesktopRuns below
        return ownerId === owner.id ? activeRunsSnapshot() : [];
      }
    });
    const { listActiveDesktopRuns } = await import("../../dist-electron/remote/desktopRuns.js");
    const activeRunsSnapshot = () => listActiveDesktopRuns(owner.id);

    const sent = [];
    const relay = { send: frame => { sent.push(frame); return true; } };
    const host = createReadonlyRemoteHost({
      hostId: HOST_ID,
      status: () => ({
        hostId: HOST_ID,
        online: true,
        appVersion: "test",
        protocolVersion: 1,
        remoteEnabled: true,
        activeRunCount: coordinator.activeRuns().length,
        pendingDecisionCount: 0,
        activeTerminalCount: 0
      }),
      runtimeState: {
        activeRuns: () => coordinator.activeRuns(),
        pendingDecisions: () => []
      }
    });
    const detach = host.attachEvents(relay);
    try {
      const prefixedPrompt = applyAgentLanguagePreference("排查小程序会话点击无响应问题", "zh-CN");
      appendMessage({
        id: "msg_dash_run_1",
        conversationId: dashConvId,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: runId
      });
      insertTask({
        sessionId: runId,
        conversationId: dashConvId,
        agentId: "cli-agy-acp",
        agentName: "Antigravity",
        adapter: "agy-acp",
        prompt: prefixedPrompt
      }, "");
      startDesktopRun({
        runId,
        conversationId: dashConvId,
        ownerId: owner.id,
        agentId: "cli-agy-acp"
      });

      appendMessage({
        id: "msg_dash_standalone_1",
        conversationId: dashConvId,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: standaloneTaskId
      });
      insertTask({
        sessionId: standaloneTaskId,
        conversationId: dashConvId,
        agentId: "cli-agy-acp",
        agentName: "Antigravity",
        adapter: "agy-acp",
        prompt: prefixedPrompt
      }, "");

      const runStarted = sent.find(frame => frame.type === "event" && frame.payload?.name === "run.started");
      assert.equal(runStarted?.payload?.data?.conversationId, dashConvId);
      assert.equal(runStarted?.payload?.data?.runId, runId);

      const snapshot = host.dispatcher.runAsLocalOwner(() => host.snapshots.snapshot());
      assert.ok(snapshot.activeRuns.some(r => r.runId === runId && r.conversationId === dashConvId && r.status === "running"));
      assert.ok(snapshot.conversations.some(c => c.conversationId === dashConvId && c.projectId === project.id));
      assert.equal(snapshot.activeTasks.some(t => t.taskId === runId), false, "active run must be deduplicated from activeTasks");

      const page = host.dispatcher.runAsLocalOwner(() => host.snapshots.conversationPage(project.id));
      assert.ok(page.items.some(c => c.conversationId === dashConvId));

      const standalone = snapshot.activeTasks.find(t => t.taskId === standaloneTaskId);
      assert.ok(standalone);
      assert.equal(standalone.conversationId, dashConvId);
      assert.equal(standalone.title.startsWith("FreeBuddy response language:"), false);
      assert.equal(standalone.title, "排查小程序会话点击无响应问题");
    } finally {
      detach();
    }
  });
});
