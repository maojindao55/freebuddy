import "./fixtures/electron-stub.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const gitConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-butler-gitcfg-"));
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

let Database;
let bindingAvailable = true;
try {
  Database = (await import("better-sqlite3")).default;
  new Database(":memory:").close();
} catch {
  bindingAvailable = false;
}

const { safeRmSync } = await import("../dist-electron/cli/remoteWorkspaces.js");

function makeDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
}

test("Butler Git isolation uses a regular config file and disables autocrlf", () => {
  assert.equal(fs.statSync(process.env.GIT_CONFIG_GLOBAL).isFile(), true);
  assert.equal(execFileSync("git", ["config", "--get", "core.autocrlf"], { encoding: "utf8" }).trim(), "false");
});

test("Butler fixture cleanup clears read-only Git objects after Windows EPERM", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-butler-cleanup-"));
  const objects = path.join(root, "repo", ".git", "objects");
  fs.mkdirSync(objects, { recursive: true });
  const objectPath = path.join(objects, "object");
  fs.writeFileSync(objectPath, "fixture", { mode: 0o444 });
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalRm = fs.rmSync;
  const originalChmod = fs.chmodSync;
  const madeWritable = [];
  let removals = 0;
  const rmMock = t.mock.method(fs, "rmSync", (target, options) => {
    assert.equal(target, root);
    if (++removals === 1) throw Object.assign(new Error("read-only Git object"), { code: "EPERM" });
    assert.ok(madeWritable.includes(objectPath));
    originalRm(target, options);
  });
  const chmodMock = t.mock.method(fs, "chmodSync", (target, mode) => {
    madeWritable.push(target);
    originalChmod(target, mode);
  });
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    safeRmSync(root);
    assert.equal(removals, 2);
    assert.equal(fs.existsSync(root), false);
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    rmMock.mock.restore();
    chmodMock.mock.restore();
    originalRm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("butler memories support CRUD, deduplication, pinning, prompt formatting, and owner isolation", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }
  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    listButlerMemories,
    upsertButlerMemory,
    deleteButlerMemory,
    formatButlerMemoryPromptPrefix,
    backfillButlerDataOwners
  } = await import("../dist-electron/cli/butlerStore.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  const first = runAsCaller("alice", () =>
    upsertButlerMemory({
      category: "preference",
      title: "Run tests before commit",
      content: "Always run npm run typecheck before committing.",
      pinned: true
    })
  );
  assert.equal(first.category, "preference");
  assert.equal(first.pinned, true);
  assert.equal(first.ownerId, "alice");

  const updated = runAsCaller("alice", () =>
    upsertButlerMemory({
      category: "preference",
      title: "run tests before commit",
      content: "Always run npm run typecheck && npm test before committing."
    })
  );
  assert.equal(updated.id, first.id, "matching (category, title) deduplicates in place");
  assert.equal(updated.pinned, true, "unspecified pinned flag is preserved");

  runAsCaller("alice", () =>
    upsertButlerMemory({
      category: "project",
      title: "Disabled note",
      content: "Should not appear in prompt prefix.",
      enabled: false
    })
  );

  assert.equal(
    runAsCaller("bob", () => listButlerMemories({ includeDisabled: true }).length),
    0,
    "bob cannot read alice's memories"
  );

  const prefix = runAsCaller("alice", () => formatButlerMemoryPromptPrefix());
  assert.match(prefix, /^<butler-memory>/);
  assert.match(prefix, /run tests before commit/i);
  assert.match(prefix, /npm test/);
  assert.doesNotMatch(prefix, /Disabled note/);

  // Legacy unowned memory is attached on owner backfill.
  const unowned = upsertButlerMemory({
    category: "fact",
    title: "Host timezone",
    content: "Asia/Shanghai"
  });
  assert.equal(unowned.ownerId, null);
  backfillButlerDataOwners("alice");
  assert.equal(
    runAsCaller("alice", () => listButlerMemories().some((m) => m.id === unowned.id)),
    true
  );

  assert.equal(
    runAsCaller("bob", () => deleteButlerMemory(first.id)),
    false,
    "bob cannot delete alice's memory"
  );
  assert.equal(
    runAsCaller("alice", () => deleteButlerMemory(first.id)),
    true
  );
});

test("butler inbox supports summary counts, read marking, resolution, and owner isolation", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }
  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    createButlerInboxItem,
    listButlerInboxItems,
    getButlerInboxSummary,
    markButlerInboxRead,
    resolveButlerInboxItem,
    deleteButlerInboxItem,
    backfillButlerDataOwners
  } = await import("../dist-electron/cli/butlerStore.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  const item = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "approval",
      title: "Merge dependency update",
      summary: "All tests passed in worktree.",
      detail: "3 files updated cleanly.",
      sourceKind: "scheduled_task",
      sourceTaskId: "task-1",
      conversationId: "conv-1",
      proposedAction: {
        type: "run_scheduled_task",
        label: "Run follow-up",
        taskId: "task-1"
      }
    })
  );

  const summaryBefore = runAsCaller("alice", () => getButlerInboxSummary());
  assert.equal(summaryBefore.pendingCount, 1);
  assert.equal(summaryBefore.unreadCount, 1);
  assert.equal(summaryBefore.latestPendingTitle, "Merge dependency update");

  assert.equal(
    runAsCaller("bob", () => getButlerInboxSummary().pendingCount),
    0,
    "bob cannot see alice's inbox summary"
  );
  assert.equal(
    runAsCaller("bob", () =>
      resolveButlerInboxItem({ id: item.id, status: "approved" })
    ),
    undefined,
    "bob cannot resolve alice's inbox item"
  );

  const readChanges = runAsCaller("alice", () => markButlerInboxRead(item.id));
  assert.equal(readChanges, 1);
  assert.equal(
    runAsCaller("alice", () => getButlerInboxSummary().unreadCount),
    0
  );

  const approved = runAsCaller("alice", () =>
    resolveButlerInboxItem({
      id: item.id,
      status: "approved",
      resolutionNote: "Ship it"
    })
  );
  assert.equal(approved?.status, "approved");
  assert.equal(approved?.resolutionNote, "Ship it");
  assert.equal(
    runAsCaller("alice", () => getButlerInboxSummary().pendingCount),
    0
  );
  assert.equal(
    runAsCaller("alice", () => listButlerInboxItems({ status: "all" }).length),
    1
  );

  const legacy = createButlerInboxItem({
    kind: "report",
    title: "Nightly check",
    summary: "Healthy"
  });
  backfillButlerDataOwners("alice");
  assert.equal(
    runAsCaller("alice", () =>
      listButlerInboxItems({ status: "all" }).some((i) => i.id === legacy.id)
    ),
    true
  );

  assert.equal(
    runAsCaller("alice", () => deleteButlerInboxItem(item.id)),
    true
  );
});

