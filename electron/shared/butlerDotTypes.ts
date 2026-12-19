export type ButlerMemoryCategory = "preference" | "project" | "workflow" | "fact";

export type ButlerMemorySource = "manual" | "butler_tool" | "auto_digest";

export interface ButlerMemoryItem {
  id: string;
  category: ButlerMemoryCategory;
  title: string;
  content: string;
  source: ButlerMemorySource;
  sourceConversationId?: string;
  pinned: boolean;
  enabled: boolean;
  ownerId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ButlerMemoryUpsertInput {
  id?: string;
  category?: ButlerMemoryCategory;
  title: string;
  content: string;
  source?: ButlerMemorySource;
  sourceConversationId?: string;
  pinned?: boolean;
  enabled?: boolean;
}

export type ButlerInboxKind = "approval" | "report" | "alert";

export type ButlerInboxStatus = "pending" | "approved" | "dismissed" | "resolved";

export type ButlerInboxProposedAction =
  | {
      type: "run_prompt";
      label?: string;
      prompt: string;
      conversationId?: string;
      agentId?: string;
      cwd?: string;
    }
  | {
      type: "run_scheduled_task";
      label?: string;
      taskId: string;
    }
  | {
      type: "open_conversation";
      label?: string;
      conversationId: string;
    };

export interface ButlerInboxItem {
  id: string;
  kind: ButlerInboxKind;
  status: ButlerInboxStatus;
  title: string;
  summary: string;
  detail?: string;
  proposedAction?: ButlerInboxProposedAction;
  sourceKind: "butler" | "scheduled_task" | "system";
  sourceTaskId?: string;
  conversationId?: string;
  replyConversationId?: string;
  replyMessageId?: string;
  dispatchId?: string;
  readAt?: string;
  resolvedAt?: string;
  resolutionNote?: string;
  ownerId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ButlerInboxCreateInput {
  kind: ButlerInboxKind;
  title: string;
  summary: string;
  detail?: string;
  proposedAction?: ButlerInboxProposedAction;
  sourceKind?: "butler" | "scheduled_task" | "system";
  sourceTaskId?: string;
  conversationId?: string;
  replyConversationId?: string;
  dispatchId?: string;
  suppressProactiveReply?: boolean;
}

export interface ButlerInboxSummary {
  pendingCount: number;
  unreadCount: number;
  latestPendingTitle?: string;
}

export interface ButlerSkillDraft {
  name: string;
  description: string;
  markdown: string;
  source: "llm" | "heuristic";
}

export type ScheduledTaskInboxPolicy = "always" | "on_attention_or_failure" | "never";

export type ButlerCompanionPanel = "inbox" | "memory" | "distill";

export type ButlerDispatchStatus = "running" | "completed" | "failed" | "cancelled";

export type ButlerWorktreeStatus = "active" | "applied" | "cleaned";

export interface ButlerDispatchedTask {
  dispatchId: string;
  conversationId: string;
  assistantMessageId: string;
  title: string;
  agentId: string;
  agentName: string;
  projectId?: string;
  projectName?: string;
  mode: "write" | "research";
  workspaceMode: "local" | "worktree";
  cwd?: string;
  sourceCwd?: string;
  branch?: string;
  gitRoot?: string;
  worktreeRoot?: string;
  baseCommit?: string;
  worktreeStatus?: ButlerWorktreeStatus;
  reportToInbox: ScheduledTaskInboxPolicy;
  replyConversationId?: string;
  status: ButlerDispatchStatus;
  startedAt: string;
  endedAt?: string;
  error?: string;
  inboxItemId?: string;
}

export interface ButlerWorktreeInspectResult {
  dispatchId: string;
  worktreeRoot: string;
  sourceCwd: string;
  gitRoot: string;
  exists: boolean;
  worktreeStatus: ButlerWorktreeStatus;
  committedCount: number;
  changedFiles: Array<{ status: string; path: string }>;
  diffStat: string;
  diffPreview: string;
  truncated: boolean;
  mainRepoClean: boolean;
}

export interface ButlerWorktreeApplyResult {
  ok: boolean;
  dispatchId: string;
  appliedFiles: string[];
  cleanedUp: boolean;
  worktreeStatus: ButlerWorktreeStatus;
  message: string;
}

export interface ButlerWorktreeCleanupResult {
  ok: boolean;
  dispatchId: string;
  removed: boolean;
  worktreeStatus: ButlerWorktreeStatus;
}

export type ButlerProactiveReplyMode = "all" | "attention_only" | "off";

export interface ButlerProactiveSettings {
  replyMode: ButlerProactiveReplyMode;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
}
