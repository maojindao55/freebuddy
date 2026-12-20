import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("Butler 2.0 MCP tools and skill instructions are wired end to end", () => {
  const mcp = read("electron/mcp/butlerMcpServer.ts");
  const service = read("electron/butlerToolService.ts");
  const skill = read("assets/skills/butlerbuddy/SKILL.md");

  for (const toolName of [
    "freebuddy_memory_list",
    "freebuddy_memory_upsert",
    "freebuddy_memory_delete",
    "freebuddy_inbox_list",
    "freebuddy_inbox_create",
    "freebuddy_inbox_resolve",
    "freebuddy_task_dispatch",
    "freebuddy_task_dispatch_list",
    "freebuddy_task_dispatch_cancel",
    "freebuddy_task_worktree_inspect",
    "freebuddy_task_worktree_apply",
    "freebuddy_task_worktree_cleanup",
    "freebuddy_proactive_settings_set",
    "freebuddy_todo_list",
    "freebuddy_todo_set",
    "freebuddy_daily_brief_get",
    "freebuddy_daily_brief_generate"
  ]) {
    assert.match(mcp, new RegExp(toolName));
    assert.match(skill, new RegExp(toolName));
  }

  for (const action of [
    "memory_list",
    "memory_upsert",
    "memory_delete",
    "inbox_list",
    "inbox_create",
    "inbox_resolve",
    "task_dispatch",
    "task_dispatch_list",
    "task_dispatch_cancel",
    "task_worktree_inspect",
    "task_worktree_apply",
    "task_worktree_cleanup",
    "proactive_settings_set",
    "todo_list",
    "todo_set",
    "daily_brief_get",
    "daily_brief_generate"
  ]) {
    assert.match(service, new RegExp(`case "${action}"`));
  }

  assert.match(mcp, /reportToInbox/);
  assert.match(mcp, /executeProposedAction/);
  assert.match(service, /reportToInbox/);
  assert.match(service, /butlerMemoryCount/);
  assert.match(service, /butlerInboxPendingCount/);
  assert.match(service, /butlerProactiveSettings/);
  assert.match(service, /projects,/);
});

test("Butler memory injection and routine inbox routing are wired into execution paths", () => {
  const ipc = read("electron/cli/ipc.ts");
  const coordinator = read("electron/remote/turnCoordinator.ts");
  const scheduled = read("electron/cli/scheduledTasks.ts");
  const main = read("electron/main.ts");
  const app = read("src/App.tsx");

  assert.match(ipc, /formatButlerMemoryPromptPrefix/);
  assert.match(coordinator, /getButlerMemoryPromptPrefix/);
  assert.match(scheduled, /formatButlerMemoryPromptPrefix/);
  assert.match(scheduled, /createButlerInboxItem/);
  assert.match(scheduled, /on_attention_or_failure/);
  assert.match(main, /scheduleButlerMemoryConsolidation/);
  assert.match(main, /bindButlerInboxChangedNotifier/);
  assert.match(main, /enqueueButlerInboxProactiveReply/);
  assert.match(main, /stopButlerInboxResponder/);
  assert.match(main, /bindButlerMemoriesChangedNotifier/);
  assert.match(main, /butlerBuddy:openInbox/);
  assert.match(main, /butlerBuddy:openConversationInMain/);
  assert.match(app, /onConversationsChanged[\s\S]*?refreshProjects/);

  const acp = read("electron/cli/acpRuntime.ts");
  const service = read("electron/butlerToolService.ts");
  assert.match(acp, /registerButlerToolSession\([\s\S]*?conversationId:\s*args\.conversationId/);
  assert.match(acp, /registerButlerToolSession\([\s\S]*?isProactiveReply:/);
  assert.match(service, /replyConversationId:\s*binding\.conversationId/);
  assert.match(service, /suppressProactiveReply:\s*true/);
});

test("Butler 2.0 UI lives in ButlerBuddy surfaces and Butler conversations without adding sidebar entries", () => {
  const chat = read("src/components/ButlerBuddy/ButlerBuddyChat.tsx");
  const pet = read("src/components/ButlerBuddy/ButlerBuddyPet.tsx");
  const chatView = read("src/components/CLI/ChatView.tsx");
  const scheduledTab = read("src/components/Settings/ScheduledTasksTab.tsx");
  const sidebarNav = read("src/config/sidebarNavigation.ts");
  const preload = read("electron/preload.ts");
  const types = read("src/types/freebuddy.d.ts");

  assert.match(chat, /ButlerInboxPanel/);
  assert.match(chat, /ButlerMemoryPanel/);
  assert.match(chat, /ButlerSkillDistillPanel/);
  assert.match(chat, /onOpenPanel/);
  assert.match(chat, /onMessagesChanged/);

  assert.match(pet, /butler-pet-inbox-badge/);
  assert.match(pet, /openInbox/);

  assert.match(chatView, /BUTLERBUDDY_AGENT_ID/);
  assert.match(chatView, /ButlerCompanionBar/);
  assert.match(chatView, /ButlerProactiveMessageFooter/);

  const inboxPanel = read("src/components/ButlerBuddy/ButlerInboxPanel.tsx");
  const footer = read("src/components/ButlerBuddy/ButlerProactiveMessageFooter.tsx");
  const ipc = read("electron/cli/ipc.ts");
  assert.match(inboxPanel, /updateProactiveSettings/);
  assert.match(inboxPanel, /applyWorktree/);
  assert.match(inboxPanel, /cleanupWorktree/);
  assert.match(footer, /replyMessageId/);
  assert.match(footer, /approveInboxItem/);

  assert.match(scheduledTab, /reportToInbox/);

  assert.doesNotMatch(sidebarNav, /butler|inbox|memory/i);

  assert.match(preload, /butler:listMemories/);
  assert.match(preload, /butler:listInbox/);
  assert.match(preload, /butler:approveInboxItem/);
  assert.match(preload, /butler:setProactiveSettings/);
  assert.match(preload, /butler:applyWorktree/);
  assert.match(preload, /butler:cleanupWorktree/);
  assert.match(preload, /butler:draftSkillFromConversation/);
  assert.match(ipc, /butler:approveInboxItem/);
  assert.match(ipc, /butler:setProactiveSettings/);
  assert.match(ipc, /butler:applyWorktree/);
  assert.match(types, /inboxPendingCount\?: number/);
  assert.match(types, /applyWorktree\(/);
  assert.match(types, /setProactiveSettings\(/);
});