test("skill distillation drafts valid SKILL.md and attaches learned skills only to ButlerBuddy", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }
  const tempUserData = fs.mkdtempSync(
    path.join(os.tmpdir(), "freebuddy-butler-distill-test-")
  );
  globalThis.__freebuddyElectronGetPath = () => tempUserData;
  t.after(() => {
    delete globalThis.__freebuddyElectronGetPath;
    fs.rmSync(tempUserData, { recursive: true, force: true });
  });

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const { createConversation, appendMessage, getConversation } = await import(
    "../dist-electron/cli/conversations.js"
  );
  const { draftSkillFromConversation, saveDistilledButlerSkill } =
    await import("../dist-electron/cli/butlerSkillDistiller.js");
  const { listCliMembers } = await import("../dist-electron/cli/members.js");
  const { removeButlerLearnedSkillId } = await import(
    "../dist-electron/cli/butlerStore.js"
  );

  createConversation({
    id: "butler-conv-1",
    title: "每周检查依赖更新",
    agentId: "cli-butlerbuddy",
    agentName: "ButlerBuddy",
    adapter: "codex-acp"
  });
  appendMessage({
    id: "m1",
    conversationId: "butler-conv-1",
    role: "user",
    status: "done",
    content: "Check outdated dependencies and summarize breaking changes."
  });
  appendMessage({
    id: "m2",
    conversationId: "butler-conv-1",
    role: "assistant",
    status: "done",
    content: JSON.stringify([
      {
        kind: "text",
        role: "assistant",
        content: "Checked package.json and summarized safe upgrades."
      }
    ])
  });

  const draft = await draftSkillFromConversation({
    conversationId: "butler-conv-1",
    hint: "Weekly Dependency Audit"
  });
  assert.equal(draft.source, "heuristic");
  assert.equal(draft.name, "weekly-dependency-audit");
  assert.match(draft.markdown, /^---\nname: weekly-dependency-audit\n/);

  const saved = saveDistilledButlerSkill({
    markdown: draft.markdown,
    attachToButler: true,
    conversationId: "butler-conv-1"
  });
  assert.equal(saved.id, "weekly-dependency-audit");
  assert.equal(saved.trusted, true);

  const updatedConv = getConversation("butler-conv-1");
  assert.ok(
    updatedConv?.skillSnapshot.some((s) => s.id === "weekly-dependency-audit"),
    "active ButlerBuddy conversation snapshot receives the learned skill"
  );

  const members = listCliMembers();
  const butlerMember = members.find((m) => m.id === "cli-butlerbuddy");
  const codexMember = members.find((m) => m.id === "cli-codex-acp");
  assert.ok(
    butlerMember?.cli.skillIds?.includes("weekly-dependency-audit"),
    "cli-butlerbuddy receives learned skills"
  );
  assert.equal(
    codexMember?.cli.skillIds?.includes("weekly-dependency-audit") ?? false,
    false,
    "raw cli-codex-acp does not receive Butler learned skills"
  );

  const remaining = removeButlerLearnedSkillId("weekly-dependency-audit");
  assert.deepEqual(remaining, []);
});

test("resolveRoutineInboxPolicy and parseRoutineInboxOutput enforce quiet monitoring and approval tags", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }
  const { resolveRoutineInboxPolicy, parseRoutineInboxOutput } = await import(
    "../dist-electron/cli/scheduledTasks.js"
  );

  assert.equal(
    resolveRoutineInboxPolicy({ agentId: "cli-butlerbuddy" }),
    "always"
  );
  assert.equal(
    resolveRoutineInboxPolicy({ agentId: "cli-codex-acp" }),
    "never"
  );
  assert.equal(
    resolveRoutineInboxPolicy({
      agentId: "cli-codex-acp",
      payload: { reportToInbox: "on_attention_or_failure" }
    }),
    "on_attention_or_failure"
  );
  assert.equal(
    resolveRoutineInboxPolicy({
      agentId: "cli-butlerbuddy",
      payload: { reportToInbox: "never" }
    }),
    "never"
  );

  const quiet = parseRoutineInboxOutput(
    "All builds green.\n\n[NO_ACTION_NEEDED]",
    "Fallback"
  );
  assert.equal(quiet.noActionNeeded, true);
  assert.equal(quiet.needsApproval, false);
  assert.equal(quiet.summary, "All builds green.");
  assert.doesNotMatch(quiet.detail ?? "", /\[NO_ACTION_NEEDED\]/);

  const approval = parseRoutineInboxOutput(
    "Found 2 outdated security packages.\n\nRun npm audit fix?\n[NEEDS_APPROVAL]",
    "Fallback"
  );
  assert.equal(approval.needsApproval, true);
  assert.equal(approval.noActionNeeded, false);
  assert.equal(approval.summary, "Found 2 outdated security packages.");
  assert.doesNotMatch(approval.detail ?? "", /\[NEEDS_APPROVAL\]/);
});

test("consolidateButlerConversationMemories saves durable auto_digest facts and filters secrets", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }
  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);
  t.after(() => {
    setDbForTest(null);
    db.close();
  });

  const { createConversation, appendMessage } = await import(
    "../dist-electron/cli/conversations.js"
  );
  const { upsertProvider } = await import("../dist-electron/cli/providers.js");
  const { setConversationDigestConfig } = await import(
    "../dist-electron/cli/conversationDigest.js"
  );
  const { consolidateButlerConversationMemories } = await import(
    "../dist-electron/cli/butlerMemoryConsolidator.js"
  );
  const { listButlerMemories } = await import("../dist-electron/cli/butlerStore.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  const provider = upsertProvider({
    name: "Test OpenAI",
    protocol: "openai-chat",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test-123456",
    models: [{ id: "gpt-4o-mini" }]
  });
  setConversationDigestConfig({
    enabled: true,
    providerId: provider.id,
    model: "gpt-4o-mini",
    minUserTurns: 1
  });

  runAsCaller("alice", () => {
    createConversation({
      id: "butler-mem-conv-1",
      title: "Preferences",
      agentId: "cli-butlerbuddy",
      agentName: "ButlerBuddy",
      adapter: "codex-acp"
    });
    appendMessage({
      id: "bm-u1",
      conversationId: "butler-mem-conv-1",
      role: "user",
      status: "done",
      content: "Remember to always respond in Chinese and use API key sk-1234567890abcdefghij."
    });
    appendMessage({
      id: "bm-a1",
      conversationId: "butler-mem-conv-1",
      role: "assistant",
      status: "done",
      content: JSON.stringify([
        {
          kind: "text",
          role: "assistant",
          content: "Understood, I will always respond in Chinese."
        }
      ])
    });
  });

  const saved = await consolidateButlerConversationMemories("butler-mem-conv-1", {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  memories: [
                    {
                      category: "preference",
                      title: "Reply language",
                      content: "Always respond to the user in Chinese."
                    },
                    {
                      category: "fact",
                      title: "Leaked token",
                      content: "API key is sk-1234567890abcdefghij"
                    }
                  ]
                })
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
  });

  assert.equal(saved.length, 1);
  assert.equal(saved[0].title, "Reply language");
  assert.equal(saved[0].source, "auto_digest");

  const stored = runAsCaller("alice", () => listButlerMemories());
  assert.equal(stored.length, 1);
  assert.equal(stored[0].title, "Reply language");
  assert.equal(stored[0].source, "auto_digest");
});

test("dispatchButlerTask isolates write work in a Git worktree and posts Inbox approval card", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "freebuddy-butler-dispatch-test-")
  );
  const tempUserData = path.join(tempRoot, "user-data");
  const repoDir = path.join(tempRoot, "sample-repo");
  fs.mkdirSync(tempUserData, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "Initial commit"], { cwd: repoDir });

  globalThis.__freebuddyElectronGetPath = () => tempUserData;

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    dispatchButlerTask,
    listDispatchedButlerTasks,
    waitForDispatchedButlerTask,
    clearDispatchedButlerTasksForTest
  } = await import("../dist-electron/cli/butlerTaskDispatcher.js");
  const { getConversation, listMessages } = await import(
    "../dist-electron/cli/conversations.js"
  );
  const { createProject } = await import("../dist-electron/cli/projects.js");
  const { listButlerInboxItems } = await import("../dist-electron/cli/butlerStore.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    clearDispatchedButlerTasksForTest();
    delete globalThis.__freebuddyElectronGetPath;
    setDbForTest(null);
    db.close();
    safeRmSync(tempRoot);
  });

  const project = createProject({
    name: "sample-proj",
    folders: [repoDir],
    primaryPath: repoDir
  });

  const runAgent = async (args, onEvent) => {
    assert.equal(args.workspaceAccess, "read-write");
    assert.equal(args.approvalMode, "auto");
    assert.ok(args.cwd);
    fs.writeFileSync(
      path.join(args.cwd, "auth-helper.ts"),
      "export const parsed = true;\n",
      "utf8"
    );
    onEvent({
      type: "items",
      items: [
        {
          kind: "text",
          role: "assistant",
          content: "Extracted token parser cleanly.\n\n[NEEDS_APPROVAL]"
        }
      ]
    });
    onEvent({ type: "done", exitCode: 0 });
  };

  const dispatched = await runAsCaller("alice", () =>
    dispatchButlerTask(
      {
        title: "Refactor auth helper",
        prompt: "Extract token parser and run tests",
        agentId: "cli-codex-acp",
        projectName: "sample-proj",
        workspaceMode: "auto",
        mode: "write",
        replyConversationId: "butler-origin-conv-1"
      },
      { runAgent }
    )
  );

  assert.equal(dispatched.workspaceMode, "worktree");
  assert.equal(dispatched.projectId, project.id);
  assert.ok(dispatched.worktreeRoot);
  assert.ok(
    fs.realpathSync.native(dispatched.worktreeRoot).startsWith(
      path.join(fs.realpathSync.native(tempUserData), "freebuddy", "task-worktrees")
    )
  );

  await waitForDispatchedButlerTask(dispatched.dispatchId);

  assert.equal(
    fs.existsSync(path.join(repoDir, "auth-helper.ts")),
    false,
    "main repository checkout must not be modified"
  );
  assert.equal(
    fs.existsSync(path.join(dispatched.cwd, "auth-helper.ts")),
    true,
    "isolated worktree receives the worker's file write"
  );

  const conv = runAsCaller("alice", () => getConversation(dispatched.conversationId));
  assert.equal(conv?.projectId, project.id);
  assert.equal(conv?.sourceCwd, fs.realpathSync.native(repoDir));

  const messages = runAsCaller("alice", () =>
    listMessages(dispatched.conversationId)
  );
  const assistantMsg = messages.find((m) => m.role === "assistant");
  assert.equal(assistantMsg?.status, "done");

  const wfCount = db
    .prepare("SELECT COUNT(*) AS count FROM workflow_runs WHERE conversation_id = ?")
    .get(dispatched.conversationId).count;
  assert.equal(wfCount, 0, "single-agent dispatch must not create a workflow team run");

  const aliceTasks = runAsCaller("alice", () => listDispatchedButlerTasks());
  assert.equal(aliceTasks.length, 1);
  assert.equal(aliceTasks[0].status, "completed");
  assert.equal(
    runAsCaller("bob", () => listDispatchedButlerTasks().length),
    0,
    "bob cannot list alice's dispatched tasks"
  );

  const inbox = runAsCaller("alice", () => listButlerInboxItems({ status: "all" }));
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, "approval");
  assert.equal(inbox[0].conversationId, dispatched.conversationId);
  assert.equal(inbox[0].replyConversationId, "butler-origin-conv-1");
  assert.match(inbox[0].detail ?? "", /auth-helper\.ts/);
  assert.equal(inbox[0].proposedAction?.type, "run_prompt");
});

test("Butler Todos and Daily Work Brief respect owner isolation", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    createConversation,
    appendMessage,
    listConversations,
    setConversationTodo
  } = await import("../dist-electron/cli/conversations.js");
  const {
    generateDailyWorkBrief,
    getDailyWorkBrief,
    shutdownDailyWorkBrief
  } = await import("../dist-electron/cli/dailyWorkBrief.js");
  const {
    localDateKeyFromMs,
    localDayBoundsMs,
    systemTimeZone
  } = await import("../dist-electron/cli/scheduledTaskUtils.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    shutdownDailyWorkBrief();
    setDbForTest(null);
    db.close();
  });

  const tz = systemTimeZone();
  const todayKey = localDateKeyFromMs(Date.now(), tz);
  assert.ok(todayKey);
  const bounds = localDayBoundsMs(todayKey, tz);
  assert.ok(bounds);
  const sampleAt = new Date(bounds.startMs + 60 * 60 * 1000).toISOString();

  runAsCaller("alice", () => {
    createConversation({
      id: "todo-conv-1",
      title: "Fix flaky CI job",
      agentId: "cli-codex-acp",
      agentName: "Codex",
      adapter: "codex-acp"
    });
    createConversation({
      id: "todo-conv-2",
      title: "Explore caching options",
      agentId: "cli-codex-acp",
      agentName: "Codex",
      adapter: "codex-acp"
    });
    setConversationTodo("todo-conv-1", true);

    appendMessage({
      id: "db-u1",
      conversationId: "todo-conv-1",
      role: "user",
      status: "done",
      content: "Investigate flaky CI timeout"
    });
    appendMessage({
      id: "db-a1",
      conversationId: "todo-conv-1",
      role: "assistant",
      status: "done",
      content: JSON.stringify([
        {
          kind: "text",
          role: "assistant",
          content: "Increased test setup timeout and confirmed CI passes."
        }
      ])
    });
  });

  db.prepare(
    `UPDATE conversation_messages SET created_at = ?, updated_at = ? WHERE id IN ('db-u1', 'db-a1')`
  ).run(sampleAt, sampleAt);

  const aliceTodos = runAsCaller("alice", () =>
    listConversations({ archived: false, includeTodos: true }).filter((c) => c.todo)
  );
  assert.deepEqual(
    aliceTodos.map((c) => c.id),
    ["todo-conv-1"]
  );
  assert.equal(
    runAsCaller("bob", () =>
      listConversations({ archived: false, includeTodos: true }).filter((c) => c.todo)
        .length
    ),
    0
  );

  const generated = await runAsCaller("alice", () =>
    generateDailyWorkBrief({ localDate: todayKey, force: true })
  );
  assert.equal(generated.status, "ready");
  assert.equal(generated.conversationCount, 1);

  const fetched = runAsCaller("alice", () => getDailyWorkBrief(todayKey));
  assert.equal(fetched?.id, generated.id);
  assert.equal(
    runAsCaller("bob", () => getDailyWorkBrief(todayKey)),
    null
  );
});

test("butler_inbox_items migration adds reply_conversation_id to legacy databases", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  db.exec(`
    CREATE TABLE butler_inbox_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT,
      proposed_action_json TEXT,
      source_kind TEXT NOT NULL DEFAULT 'butler',
      source_task_id TEXT,
      conversation_id TEXT,
      read_at TEXT,
      resolved_at TEXT,
      resolution_note TEXT,
      owner_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  t.after(() => {
    setDbForTest(null);
    db.close();
  });

  const cols = new Set(
    db.prepare("PRAGMA table_info(butler_inbox_items)").all().map((c) => c.name)
  );
  assert.equal(cols.has("reply_conversation_id"), true);
});

test("parseRoutineInboxOutput strips Markdown links in summary while preserving detail", async () => {
  const { parseRoutineInboxOutput } = await import(
    "../dist-electron/cli/scheduledTasks.js"
  );
  const raw =
    "已创建 [quicksort.py](</Users/demo/remote workspaces/quicksort.py>) 并通过 [测试脚本](https://example.com/run)。\n\n详情见文件输出。";
  const parsed = parseRoutineInboxOutput(raw, "Fallback");
  assert.equal(
    parsed.summary,
    "已创建 quicksort.py 并通过 测试脚本。"
  );
  assert.match(
    parsed.detail ?? "",
    /\[quicksort\.py\]\(<\/Users\/demo\/remote workspaces\/quicksort\.py>\)/
  );
});

test("butlerInboxResponder routes to originating conversation, injects memory, and releases lease", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    createConversation,
    appendMessage,
    listMessages
  } = await import("../dist-electron/cli/conversations.js");
  const {
    upsertButlerMemory,
    createButlerInboxItem
  } = await import("../dist-electron/cli/butlerStore.js");
  const {
    enqueueButlerInboxProactiveReply,
    waitForButlerInboxReplies,
    resetButlerInboxResponderForTest
  } = await import("../dist-electron/cli/butlerInboxResponder.js");
  const {
    claimHeadlessConversationSend,
    releaseHeadlessConversationSend,
    resetMessageQueueLeasesForTests
  } = await import("../dist-electron/cli/messageQueue.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    resetButlerInboxResponderForTest();
    resetMessageQueueLeasesForTests();
    setDbForTest(null);
    db.close();
  });

  runAsCaller("alice", () => {
    createConversation({
      id: "butler-origin-1",
      title: "ButlerBuddy",
      agentId: "cli-butlerbuddy",
      agentName: "ButlerBuddy",
      adapter: "codex-acp",
      ownerId: "alice"
    });
    appendMessage({
      id: "origin-u1",
      conversationId: "butler-origin-1",
      role: "user",
      status: "done",
      content: "帮我在 -p 写 quicksort.py"
    });
    upsertButlerMemory({
      category: "preference",
      title: "Reply style",
      content: "Keep proactive summaries concise and actionable."
    });
  });

  const item = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "report",
      title: "在 -p 项目写快速排序",
      summary: "已创建 quicksort.py 并运行自测通过。",
      detail: "Created quicksort.py and passed self-tests.",
      sourceKind: "butler",
      conversationId: "worker-conv-1",
      replyConversationId: "butler-origin-1"
    })
  );

  const capturedPrompts = [];
  let sawProactiveFlag = false;
  const runAgent = async (args, onEvent) => {
    capturedPrompts.push(args.prompt);
    sawProactiveFlag = args.butlerProactiveReply === true;
    onEvent({
      type: "items",
      items: [
        {
          kind: "text",
          role: "assistant",
          content: "Codex 已经写好了 `quicksort.py` 并自测通过。"
        }
      ]
    });
    onEvent({ type: "done", exitCode: 0 });
  };

  const enqueued = enqueueButlerInboxProactiveReply(item, { runAgent });
  assert.equal(enqueued, true);
  await waitForButlerInboxReplies("butler-origin-1");

  assert.equal(sawProactiveFlag, true);
  assert.equal(capturedPrompts.length, 1);
  assert.match(capturedPrompts[0], /<butler-memory>/);
  assert.match(capturedPrompts[0], /Keep proactive summaries concise/);
  assert.match(capturedPrompts[0], /在 -p 项目写快速排序/);

  const messages = runAsCaller("alice", () => listMessages("butler-origin-1"));
  assert.equal(
    messages.filter((m) => m.role === "user").length,
    1,
    "must not insert a synthetic user bubble"
  );
  const lastMsg = messages[messages.length - 1];
  assert.equal(lastMsg.role, "assistant");
  assert.equal(lastMsg.status, "done");
  assert.match(lastMsg.content, /quicksort\.py/);

  // Verify the headless conversation lease was cleanly released.
  const canClaimNext = runAsCaller("alice", () =>
    claimHeadlessConversationSend({
      conversationId: "butler-origin-1",
      sessionId: "followup-after-proactive"
    })
  );
  assert.equal(canClaimNext, true);
  runAsCaller("alice", () =>
    releaseHeadlessConversationSend({
      conversationId: "butler-origin-1",
      sessionId: "followup-after-proactive"
    })
  );
});

test("butlerInboxResponder falls back to pet/default ButlerBuddy conversation with owner isolation", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    createConversation,
    listConversations,
    listMessages
  } = await import("../dist-electron/cli/conversations.js");
  const { setSetting } = await import("../dist-electron/cli/settings.js");
  const { createButlerInboxItem } = await import("../dist-electron/cli/butlerStore.js");
  const {
    enqueueButlerInboxProactiveReply,
    waitForButlerInboxReplies,
    resetButlerInboxResponderForTest
  } = await import("../dist-electron/cli/butlerInboxResponder.js");
  const { resetMessageQueueLeasesForTests } = await import(
    "../dist-electron/cli/messageQueue.js"
  );
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    resetButlerInboxResponderForTest();
    resetMessageQueueLeasesForTests();
    setDbForTest(null);
    db.close();
  });

  runAsCaller("alice", () => {
    createConversation({
      id: "alice-pet-conv",
      title: "ButlerBuddy",
      agentId: "cli-butlerbuddy",
      agentName: "ButlerBuddy",
      adapter: "codex-acp",
      ownerId: "alice"
    });
  });
  setSetting("butlerbuddy.petConversationId", "alice-pet-conv");

  const aliceItem = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "report",
      title: "Morning check",
      summary: "All systems healthy.",
      sourceKind: "scheduled_task"
    })
  );
  const bobItem = runAsCaller("bob", () =>
    createButlerInboxItem({
      kind: "report",
      title: "Bob check",
      summary: "Bob summary.",
      sourceKind: "scheduled_task"
    })
  );

  const makeRunner = (reply) => async (_args, onEvent) => {
    onEvent({
      type: "items",
      items: [{ kind: "text", role: "assistant", content: reply }]
    });
    onEvent({ type: "done", exitCode: 0 });
  };

  assert.equal(
    enqueueButlerInboxProactiveReply(aliceItem, {
      runAgent: makeRunner("Alice report delivered.")
    }),
    true
  );
  assert.equal(
    enqueueButlerInboxProactiveReply(bobItem, {
      runAgent: makeRunner("Bob report delivered.")
    }),
    true
  );
  await waitForButlerInboxReplies();

  const aliceMsgs = runAsCaller("alice", () => listMessages("alice-pet-conv"));
  assert.equal(aliceMsgs.length, 1);
  assert.match(aliceMsgs[0].content, /Alice report delivered/);

  const bobConvs = runAsCaller("bob", () =>
    listConversations({ archived: false })
  );
  assert.equal(bobConvs.length, 1);
  assert.notEqual(bobConvs[0].id, "alice-pet-conv");
  assert.equal(bobConvs[0].ownerId, "bob");
  const bobMsgs = runAsCaller("bob", () => listMessages(bobConvs[0].id));
  assert.equal(bobMsgs.length, 1);
  assert.match(bobMsgs[0].content, /Bob report delivered/);
});

test("butlerInboxResponder queues when conversation is busy and serializes FIFO turns", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const { createConversation, listMessages } = await import(
    "../dist-electron/cli/conversations.js"
  );
  const { createButlerInboxItem } = await import("../dist-electron/cli/butlerStore.js");
  const {
    enqueueButlerInboxProactiveReply,
    waitForButlerInboxReplies,
    resetButlerInboxResponderForTest
  } = await import("../dist-electron/cli/butlerInboxResponder.js");
  const {
    claimHeadlessConversationSend,
    releaseHeadlessConversationSend,
    resetMessageQueueLeasesForTests
  } = await import("../dist-electron/cli/messageQueue.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    resetButlerInboxResponderForTest();
    resetMessageQueueLeasesForTests();
    setDbForTest(null);
    db.close();
  });

  runAsCaller("alice", () => {
    createConversation({
      id: "butler-busy-conv",
      title: "ButlerBuddy",
      agentId: "cli-butlerbuddy",
      agentName: "ButlerBuddy",
      adapter: "codex-acp",
      ownerId: "alice"
    });
  });

  // Hold the conversation lease to simulate an active turn.
  assert.equal(
    runAsCaller("alice", () =>
      claimHeadlessConversationSend({
        conversationId: "butler-busy-conv",
        sessionId: "active-user-turn"
      })
    ),
    true
  );

  const item1 = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "report",
      title: "Task One",
      summary: "First finished",
      replyConversationId: "butler-busy-conv"
    })
  );
  const item2 = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "report",
      title: "Task Two",
      summary: "Second finished",
      replyConversationId: "butler-busy-conv"
    })
  );

  const executionOrder = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const runAgent = async (args, onEvent) => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    const label = args.prompt.includes("Task One") ? "one" : "two";
    executionOrder.push(`start:${label}`);
    await new Promise((r) => setTimeout(r, 25));
    onEvent({
      type: "items",
      items: [{ kind: "text", role: "assistant", content: `Reply ${label}` }]
    });
    onEvent({ type: "done", exitCode: 0 });
    executionOrder.push(`end:${label}`);
    inFlight -= 1;
  };

  enqueueButlerInboxProactiveReply(item1, {
    runAgent,
    retryDelayMs: 15,
    maxBusyRetries: 50
  });
  enqueueButlerInboxProactiveReply(item2, {
    runAgent,
    retryDelayMs: 15,
    maxBusyRetries: 50
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    executionOrder.length,
    0,
    "responder must wait while conversation lease is busy"
  );

  runAsCaller("alice", () =>
    releaseHeadlessConversationSend({
      conversationId: "butler-busy-conv",
      sessionId: "active-user-turn"
    })
  );

  await waitForButlerInboxReplies("butler-busy-conv");

  assert.equal(maxConcurrent, 1, "turns on same conversation must serialize");
  assert.deepEqual(executionOrder, [
    "start:one",
    "end:one",
    "start:two",
    "end:two"
  ]);

  const msgs = runAsCaller("alice", () => listMessages("butler-busy-conv"));
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].content, /Reply one/);
  assert.match(msgs[1].content, /Reply two/);
});

test("butlerInboxResponder deduplicates items, honors suppressProactiveReply, and falls back gracefully on errors", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const { createConversation, listMessages } = await import(
    "../dist-electron/cli/conversations.js"
  );
  const {
    bindButlerInboxChangedNotifier,
    createButlerInboxItem
  } = await import("../dist-electron/cli/butlerStore.js");
  const {
    enqueueButlerInboxProactiveReply,
    waitForButlerInboxReplies,
    resetButlerInboxResponderForTest
  } = await import("../dist-electron/cli/butlerInboxResponder.js");
  const {
    claimHeadlessConversationSend,
    releaseHeadlessConversationSend,
    resetMessageQueueLeasesForTests
  } = await import("../dist-electron/cli/messageQueue.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    bindButlerInboxChangedNotifier(null);
    resetButlerInboxResponderForTest();
    resetMessageQueueLeasesForTests();
    setDbForTest(null);
    db.close();
  });

  runAsCaller("alice", () => {
    createConversation({
      id: "butler-fallback-conv",
      title: "ButlerBuddy",
      agentId: "cli-butlerbuddy",
      agentName: "ButlerBuddy",
      adapter: "codex-acp",
      ownerId: "alice"
    });
  });

  const events = [];
  bindButlerInboxChangedNotifier((event) => events.push(event));

  const suppressed = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "report",
      title: "Self-posted note",
      summary: "Already noted in chat",
      suppressProactiveReply: true
    })
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].item?.id, suppressed.id);
  assert.equal(events[0].suppressProactiveReply, true);

  const failingItem = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "alert",
      title: "Nightly build",
      summary: "Tests failed in CI.",
      replyConversationId: "butler-fallback-conv"
    })
  );

  let runCalls = 0;
  const failingRunner = async () => {
    runCalls += 1;
    throw new Error("CLI runtime offline");
  };

  assert.equal(
    enqueueButlerInboxProactiveReply(failingItem, { runAgent: failingRunner }),
    true
  );
  assert.equal(
    enqueueButlerInboxProactiveReply(failingItem, { runAgent: failingRunner }),
    false,
    "duplicate inbox item id must be deduplicated"
  );

  await waitForButlerInboxReplies("butler-fallback-conv");
  assert.equal(runCalls, 1);

  const msgs = runAsCaller("alice", () => listMessages("butler-fallback-conv"));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].status, "done");
  assert.match(msgs[0].content, /Nightly build/);
  assert.match(msgs[0].content, /Tests failed in CI\./);

  assert.equal(
    runAsCaller("alice", () =>
      claimHeadlessConversationSend({
        conversationId: "butler-fallback-conv",
        sessionId: "post-fallback-claim"
      })
    ),
    true
  );
  runAsCaller("alice", () =>
    releaseHeadlessConversationSend({
      conversationId: "butler-fallback-conv",
      sessionId: "post-fallback-claim"
    })
  );
});

test("butler_dispatched_tasks persists across queries and recoverInterruptedButlerDispatches marks stale running rows failed", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, recoverInterruptedButlerDispatches, setDbForTest } =
    await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    dispatchButlerTask,
    listDispatchedButlerTasks,
    getDispatchedButlerTask,
    waitForDispatchedButlerTask,
    clearDispatchedButlerTasksForTest
  } = await import("../dist-electron/cli/butlerTaskDispatcher.js");
  const { listButlerInboxItems } = await import(
    "../dist-electron/cli/butlerStore.js"
  );
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    clearDispatchedButlerTasksForTest();
    setDbForTest(null);
    db.close();
  });

  const dispatched = await runAsCaller("alice", () =>
    dispatchButlerTask(
      {
        title: "Persist check",
        prompt: "Check repo status",
        agentId: "cli-codex-acp",
        mode: "research"
      },
      {
        runAgent: async (_args, onEvent) => {
          onEvent({
            type: "items",
            items: [{ kind: "text", role: "assistant", content: "Done." }]
          });
          onEvent({ type: "done", exitCode: 0 });
        }
      }
    )
  );
  await waitForDispatchedButlerTask(dispatched.dispatchId);

  const fetched = runAsCaller("alice", () =>
    getDispatchedButlerTask(dispatched.dispatchId)
  );
  assert.equal(fetched?.status, "completed");
  assert.ok(fetched?.inboxItemId);

  const inbox = runAsCaller("alice", () => listButlerInboxItems({ status: "all" }));
  assert.equal(inbox[0]?.dispatchId, dispatched.dispatchId);

  // Simulate an ungraceful restart while another task row was still running.
  db.prepare(
    `INSERT INTO butler_dispatched_tasks (
       dispatch_id, conversation_id, assistant_message_id, title,
       agent_id, agent_name, mode, workspace_mode, report_to_inbox,
       status, started_at, owner_id
     ) VALUES ('stale-running-1', 'c1', 'm1', 'Stale task', 'cli-codex-acp', 'Codex', 'write', 'local', 'always', 'running', '2026-01-01T00:00:00.000Z', 'alice')`
  ).run();

  const recovered = recoverInterruptedButlerDispatches(db);
  assert.equal(recovered, 1);

  const aliceTasks = runAsCaller("alice", () => listDispatchedButlerTasks());
  const stale = aliceTasks.find((t) => t.dispatchId === "stale-running-1");
  assert.equal(stale?.status, "failed");
  assert.match(stale?.error ?? "", /Interrupted/);
});

test("cancelDispatchedButlerTask kills active run without emitting spurious inbox alert", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    dispatchButlerTask,
    cancelDispatchedButlerTask,
    getDispatchedButlerTask,
    waitForDispatchedButlerTask,
    clearDispatchedButlerTasksForTest
  } = await import("../dist-electron/cli/butlerTaskDispatcher.js");
  const { listMessages } = await import("../dist-electron/cli/conversations.js");
  const { listButlerInboxItems } = await import(
    "../dist-electron/cli/butlerStore.js"
  );
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    clearDispatchedButlerTasksForTest();
    setDbForTest(null);
    db.close();
  });

  let releaseRunner;
  const runnerGate = new Promise((resolve) => {
    releaseRunner = resolve;
  });

  const dispatched = await runAsCaller("alice", () =>
    dispatchButlerTask(
      {
        title: "Long background task",
        prompt: "Run slow task",
        agentId: "cli-codex-acp",
        mode: "research"
      },
      {
        runAgent: async (_args, onEvent) => {
          onEvent({ type: "started", pid: 99999 });
          await runnerGate;
          onEvent({ type: "done", exitCode: 1 });
        }
      }
    )
  );

  let killedSessionId = null;
  const cancelled = await runAsCaller("alice", () =>
    cancelDispatchedButlerTask(dispatched.dispatchId, {
      killSession: (id) => {
        killedSessionId = id;
        releaseRunner();
        return true;
      }
    })
  );

  assert.equal(killedSessionId, dispatched.dispatchId);
  assert.equal(cancelled.status, "cancelled");

  await waitForDispatchedButlerTask(dispatched.dispatchId);

  const after = runAsCaller("alice", () =>
    getDispatchedButlerTask(dispatched.dispatchId)
  );
  assert.equal(after?.status, "cancelled");

  const msgs = runAsCaller("alice", () => listMessages(dispatched.conversationId));
  const assistant = msgs.find((m) => m.role === "assistant");
  assert.equal(assistant?.status, "killed");

  const inbox = runAsCaller("alice", () => listButlerInboxItems({ status: "all" }));
  assert.equal(inbox.length, 0, "cancelled task must not create alert card");
});

test("Git worktree lifecycle inspects diff, enforces clean main checkout, applies tracked + untracked edits, and cleans up", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "freebuddy-butler-wt-lifecycle-")
  );
  const tempUserData = path.join(tempRoot, "user-data");
  const repoDir = path.join(tempRoot, "repo");
  fs.mkdirSync(tempUserData, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Base\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "Initial commit"], { cwd: repoDir });

  globalThis.__freebuddyElectronGetPath = () => tempUserData;

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    dispatchButlerTask,
    inspectDispatchedTaskWorktree,
    applyDispatchedTaskWorktree,
    cleanupDispatchedTaskWorktree,
    getDispatchedButlerTask,
    waitForDispatchedButlerTask,
    clearDispatchedButlerTasksForTest
  } = await import("../dist-electron/cli/butlerTaskDispatcher.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    clearDispatchedButlerTasksForTest();
    delete globalThis.__freebuddyElectronGetPath;
    setDbForTest(null);
    db.close();
    safeRmSync(tempRoot);
  });

  const dispatched = await runAsCaller("alice", () =>
    dispatchButlerTask(
      {
        title: "Add feature in worktree",
        prompt: "Update README and add new-module.ts",
        agentId: "cli-codex-acp",
        cwd: repoDir,
        workspaceMode: "worktree",
        mode: "write"
      },
      {
        runAgent: async (args, onEvent) => {
          fs.writeFileSync(
            path.join(args.cwd, "README.md"),
            "# Base\nUpdated by worker.\n",
            "utf8"
          );
          fs.writeFileSync(
            path.join(args.cwd, "new-module.ts"),
            "export const value = 42;\n",
            "utf8"
          );
          onEvent({
            type: "items",
            items: [{ kind: "text", role: "assistant", content: "Done." }]
          });
          onEvent({ type: "done", exitCode: 0 });
        }
      }
    )
  );
  await waitForDispatchedButlerTask(dispatched.dispatchId);

  const inspected = await runAsCaller("alice", () =>
    inspectDispatchedTaskWorktree(dispatched.dispatchId)
  );
  assert.equal(inspected.exists, true);
  assert.equal(inspected.worktreeStatus, "active");
  assert.equal(inspected.mainRepoClean, true);
  assert.ok(inspected.changedFiles.some((f) => f.path === "README.md"));
  assert.ok(inspected.changedFiles.some((f) => f.path === "new-module.ts"));
  assert.match(inspected.diffPreview, /Updated by worker/);

  // Dirty main checkout refuses apply unless allowDirtyTarget=true.
  fs.writeFileSync(path.join(repoDir, "dirty.txt"), "uncommitted\n", "utf8");
  await assert.rejects(
    () =>
      runAsCaller("alice", () =>
        applyDispatchedTaskWorktree(dispatched.dispatchId)
      ),
    /uncommitted changes/i
  );
  fs.rmSync(path.join(repoDir, "dirty.txt"), { force: true });

  const applied = await runAsCaller("alice", () =>
    applyDispatchedTaskWorktree(dispatched.dispatchId)
  );
  assert.equal(applied.ok, true);
  assert.equal(applied.worktreeStatus, "applied");
  assert.ok(applied.appliedFiles.includes("README.md"));
  assert.ok(applied.appliedFiles.includes("new-module.ts"));

  assert.match(
    fs.readFileSync(path.join(repoDir, "README.md"), "utf8"),
    /Updated by worker/
  );
  assert.equal(
    fs.readFileSync(path.join(repoDir, "new-module.ts"), "utf8"),
    "export const value = 42;\n"
  );

  const cleaned = await runAsCaller("alice", () =>
    cleanupDispatchedTaskWorktree(dispatched.dispatchId)
  );
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.removed, true);
  assert.equal(cleaned.worktreeStatus, "cleaned");
  assert.equal(fs.existsSync(dispatched.worktreeRoot), false);

  const finalRecord = runAsCaller("alice", () =>
    getDispatchedButlerTask(dispatched.dispatchId)
  );
  assert.equal(finalRecord?.worktreeStatus, "cleaned");
});

test("proactive settings, quiet hours, and replyMessageId linkage control ButlerBuddy replies", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const { createConversation, listMessages } = await import(
    "../dist-electron/cli/conversations.js"
  );
  const {
    createButlerInboxItem,
    getButlerInboxItem,
    getButlerProactiveSettings,
    isWithinQuietHours,
    setButlerProactiveSettings
  } = await import("../dist-electron/cli/butlerStore.js");
  const {
    enqueueButlerInboxProactiveReply,
    waitForButlerInboxReplies,
    resetButlerInboxResponderForTest
  } = await import("../dist-electron/cli/butlerInboxResponder.js");
  const { resetMessageQueueLeasesForTests } = await import(
    "../dist-electron/cli/messageQueue.js"
  );
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    resetButlerInboxResponderForTest();
    resetMessageQueueLeasesForTests();
    setDbForTest(null);
    db.close();
  });

  runAsCaller("alice", () => {
    createConversation({
      id: "butler-settings-conv",
      title: "ButlerBuddy",
      agentId: "cli-butlerbuddy",
      agentName: "ButlerBuddy",
      adapter: "codex-acp",
      ownerId: "alice"
    });
  });

  assert.deepEqual(getButlerProactiveSettings(), {
    replyMode: "all",
    quietHoursEnabled: false,
    quietHoursStart: "23:00",
    quietHoursEnd: "08:00"
  });

  assert.throws(() =>
    setButlerProactiveSettings({ quietHoursStart: "25:99" })
  );

  // Overnight quiet hours 23:00 -> 08:00
  const overnight = setButlerProactiveSettings({
    replyMode: "attention_only",
    quietHoursEnabled: true,
    quietHoursStart: "23:00",
    quietHoursEnd: "08:00"
  });
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 0, 1, 23, 30)), true);
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 0, 2, 2, 15)), true);
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 0, 2, 8, 0)), false);
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 0, 2, 14, 0)), false);

  // Same-day quiet hours 13:00 -> 15:00
  const sameDay = {
    ...overnight,
    quietHoursStart: "13:00",
    quietHoursEnd: "15:00"
  };
  assert.equal(isWithinQuietHours(sameDay, new Date(2026, 0, 1, 13, 45)), true);
  assert.equal(isWithinQuietHours(sameDay, new Date(2026, 0, 1, 15, 0)), false);

  const noopRunner = async (_args, onEvent) => {
    onEvent({
      type: "items",
      items: [{ kind: "text", role: "assistant", content: "Proactive follow-up." }]
    });
    onEvent({ type: "done", exitCode: 0 });
  };

  const reportItem = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "report",
      title: "Routine check",
      summary: "Everything fine.",
      replyConversationId: "butler-settings-conv"
    })
  );
  const approvalItem = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "approval",
      title: "Need signoff",
      summary: "Ready to merge.",
      replyConversationId: "butler-settings-conv"
    })
  );

  // Under attention_only outside quiet hours: report skipped, approval runs.
  const daytime = () => new Date(2026, 0, 1, 12, 0);
  assert.equal(
    enqueueButlerInboxProactiveReply(reportItem, {
      runAgent: noopRunner,
      now: daytime
    }),
    false
  );
  assert.equal(
    enqueueButlerInboxProactiveReply(approvalItem, {
      runAgent: noopRunner,
      now: daytime
    }),
    true
  );
  await waitForButlerInboxReplies("butler-settings-conv");

  const linkedApproval = runAsCaller("alice", () =>
    getButlerInboxItem(approvalItem.id)
  );
  const msgs = runAsCaller("alice", () => listMessages("butler-settings-conv"));
  assert.equal(msgs.length, 1);
  assert.equal(linkedApproval?.replyMessageId, msgs[0].id);

  // During quiet hours: even alerts are suppressed.
  const quietAlert = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "alert",
      title: "Night alert",
      summary: "Suppressed at night",
      replyConversationId: "butler-settings-conv"
    })
  );
  assert.equal(
    enqueueButlerInboxProactiveReply(quietAlert, {
      runAgent: noopRunner,
      now: () => new Date(2026, 0, 1, 23, 30)
    }),
    false
  );

  // Under 'off': everything suppressed.
  setButlerProactiveSettings({ replyMode: "off", quietHoursEnabled: false });
  const offAlert = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "alert",
      title: "Off alert",
      summary: "Suppressed when off",
      replyConversationId: "butler-settings-conv"
    })
  );
  assert.equal(
    enqueueButlerInboxProactiveReply(offAlert, {
      runAgent: noopRunner,
      now: daytime
    }),
    false
  );
});

test("approveAndRunButlerInboxItem executes proposed run_prompt in background and preserves links", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const { createConversation, listMessages } = await import(
    "../dist-electron/cli/conversations.js"
  );
  const {
    createButlerInboxItem,
    getButlerInboxItem,
    listButlerInboxItems
  } = await import("../dist-electron/cli/butlerStore.js");
  const {
    approveAndRunButlerInboxItem,
    waitForButlerInboxApprovals,
    clearDispatchedButlerTasksForTest
  } = await import("../dist-electron/cli/butlerTaskDispatcher.js");
  const {
    claimHeadlessConversationSend,
    releaseHeadlessConversationSend,
    resetMessageQueueLeasesForTests
  } = await import("../dist-electron/cli/messageQueue.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  t.after(() => {
    clearDispatchedButlerTasksForTest();
    resetMessageQueueLeasesForTests();
    setDbForTest(null);
    db.close();
  });

  runAsCaller("alice", () => {
    createConversation({
      id: "worker-approval-conv",
      title: "Worker Conv",
      agentId: "cli-codex-acp",
      agentName: "Codex",
      adapter: "codex-acp",
      ownerId: "alice"
    });
  });

  const approval = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "approval",
      title: "Deploy step",
      summary: "Needs approval to continue.",
      conversationId: "worker-approval-conv",
      replyConversationId: "butler-origin-conv",
      dispatchId: "dispatch-link-1",
      proposedAction: {
        type: "run_prompt",
        prompt: "Approved. Please continue.",
        conversationId: "worker-approval-conv"
      }
    })
  );

  const res = await runAsCaller("alice", () =>
    approveAndRunButlerInboxItem(
      { id: approval.id },
      {
        runAgent: async (args, onEvent) => {
          assert.match(args.prompt, /Approved\. Please continue\./);
          onEvent({
            type: "items",
            items: [
              {
                kind: "text",
                role: "assistant",
                content: "Continued and finished cleanly."
              }
            ]
          });
          onEvent({ type: "done", exitCode: 0 });
        }
      }
    )
  );

  assert.equal(res.executed, true);
  assert.equal(res.backgroundRunStarted, true);
  assert.equal(res.conversationId, "worker-approval-conv");
  assert.equal(
    runAsCaller("alice", () => getButlerInboxItem(approval.id)?.status),
    "approved"
  );

  await waitForButlerInboxApprovals();

  const workerMsgs = runAsCaller("alice", () =>
    listMessages("worker-approval-conv")
  );
  assert.equal(workerMsgs.length, 2);
  assert.equal(workerMsgs[0].role, "user");
  assert.equal(workerMsgs[1].role, "assistant");
  assert.equal(workerMsgs[1].status, "done");

  const inbox = runAsCaller("alice", () => listButlerInboxItems({ status: "all" }));
  const followup = inbox.find((i) => i.id !== approval.id);
  assert.ok(followup, "follow-up report should be posted back to Butler Inbox");
  assert.equal(followup.replyConversationId, "butler-origin-conv");
  assert.equal(followup.dispatchId, "dispatch-link-1");
  assert.match(followup.summary, /Continued and finished cleanly/);

  // Lease must be cleanly released on worker-approval-conv.
  assert.equal(
    runAsCaller("alice", () =>
      claimHeadlessConversationSend({
        conversationId: "worker-approval-conv",
        sessionId: "post-approval-claim"
      })
    ),
    true
  );
  runAsCaller("alice", () =>
    releaseHeadlessConversationSend({
      conversationId: "worker-approval-conv",
      sessionId: "post-approval-claim"
    })
  );
});

test("Butler-dispatched worker conversations stay silent until user takeover or proactive-reply failure fallback", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable");
    return;
  }

  const db = makeDb();
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const {
    appendMessage,
    bindConversationNotifier,
    clearConversationButlerSilentUnread,
    getConversation,
    isConversationButlerSilentUnread,
    updateMessage
  } = await import("../dist-electron/cli/conversations.js");
  const {
    BUTLER_SILENT_RUN_PREFIX,
    dispatchButlerTask,
    waitForDispatchedButlerTask,
    clearDispatchedButlerTasksForTest
  } = await import("../dist-electron/cli/butlerTaskDispatcher.js");
  const {
    createButlerInboxItem,
    setButlerProactiveSettings
  } = await import("../dist-electron/cli/butlerStore.js");
  const {
    enqueueButlerInboxProactiveReply,
    resetButlerInboxResponderForTest
  } = await import("../dist-electron/cli/butlerInboxResponder.js");
  const { listCliMembers } = await import("../dist-electron/cli/members.js");
  const { resetOverride, upsertOverride } = await import("../dist-electron/cli/store.js");
  const { runAsCaller } = await import("../dist-electron/cli/callerContext.js");

  const notifications = [];
  bindConversationNotifier((conversationId, options) => {
    notifications.push({ conversationId, silent: Boolean(options?.silent) });
  });

  t.after(() => {
    bindConversationNotifier(null);
    clearDispatchedButlerTasksForTest();
    resetButlerInboxResponderForTest();
    setDbForTest(null);
    db.close();
  });

  const noopAgent = async (_args, onEvent) => {
    onEvent({
      type: "items",
      items: [{ kind: "text", role: "assistant", content: "Done." }]
    });
    onEvent({ type: "done", exitCode: 0 });
  };

  // 1. Default reportToInbox: "always" keeps the worker conversation silent across its lifecycle.
  const silentDispatch = await runAsCaller("alice", () =>
    dispatchButlerTask(
      {
        title: "Silent worker task",
        prompt: "Check health",
        agentId: "cli-codex-acp",
        mode: "research"
      },
      { runAgent: noopAgent }
    )
  );
  await waitForDispatchedButlerTask(silentDispatch.dispatchId);

  assert.equal(silentDispatch.dispatchId.startsWith(BUTLER_SILENT_RUN_PREFIX), true);
  assert.equal(
    runAsCaller("alice", () => getConversation(silentDispatch.conversationId)?.metadata?.butlerSilentUnread),
    true
  );
  assert.equal(isConversationButlerSilentUnread(silentDispatch.conversationId), true);

  const workerEventsBeforeTakeover = notifications.filter(
    (entry) => entry.conversationId === silentDispatch.conversationId
  );
  assert.ok(workerEventsBeforeTakeover.length >= 2);
  assert.equal(workerEventsBeforeTakeover.every((entry) => entry.silent), true);

  // User takeover clears butlerSilentUnread; subsequent updates notify normally.
  assert.equal(clearConversationButlerSilentUnread(silentDispatch.conversationId), true);
  assert.equal(isConversationButlerSilentUnread(silentDispatch.conversationId), false);
  const offsetAfterTakeover = notifications.length;
  appendMessage({
    id: "takeover-user-msg",
    conversationId: silentDispatch.conversationId,
    role: "user",
    status: "done",
    content: "Please continue"
  });
  appendMessage({
    id: "takeover-assistant-msg",
    conversationId: silentDispatch.conversationId,
    role: "assistant",
    status: "running",
    content: "[]"
  });
  updateMessage({ id: "takeover-assistant-msg", status: "done" });
  const takeoverEvents = notifications.slice(offsetAfterTakeover).filter(
    (entry) => entry.conversationId === silentDispatch.conversationId
  );
  assert.equal(takeoverEvents.length, 3);
  assert.equal(takeoverEvents.every((entry) => entry.silent === false), true);

  // 2. reportToInbox: "never" never enables silent suppression or silent prefix.
  const neverDispatch = await runAsCaller("alice", () =>
    dispatchButlerTask(
      {
        title: "No-inbox task",
        prompt: "Run standalone",
        agentId: "cli-codex-acp",
        mode: "research",
        reportToInbox: "never"
      },
      { runAgent: noopAgent }
    )
  );
  await waitForDispatchedButlerTask(neverDispatch.dispatchId);

  assert.equal(neverDispatch.dispatchId.startsWith(BUTLER_SILENT_RUN_PREFIX), false);
  assert.equal(isConversationButlerSilentUnread(neverDispatch.conversationId), false);
  const neverEvents = notifications.filter(
    (entry) => entry.conversationId === neverDispatch.conversationId
  );
  assert.ok(neverEvents.length >= 2);
  assert.equal(neverEvents.every((entry) => entry.silent === false), true);

  // 3. Proactive-reply failure fallback releases silence only when proactive reply was enabled.
  const fallbackDispatch = await runAsCaller("alice", () =>
    dispatchButlerTask(
      {
        title: "Fallback task",
        prompt: "Check alerts",
        agentId: "cli-codex-acp",
        mode: "research"
      },
      { runAgent: noopAgent }
    )
  );
  await waitForDispatchedButlerTask(fallbackDispatch.dispatchId);
  assert.equal(isConversationButlerSilentUnread(fallbackDispatch.conversationId), true);

  const butlerMember = listCliMembers().find((m) => m.id === "cli-butlerbuddy");
  assert.ok(butlerMember);
  upsertOverride({ id: butlerMember.cli.adapter, enabled: false });

  setButlerProactiveSettings({ replyMode: "all", quietHoursEnabled: false });
  const enabledItem = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "alert",
      title: "Fallback alert",
      summary: "Needs user attention",
      conversationId: fallbackDispatch.conversationId
    })
  );
  const countBeforeFallback = notifications.length;
  assert.equal(enqueueButlerInboxProactiveReply(enabledItem), false);
  assert.equal(isConversationButlerSilentUnread(fallbackDispatch.conversationId), false);
  assert.equal(
    notifications
      .slice(countBeforeFallback)
      .some((entry) => entry.conversationId === fallbackDispatch.conversationId && entry.silent === false),
    true,
    "expected non-silent fallback notification when proactive reply fails unexpectedly"
  );

  // When replyMode is 'off', suppression honors the user's mute preference without leaking fallback unread.
  resetOverride(butlerMember.cli.adapter);
  const optOutDispatch = await runAsCaller("alice", () =>
    dispatchButlerTask(
      {
        title: "Opt-out silent task",
        prompt: "Check silently",
        agentId: "cli-codex-acp",
        mode: "research"
      },
      { runAgent: noopAgent }
    )
  );
  await waitForDispatchedButlerTask(optOutDispatch.dispatchId);
  setButlerProactiveSettings({ replyMode: "off", quietHoursEnabled: false });
  const optOutItem = runAsCaller("alice", () =>
    createButlerInboxItem({
      kind: "alert",
      title: "Opted-out alert",
      summary: "Saved only to inbox",
      conversationId: optOutDispatch.conversationId
    })
  );
  const countBeforeOptOut = notifications.length;
  assert.equal(enqueueButlerInboxProactiveReply(optOutItem), false);
  assert.equal(isConversationButlerSilentUnread(optOutDispatch.conversationId), true);
  assert.equal(
    notifications.slice(countBeforeOptOut).some((entry) => entry.conversationId === optOutDispatch.conversationId),
    false
  );
});
