import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { WebContents } from "electron";
import { resolveAgentRunError } from "@freebuddy/agent-runtime";
import {
  appendItems,
  plainAssistantText,
  serializeStreamItemsForPersist
} from "@freebuddy/cli-stream";

import type {
  ButlerDispatchStatus,
  ButlerDispatchedTask,
  ButlerInboxItem,
  ButlerWorktreeApplyResult,
  ButlerWorktreeCleanupResult,
  ButlerWorktreeInspectResult,
  ButlerWorktreeStatus,
  ScheduledTaskInboxPolicy
} from "../shared/butlerDotTypes.js";
import { getActiveAccountContext } from "./accounts/accountContext.js";
import type { CLIAdapterId } from "./adapters.js";
import { applyAgentLanguagePreference } from "./agentLanguage.js";
import { BUTLERBUDDY_AGENT_ID } from "./agentProfiles.js";
import {
  buildPriorConversationPrefix,
  collectReplayData,
  executeCliRunWithLivePersistence,
  latestSessionId,
  settleStreamItems,
  type CliAgentRunner
} from "./butlerRunHelpers.js";
import {
  createButlerInboxItem,
  formatButlerMemoryPromptPrefix,
  getButlerInboxItem,
  notifyButlerInboxRefresh,
  resolveButlerInboxItem
} from "./butlerStore.js";
import { getCallerUserId, isCallerAdmin, runAsCaller } from "./callerContext.js";
import {
  appendMessage,
  clearConversationButlerSilentUnread,
  createConversation,
  isConversationButlerSilentUnread,
  listMessages,
  notifyConversationsChanged,
  notifyMessagesChanged,
  requireOwnedConversation,
  updateMessage
} from "./conversations.js";
import { getDataDir, getDb } from "./db.js";
import { listCliMembers } from "./members.js";
import {
  acceptHeadlessConversationSend,
  acknowledgeConversationSend,
  claimHeadlessConversationSend,
  conversationSendEvent,
  releaseHeadlessConversationSend
} from "./messageQueue.js";
import {
  listProjects,
  resolveWorkspaceRootsForConversation,
  type Project
} from "./projects.js";
import {
  finishDesktopRunForMessage,
  onDesktopRunEvent,
  startDesktopRun
} from "../remote/desktopRuns.js";
import { type CliRunArgs } from "./runtimeShared.js";
import { parseRoutineInboxOutput } from "./scheduledTaskUtils.js";
import { getLanguage } from "./settings.js";
import { getToolSession } from "./store.js";
import {
  applyTaskWorktreeChanges,
  inspectTaskWorkspace,
  inspectTaskWorktreeChanges,
  prepareTaskWorkspace,
  removeTaskWorktree,
  type PreparedTaskWorkspace,
  type TaskWorkspaceMode
} from "./taskWorkspace.js";

const execFileAsync = promisify(execFile);

const GIT_STATUS_TIMEOUT_MS = 5_000;
const APPROVAL_CLAIM_RETRY_MS = 250;
const APPROVAL_CLAIM_MAX_RETRIES = 40;

export const BUTLER_SILENT_RUN_PREFIX = "butler-bg-";

export type ButlerDispatchWorkspaceChoice = "auto" | "worktree" | "local";
export type ButlerDispatchMode = "write" | "research";
export type { ButlerDispatchStatus };

export interface DispatchButlerTaskInput {
  title: string;
  prompt: string;
  agentId: string;
  projectId?: string;
  projectName?: string;
  cwd?: string;
  workspaceMode?: ButlerDispatchWorkspaceChoice;
  branch?: string;
  mode?: ButlerDispatchMode;
  reportToInbox?: ScheduledTaskInboxPolicy;
  replyConversationId?: string;
  skillIds?: string[];
  configOptionOverrides?: Record<string, string>;
}

export type PublicButlerDispatchedTask = ButlerDispatchedTask;

interface ButlerDispatchedTaskRecord extends ButlerDispatchedTask {
  ownerId: string | null;
}

interface DispatchedTaskRow {
  dispatch_id: string;
  conversation_id: string;
  assistant_message_id: string;
  title: string;
  agent_id: string;
  agent_name: string;
  project_id: string | null;
  project_name: string | null;
  mode: string;
  workspace_mode: string;
  cwd: string | null;
  source_cwd: string | null;
  branch: string | null;
  git_root: string | null;
  worktree_root: string | null;
  base_commit: string | null;
  worktree_status: string | null;
  report_to_inbox: string;
  reply_conversation_id: string | null;
  status: string;
  started_at: string;
  ended_at: string | null;
  error: string | null;
  inbox_item_id: string | null;
  owner_id: string | null;
}

export type ButlerDispatchAgentRunner = CliAgentRunner;

const inFlightPromises = new Map<string, Promise<void>>();
const cancelledDispatches = new Set<string>();
const inFlightApprovalPromises = new Map<string, Promise<void>>();

function getWorktreeBaseDir(): string {
  return path.join(getDataDir(), "task-worktrees");
}

function publicDispatchedTask(
  record: ButlerDispatchedTaskRecord
): PublicButlerDispatchedTask {
  const { ownerId: _ownerId, ...rest } = record;
  return { ...rest };
}

function normalizeDispatchStatus(raw: string): ButlerDispatchStatus {
  if (
    raw === "running" ||
    raw === "completed" ||
    raw === "failed" ||
    raw === "cancelled"
  ) {
    return raw;
  }
  return "failed";
}

function normalizeWorktreeStatus(
  raw: string | null,
  workspaceMode: TaskWorkspaceMode
): ButlerWorktreeStatus | undefined {
  if (raw === "active" || raw === "applied" || raw === "cleaned") {
    return raw;
  }
  return workspaceMode === "worktree" ? "active" : undefined;
}

function rowToDispatchedTask(row: DispatchedTaskRow): ButlerDispatchedTaskRecord {
  const workspaceMode: TaskWorkspaceMode =
    row.workspace_mode === "worktree" ? "worktree" : "local";
  const mode: ButlerDispatchMode =
    row.mode === "research" ? "research" : "write";
  const reportToInbox: ScheduledTaskInboxPolicy =
    row.report_to_inbox === "never" ||
    row.report_to_inbox === "on_attention_or_failure" ||
    row.report_to_inbox === "always"
      ? row.report_to_inbox
      : "always";
  const worktreeStatus = normalizeWorktreeStatus(
    row.worktree_status,
    workspaceMode
  );

  return {
    dispatchId: row.dispatch_id,
    conversationId: row.conversation_id,
    assistantMessageId: row.assistant_message_id,
    title: row.title,
    agentId: row.agent_id,
    agentName: row.agent_name,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.project_name ? { projectName: row.project_name } : {}),
    mode,
    workspaceMode,
    ...(row.cwd ? { cwd: row.cwd } : {}),
    ...(row.source_cwd ? { sourceCwd: row.source_cwd } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.git_root ? { gitRoot: row.git_root } : {}),
    ...(row.worktree_root ? { worktreeRoot: row.worktree_root } : {}),
    ...(row.base_commit ? { baseCommit: row.base_commit } : {}),
    ...(worktreeStatus ? { worktreeStatus } : {}),
    reportToInbox,
    ...(row.reply_conversation_id
      ? { replyConversationId: row.reply_conversation_id }
      : {}),
    status: normalizeDispatchStatus(row.status),
    startedAt: row.started_at,
    ...(row.ended_at ? { endedAt: row.ended_at } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.inbox_item_id ? { inboxItemId: row.inbox_item_id } : {}),
    ownerId: row.owner_id
  };
}

function insertDispatchedTaskRow(record: ButlerDispatchedTaskRecord): void {
  getDb()
    .prepare(
      `INSERT INTO butler_dispatched_tasks (
         dispatch_id, conversation_id, assistant_message_id, title,
         agent_id, agent_name, project_id, project_name, mode, workspace_mode,
         cwd, source_cwd, branch, git_root, worktree_root, base_commit,
         worktree_status, report_to_inbox, reply_conversation_id, status,
         started_at, ended_at, error, inbox_item_id, owner_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      record.dispatchId,
      record.conversationId,
      record.assistantMessageId,
      record.title,
      record.agentId,
      record.agentName,
      record.projectId ?? null,
      record.projectName ?? null,
      record.mode,
      record.workspaceMode,
      record.cwd ?? null,
      record.sourceCwd ?? null,
      record.branch ?? null,
      record.gitRoot ?? null,
      record.worktreeRoot ?? null,
      record.baseCommit ?? null,
      record.worktreeStatus ?? null,
      record.reportToInbox,
      record.replyConversationId ?? null,
      record.status,
      record.startedAt,
      record.endedAt ?? null,
      record.error ?? null,
      record.inboxItemId ?? null,
      record.ownerId ?? null
    );
}

function updateDispatchedTaskRow(
  dispatchId: string,
  patch: {
    status?: ButlerDispatchStatus;
    endedAt?: string;
    error?: string | null;
    inboxItemId?: string | null;
    worktreeStatus?: ButlerWorktreeStatus;
  }
): void {
  const fields: string[] = [];
  const params: unknown[] = [];
  if (patch.status !== undefined) {
    fields.push("status = ?");
    params.push(patch.status);
  }
  if (patch.endedAt !== undefined) {
    fields.push("ended_at = ?");
    params.push(patch.endedAt);
  }
  if (patch.error !== undefined) {
    fields.push("error = ?");
    params.push(patch.error);
  }
  if (patch.inboxItemId !== undefined) {
    fields.push("inbox_item_id = ?");
    params.push(patch.inboxItemId);
  }
  if (patch.worktreeStatus !== undefined) {
    fields.push("worktree_status = ?");
    params.push(patch.worktreeStatus);
  }
  if (fields.length === 0) return;
  params.push(dispatchId);
  getDb()
    .prepare(
      `UPDATE butler_dispatched_tasks SET ${fields.join(", ")} WHERE dispatch_id = ?`
    )
    .run(...params);
}

function getDispatchedTaskRecord(
  dispatchId: string
): ButlerDispatchedTaskRecord | undefined {
  const trimmed = dispatchId.trim();
  if (!trimmed) return undefined;
  const row = getDb()
    .prepare("SELECT * FROM butler_dispatched_tasks WHERE dispatch_id = ?")
    .get(trimmed) as DispatchedTaskRow | undefined;
  if (!row) return undefined;
  const caller = getCallerUserId();
  if (caller !== null && !isCallerAdmin() && row.owner_id !== caller) {
    return undefined;
  }
  return rowToDispatchedTask(row);
}

function createDefaultRunner(
  webContents: WebContents | undefined
): ButlerDispatchAgentRunner {
  return async (args, onEvent) => {
    // Dynamic import avoids circular initialization:
    // runtime -> acpRuntime -> butlerToolService -> butlerTaskDispatcher
    const { cliRun } = await import("./runtime.js");
    await cliRun(webContents, args, onEvent);
  };
}

function canonicalFolderKeys(folderPath: string): string[] {
  const resolved = path.resolve(folderPath).toLowerCase();
  const keys = [resolved];
  try {
    const real = fs.realpathSync.native(folderPath).toLowerCase();
    if (real !== resolved) keys.push(real);
  } catch {
    // Directory may not exist yet or be inaccessible; resolved path is sufficient.
  }
  return keys;
}

function resolveTargetProject(input: {
  projectId?: string;
  projectName?: string;
  cwd?: string;
}): Project | undefined {
  const projects = listProjects();
  const projectId = input.projectId?.trim();
  if (projectId) {
    const found = projects.find((p) => p.id === projectId);
    if (!found) {
      throw new Error(`Project "${projectId}" not found.`);
    }
    return found;
  }

  const projectName = input.projectName?.trim();
  if (projectName) {
    const query = projectName.toLowerCase();
    let matches = projects.filter((p) => p.name.trim().toLowerCase() === query);
    if (matches.length === 0) {
      matches = projects.filter((p) =>
        p.name.trim().toLowerCase().includes(query)
      );
    }
    if (matches.length === 0) {
      const available = projects.map((p) => p.name).join(", ") || "(none)";
      throw new Error(
        `Project "${projectName}" not found. Available projects: ${available}`
      );
    }
    if (matches.length > 1) {
      const list = matches.map((p) => `${p.name} (${p.id})`).join(", ");
      throw new Error(
        `Multiple projects matched "${projectName}": ${list}; pass projectId.`
      );
    }
    return matches[0];
  }

  const cwd = input.cwd?.trim();
  if (cwd) {
    const targetKeys = new Set(canonicalFolderKeys(cwd));
    for (const project of projects) {
      for (const folder of project.folders) {
        if (canonicalFolderKeys(folder).some((key) => targetKeys.has(key))) {
          return project;
        }
      }
    }
  }

  return undefined;
}

async function collectWorktreeChangesSummary(
  worktreeRoot: string
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", worktreeRoot, "status", "--porcelain"],
      {
        encoding: "utf8",
        timeout: GIT_STATUS_TIMEOUT_MS,
        windowsHide: true
      }
    );
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);
    if (lines.length === 0) {
      return `Worktree: ${worktreeRoot}\nWorking tree clean (no modified files).`;
    }
    const preview = lines.slice(0, 15).join("\n");
    const overflow =
      lines.length > 15 ? `\n… and ${lines.length - 15} more file(s)` : "";
    return `Worktree: ${worktreeRoot}\nChanged files (${lines.length}):\n${preview}${overflow}`;
  } catch {
    return `Worktree: ${worktreeRoot}`;
  }
}

function buildWorkerPrompt(input: {
  prompt: string;
  agentId: string;
  preparedWorkspace?: PreparedTaskWorkspace;
  reportToInbox: ScheduledTaskInboxPolicy;
}): string {
  const prefixes: string[] = [];
  if (input.agentId === BUTLERBUDDY_AGENT_ID) {
    const memoryPrefix = formatButlerMemoryPromptPrefix();
    if (memoryPrefix) prefixes.push(memoryPrefix.trimEnd());
  }
  if (input.preparedWorkspace?.mode === "worktree") {
    const branchLabel = input.preparedWorkspace.branch
      ? ` (${input.preparedWorkspace.branch})`
      : "";
    prefixes.push(
      `[Isolated Git Worktree] You are executing in an isolated Git worktree (${input.preparedWorkspace.cwd}) branched from ${input.preparedWorkspace.sourceCwd}${branchLabel}. Your edits will not affect the user's active checkout. Do not push to remote repositories unless explicitly approved.`
    );
  }

  const suffixes: string[] = [];
  if (input.reportToInbox === "on_attention_or_failure") {
    suffixes.push(
      "[Routine Inbox Policy]\nOnly escalate to the user's Butler Inbox when attention or approval is needed. If everything inspected is healthy and requires no user action, end your final response with [NO_ACTION_NEEDED]. If a high-stakes action requires user sign-off, include [NEEDS_APPROVAL] and clearly state the proposed decision."
    );
  } else {
    suffixes.push(
      "[Butler Dispatch Policy]\nExecute the task autonomously and verify your work. If an external or destructive action requires user sign-off before proceeding, stop at that boundary and include [NEEDS_APPROVAL] with your concrete proposed action. End with a concise summary."
    );
  }

  return [...prefixes, input.prompt, ...suffixes].join("\n\n");
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function deletePlaceholderMessage(messageId: string): void {
  try {
    getDb()
      .prepare("DELETE FROM conversation_messages WHERE id = ?")
      .run(messageId);
  } catch {
    try {
      updateMessage({ id: messageId, status: "failed" });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function releaseSilentWorkerUnreadOnFallback(conversationId: string): void {
  if (clearConversationButlerSilentUnread(conversationId)) {
    notifyMessagesChanged(conversationId, { silent: false });
  }
}

export function waitForDispatchedButlerTask(dispatchId: string): Promise<void> {
  return inFlightPromises.get(dispatchId) ?? Promise.resolve();
}

export async function waitForButlerInboxApprovals(): Promise<void> {
  while (inFlightApprovalPromises.size > 0) {
    await Promise.all(Array.from(inFlightApprovalPromises.values()));
  }
}

export function clearDispatchedButlerTasksForTest(): void {
  inFlightPromises.clear();
  cancelledDispatches.clear();
  inFlightApprovalPromises.clear();
}

export function getDispatchedButlerTask(
  dispatchId: string
): PublicButlerDispatchedTask | undefined {
  const record = getDispatchedTaskRecord(dispatchId);
  return record ? publicDispatchedTask(record) : undefined;
}

export function listDispatchedButlerTasks(options?: {
  status?: ButlerDispatchStatus | "all";
  limit?: number;
}): PublicButlerDispatchedTask[] {
  const caller = getCallerUserId();
  const restrictOwner = caller !== null && !isCallerAdmin();
  const statusFilter =
    options?.status && options.status !== "all" ? options.status : undefined;
  const limit =
    typeof options?.limit === "number" && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(100, Math.trunc(options.limit)))
      : 30;

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (restrictOwner) {
    clauses.push("owner_id = ?");
    params.push(caller);
  }
  if (statusFilter) {
    clauses.push("status = ?");
    params.push(statusFilter);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(limit);

  const rows = getDb()
    .prepare(
      `SELECT * FROM butler_dispatched_tasks
       ${whereSql}
       ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, started_at DESC
       LIMIT ?`
    )
    .all(...params) as DispatchedTaskRow[];
  return rows.map((row) => publicDispatchedTask(rowToDispatchedTask(row)));
}

/**
 * Dispatches an asynchronous background worker conversation directly via `cliRun`
 * (optionally isolated in a Git worktree), persists the dispatch record, and
 * delivers its outcome to Butler Inbox.
 */
export async function dispatchButlerTask(
  input: DispatchButlerTaskInput,
  options?: {
    webContents?: WebContents;
    runAgent?: ButlerDispatchAgentRunner;
  }
): Promise<PublicButlerDispatchedTask> {
  const title = String(input.title ?? "").trim().slice(0, 160);
  if (!title) throw new Error("Task title is required.");
  const prompt = String(input.prompt ?? "").trim();
  if (!prompt) throw new Error("Task prompt is required.");

  const agentId = String(input.agentId ?? "").trim();
  const member = listCliMembers().find(
    (candidate) => candidate.id === agentId && candidate.enabled !== false
  );
  if (!member) {
    throw new Error("Selected agent is unavailable or disabled.");
  }

  const mode: ButlerDispatchMode =
    input.mode === "research" ? "research" : "write";
  const workspaceChoice: ButlerDispatchWorkspaceChoice =
    input.workspaceMode === "worktree" || input.workspaceMode === "local"
      ? input.workspaceMode
      : "auto";
  const reportToInbox: ScheduledTaskInboxPolicy =
    input.reportToInbox === "never" ||
    input.reportToInbox === "on_attention_or_failure" ||
    input.reportToInbox === "always"
      ? input.reportToInbox
      : "always";
  const replyConversationId =
    typeof input.replyConversationId === "string" &&
    input.replyConversationId.trim()
      ? input.replyConversationId.trim()
      : undefined;

  const explicitCwd =
    typeof input.cwd === "string" && input.cwd.trim()
      ? input.cwd.trim()
      : undefined;
  const matchedProject = resolveTargetProject({
    projectId: input.projectId,
    projectName: input.projectName,
    cwd: explicitCwd
  });

  const rawCwd = explicitCwd || matchedProject?.primaryPath;
  if (workspaceChoice === "worktree" && !rawCwd) {
    throw new Error(
      "A working directory (cwd) or project is required when workspaceMode is 'worktree'."
    );
  }

  let preparedWorkspace: PreparedTaskWorkspace | undefined;
  if (rawCwd) {
    if (!path.isAbsolute(rawCwd)) {
      throw new Error("cwd must be an absolute directory path.");
    }
    try {
      if (!fs.statSync(rawCwd).isDirectory()) {
        throw new Error("not a directory");
      }
    } catch {
      throw new Error(`Working directory is unavailable: ${rawCwd}`);
    }

    let targetWorkspaceMode: TaskWorkspaceMode;
    if (workspaceChoice === "worktree") {
      targetWorkspaceMode = "worktree";
    } else if (workspaceChoice === "local") {
      targetWorkspaceMode = "local";
    } else if (mode === "write") {
      const gitInfo = await inspectTaskWorkspace(rawCwd);
      targetWorkspaceMode = gitInfo.isGitRepository ? "worktree" : "local";
    } else {
      targetWorkspaceMode = "local";
    }

    const taskKey = `butler-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    preparedWorkspace = await prepareTaskWorkspace(
      {
        cwd: rawCwd,
        mode: targetWorkspaceMode,
        ...(input.branch?.trim() ? { branch: input.branch.trim() } : {}),
        taskKey
      },
      getWorktreeBaseDir()
    );
  }

  const callerId = getCallerUserId();
  const silentUnread = reportToInbox !== "never";
  const dispatchId = silentUnread
    ? `${BUTLER_SILENT_RUN_PREFIX}${randomUUID()}`
    : randomUUID();
  const conversationId = randomUUID();
  const userMessageId = randomUUID();
  const assistantMessageId = randomUUID();
  const startedAt = new Date().toISOString();
  const effectiveCwd = preparedWorkspace?.cwd ?? rawCwd;

  const metadata: Record<string, unknown> = {
    dispatchedByButler: true,
    butlerDispatchId: dispatchId,
    ...(silentUnread ? { butlerSilentUnread: true } : {}),
    ...(preparedWorkspace
      ? {
          taskWorkspace: {
            mode: preparedWorkspace.mode,
            sourceCwd: preparedWorkspace.sourceCwd,
            ...(preparedWorkspace.branch
              ? { branch: preparedWorkspace.branch }
              : {}),
            ...(preparedWorkspace.gitRoot
              ? { gitRoot: preparedWorkspace.gitRoot }
              : {}),
            ...(preparedWorkspace.worktreeRoot
              ? { worktreeRoot: preparedWorkspace.worktreeRoot }
              : {}),
            ...(preparedWorkspace.baseCommit
              ? { baseCommit: preparedWorkspace.baseCommit }
              : {})
          }
        }
      : {})
  };

  const mergedSkillIds = Array.from(
    new Set([
      ...(member.cli.skillIds ?? []),
      ...(input.skillIds?.map((id) => id.trim()).filter(Boolean) ?? [])
    ])
  );

  const createdConv = createConversation({
    id: conversationId,
    title,
    titleSource: "user",
    agentId: member.id,
    agentName: member.name,
    adapter: member.cli.adapter,
    cwd: effectiveCwd,
    ...(matchedProject ? { projectId: matchedProject.id } : {}),
    approvalMode: "auto",
    metadata,
    ...(mergedSkillIds.length > 0 ? { skillIds: mergedSkillIds } : {}),
    ...(input.configOptionOverrides
      ? { configOptionOverrides: input.configOptionOverrides }
      : {})
  });
  appendMessage({
    id: userMessageId,
    conversationId,
    role: "user",
    status: "done",
    content: prompt,
    agentId: member.id,
    agentName: member.name,
    adapter: member.cli.adapter
  });
  appendMessage({
    id: assistantMessageId,
    conversationId,
    role: "assistant",
    status: "running",
    content: "[]",
    taskId: dispatchId,
    agentId: member.id,
    agentName: member.name,
    adapter: member.cli.adapter
  });
  notifyConversationsChanged();

  const workerPrompt = buildWorkerPrompt({
    prompt,
    agentId: member.id,
    preparedWorkspace,
    reportToInbox
  });

  const runArgs: CliRunArgs = {
    sessionId: dispatchId,
    conversationId,
    agentId: member.id,
    agentName: member.name,
    adapter: member.cli.adapter as CLIAdapterId,
    binary: member.cli.binary,
    extraArgs: member.cli.extraArgs,
    env: member.cli.env,
    ...(input.configOptionOverrides
      ? { configOptionOverrides: input.configOptionOverrides }
      : {}),
    prompt: applyAgentLanguagePreference(workerPrompt, getLanguage()),
    cwd: effectiveCwd,
    workspaceRoots: resolveWorkspaceRootsForConversation(createdConv),
    workspaceAccess: mode === "research" ? "read-only" : "read-write",
    approvalMode: "auto",
    toolSessionScope: `conversation:${conversationId}`,
    resumeToolSession: false,
    userMessageId,
    skills: createdConv.skillSnapshot,
    announceSkills: true
  };

  const runner =
    options?.runAgent ?? createDefaultRunner(options?.webContents);

  const workspaceMode: TaskWorkspaceMode = preparedWorkspace?.mode ?? "local";
  const worktreeStatus: ButlerWorktreeStatus | undefined =
    workspaceMode === "worktree" ? "active" : undefined;

  const record: ButlerDispatchedTaskRecord = {
    dispatchId,
    conversationId,
    assistantMessageId,
    title,
    agentId: member.id,
    agentName: member.name,
    ...(createdConv.projectId ? { projectId: createdConv.projectId } : {}),
    ...(matchedProject ? { projectName: matchedProject.name } : {}),
    mode,
    workspaceMode,
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(preparedWorkspace?.sourceCwd
      ? { sourceCwd: preparedWorkspace.sourceCwd }
      : {}),
    ...(preparedWorkspace?.branch ? { branch: preparedWorkspace.branch } : {}),
    ...(preparedWorkspace?.gitRoot
      ? { gitRoot: preparedWorkspace.gitRoot }
      : {}),
    ...(preparedWorkspace?.worktreeRoot
      ? { worktreeRoot: preparedWorkspace.worktreeRoot }
      : {}),
    ...(preparedWorkspace?.baseCommit
      ? { baseCommit: preparedWorkspace.baseCommit }
      : {}),
    ...(worktreeStatus ? { worktreeStatus } : {}),
    reportToInbox,
    ...(replyConversationId ? { replyConversationId } : {}),
    status: "running",
    startedAt,
    ownerId: callerId
  };

  insertDispatchedTaskRow(record);
  notifyButlerInboxRefresh("dispatch");

  const executeBackground = async (): Promise<void> => {
    let desktopRunStarted = false;
    try {
      try {
        startDesktopRun({
          runId: dispatchId,
          conversationId,
          ownerId: callerId ?? undefined,
          agentId: member.id,
          cwd: effectiveCwd,
          workspaceRoots: runArgs.workspaceRoots,
          startedAt
        });
        desktopRunStarted = true;
      } catch {
        // Best-effort remote tracking.
      }
      const { items, errored, exitCode, thrownError } =
        await executeCliRunWithLivePersistence({
          assistantMessageId,
          runArgs,
          runner,
          ...(desktopRunStarted
            ? {
                onRawEvent: (event) => {
                  if (!cancelledDispatches.has(dispatchId)) {
                    onDesktopRunEvent(dispatchId, event);
                  }
                }
              }
            : {}),
          shouldSkipLivePersist: () => cancelledDispatches.has(dispatchId)
        });

      if (cancelledDispatches.has(dispatchId)) {
        try {
          updateMessage({
            id: assistantMessageId,
            status: "killed",
            content: serializeStreamItemsForPersist(settleStreamItems(items, true))
          });
        } catch {
          // Best-effort cancelled persistence.
        }
        try {
          finishDesktopRunForMessage(assistantMessageId, "killed");
        } catch {
          // Best-effort remote tracking.
        }
        updateDispatchedTaskRow(dispatchId, {
          status: "cancelled",
          endedAt: new Date().toISOString(),
          error: "Cancelled by user"
        });
        notifyConversationsChanged(conversationId);
        notifyButlerInboxRefresh("dispatch");
        return;
      }

      if (thrownError !== null) {
        const message =
          thrownError instanceof Error
            ? thrownError.message
            : String(thrownError);
        const withError = appendItems(
          settleStreamItems(items, true),
          message ? [{ kind: "error", message, terminal: true }] : []
        );
        try {
          updateMessage({
            id: assistantMessageId,
            status: "failed",
            content: serializeStreamItemsForPersist(withError)
          });
        } catch {
          // Best-effort failure persistence.
        }
        try {
          finishDesktopRunForMessage(assistantMessageId, "failed");
        } catch {
          // Best-effort remote tracking.
        }
        const endedAt = new Date().toISOString();
        updateDispatchedTaskRow(dispatchId, {
          status: "failed",
          endedAt,
          error: message
        });
        notifyConversationsChanged(conversationId);

        if (reportToInbox !== "never") {
          try {
            const inboxItem = createButlerInboxItem({
              kind: "alert",
              title,
              summary: message || "Dispatched background task failed",
              sourceKind: "butler",
              conversationId,
              dispatchId,
              ...(replyConversationId ? { replyConversationId } : {}),
              proposedAction: {
                type: "open_conversation",
                conversationId
              }
            });
            updateDispatchedTaskRow(dispatchId, { inboxItemId: inboxItem.id });
          } catch {
            // Best-effort inbox alert.
            if (silentUnread) {
              releaseSilentWorkerUnreadOnFallback(conversationId);
            }
          }
        }
        notifyButlerInboxRefresh("dispatch");
        return;
      }

      const terminalError = resolveAgentRunError(items, errored, exitCode);
      const failed = terminalError !== null;
      const finalItems = settleStreamItems(items, failed);

      updateMessage({
        id: assistantMessageId,
        status: failed ? "failed" : "done",
        content: serializeStreamItemsForPersist(finalItems)
      });
      try {
        finishDesktopRunForMessage(
          assistantMessageId,
          failed ? "failed" : "done"
        );
      } catch {
        // Best-effort remote tracking.
      }
      notifyConversationsChanged(conversationId);

      if (failed) {
        const endedAt = new Date().toISOString();
        const errorText = terminalError || "Background task failed.";
        updateDispatchedTaskRow(dispatchId, {
          status: "failed",
          endedAt,
          error: errorText
        });

        if (reportToInbox !== "never") {
          try {
            const inboxItem = createButlerInboxItem({
              kind: "alert",
              title,
              summary: errorText,
              sourceKind: "butler",
              conversationId,
              dispatchId,
              ...(replyConversationId ? { replyConversationId } : {}),
              proposedAction: {
                type: "open_conversation",
                conversationId
              }
            });
            updateDispatchedTaskRow(dispatchId, { inboxItemId: inboxItem.id });
          } catch {
            // Best-effort inbox alert.
            if (silentUnread) {
              releaseSilentWorkerUnreadOnFallback(conversationId);
            }
          }
        }
        notifyButlerInboxRefresh("dispatch");
        return;
      }

      const rawOutput = plainAssistantText(finalItems).trim();
      const worktreeChangesSummary =
        preparedWorkspace?.mode === "worktree" && preparedWorkspace.worktreeRoot
          ? await collectWorktreeChangesSummary(preparedWorkspace.worktreeRoot)
          : undefined;

      const endedAt = new Date().toISOString();
      updateDispatchedTaskRow(dispatchId, {
        status: "completed",
        endedAt
      });

      if (reportToInbox !== "never") {
        const parsed = parseRoutineInboxOutput(rawOutput, title);
        if (
          !(reportToInbox === "on_attention_or_failure" && parsed.noActionNeeded)
        ) {
          const detail =
            [parsed.detail, worktreeChangesSummary]
              .filter(Boolean)
              .join("\n\n---\n") || undefined;
          try {
            const inboxItem = createButlerInboxItem({
              kind: parsed.needsApproval ? "approval" : "report",
              title,
              summary: parsed.summary,
              ...(detail ? { detail } : {}),
              sourceKind: "butler",
              conversationId,
              dispatchId,
              ...(replyConversationId ? { replyConversationId } : {}),
              proposedAction: parsed.needsApproval
                ? {
                    type: "run_prompt",
                    prompt:
                      "Approved. Please proceed with the proposed action you outlined above.",
                    conversationId
                  }
                : {
                    type: "open_conversation",
                    conversationId
                  }
            });
            updateDispatchedTaskRow(dispatchId, { inboxItemId: inboxItem.id });
          } catch {
            // Best-effort inbox notification must not crash background worker.
            if (silentUnread) {
              releaseSilentWorkerUnreadOnFallback(conversationId);
            }
          }
        }
      }
      notifyButlerInboxRefresh("dispatch");
    } finally {
      cancelledDispatches.delete(dispatchId);
    }
  };

  const bgPromise = (
    callerId ? runAsCaller(callerId, executeBackground) : executeBackground()
  ).finally(() => {
    inFlightPromises.delete(dispatchId);
  });
  inFlightPromises.set(dispatchId, bgPromise);

  return publicDispatchedTask(record);
}

/** Cancel a running background dispatch and mark its worker turn killed. */
export async function cancelDispatchedButlerTask(
  dispatchId: string,
  options?: { killSession?: (sessionId: string) => boolean }
): Promise<PublicButlerDispatchedTask> {
  const existing = getDispatchedTaskRecord(dispatchId);
  if (!existing) {
    throw new Error(`Dispatched task "${dispatchId}" not found.`);
  }
  if (existing.status !== "running") {
    return publicDispatchedTask(existing);
  }

  cancelledDispatches.add(existing.dispatchId);
  const endedAt = new Date().toISOString();
  updateDispatchedTaskRow(existing.dispatchId, {
    status: "cancelled",
    endedAt,
    error: "Cancelled by user"
  });
  try {
    updateMessage({
      id: existing.assistantMessageId,
      status: "killed"
    });
  } catch {
    // Best-effort status update.
  }
  try {
    finishDesktopRunForMessage(existing.assistantMessageId, "killed");
  } catch {
    // Best-effort remote tracking.
  }

  try {
    if (options?.killSession) {
      options.killSession(existing.dispatchId);
    } else {
      const { cliKill } = await import("./runtime.js");
      cliKill(existing.dispatchId);
    }
  } catch {
    // Best-effort process kill.
  }

  try {
    notifyConversationsChanged(existing.conversationId);
  } catch {
    // Best-effort UI notification.
  }
  notifyButlerInboxRefresh("dispatch");

  return getDispatchedButlerTask(existing.dispatchId) ?? publicDispatchedTask({
    ...existing,
    status: "cancelled",
    endedAt,
    error: "Cancelled by user"
  });
}

function requireWorktreeDispatch(
  dispatchId: string
): ButlerDispatchedTaskRecord {
  const record = getDispatchedTaskRecord(dispatchId);
  if (!record) {
    throw new Error(`Dispatched task "${dispatchId}" not found.`);
  }
  if (
    record.workspaceMode !== "worktree" ||
    !record.worktreeRoot ||
    !record.sourceCwd
  ) {
    throw new Error(
      `Dispatched task "${dispatchId}" does not use an isolated Git worktree.`
    );
  }
  return record;
}

/** Inspect file changes and diff inside a dispatched task's isolated Git worktree. */
export async function inspectDispatchedTaskWorktree(
  dispatchId: string
): Promise<ButlerWorktreeInspectResult> {
  const record = requireWorktreeDispatch(dispatchId);
  const inspected = await inspectTaskWorktreeChanges({
    worktreeRoot: record.worktreeRoot!,
    sourceCwd: record.sourceCwd!,
    gitRoot: record.gitRoot,
    baseCommit: record.baseCommit,
    worktreeBaseDir: getWorktreeBaseDir()
  });
  const worktreeStatus: ButlerWorktreeStatus =
    record.worktreeStatus ?? (inspected.exists ? "active" : "cleaned");
  return {
    dispatchId: record.dispatchId,
    worktreeRoot: record.worktreeRoot!,
    sourceCwd: record.sourceCwd!,
    gitRoot: inspected.gitRoot,
    exists: inspected.exists,
    worktreeStatus,
    committedCount: inspected.committedCount,
    changedFiles: inspected.changedFiles,
    diffStat: inspected.diffStat,
    diffPreview: inspected.diffPreview,
    truncated: inspected.truncated,
    mainRepoClean: inspected.mainRepoClean
  };
}

/** Apply changes from a dispatched task's Git worktree back into its source repository. */
export async function applyDispatchedTaskWorktree(
  dispatchId: string,
  options?: { allowDirtyTarget?: boolean; cleanupAfterApply?: boolean }
): Promise<ButlerWorktreeApplyResult> {
  const record = requireWorktreeDispatch(dispatchId);
  if (record.status === "running") {
    throw new Error(
      "Cannot apply worktree changes while task is still running; cancel or wait for completion first."
    );
  }
  const result = await applyTaskWorktreeChanges({
    worktreeRoot: record.worktreeRoot!,
    sourceCwd: record.sourceCwd!,
    gitRoot: record.gitRoot,
    baseCommit: record.baseCommit,
    worktreeBaseDir: getWorktreeBaseDir(),
    allowDirtyTarget: options?.allowDirtyTarget,
    cleanupAfterApply: options?.cleanupAfterApply
  });

  const nextStatus: ButlerWorktreeStatus = result.cleanedUp
    ? "cleaned"
    : result.appliedFiles.length > 0
      ? "applied"
      : record.worktreeStatus ?? "active";
  if (result.appliedFiles.length > 0 || result.cleanedUp) {
    updateDispatchedTaskRow(record.dispatchId, { worktreeStatus: nextStatus });
  }
  notifyButlerInboxRefresh("dispatch");

  return {
    ok: true,
    dispatchId: record.dispatchId,
    appliedFiles: result.appliedFiles,
    cleanedUp: result.cleanedUp,
    worktreeStatus: nextStatus,
    message: result.message
  };
}

/** Remove a completed/failed/cancelled task's isolated Git worktree from disk. */
export async function cleanupDispatchedTaskWorktree(
  dispatchId: string
): Promise<ButlerWorktreeCleanupResult> {
  const record = requireWorktreeDispatch(dispatchId);
  if (record.status === "running") {
    throw new Error(
      "Cannot clean up worktree while task is still running; cancel it first."
    );
  }
  const removedResult = await removeTaskWorktree({
    worktreeRoot: record.worktreeRoot!,
    sourceCwd: record.sourceCwd,
    gitRoot: record.gitRoot,
    worktreeBaseDir: getWorktreeBaseDir()
  });
  updateDispatchedTaskRow(record.dispatchId, { worktreeStatus: "cleaned" });
  notifyButlerInboxRefresh("dispatch");

  return {
    ok: true,
    dispatchId: record.dispatchId,
    removed: removedResult.removed,
    worktreeStatus: "cleaned"
  };
}

/**
 * Approve an Inbox item and execute its proposed action headlessly in the
 * background without hijacking or switching the user's active conversation view.
 */
export async function approveAndRunButlerInboxItem(
  input: { id: string; resolutionNote?: string },
  options?: {
    webContents?: WebContents;
    runAgent?: ButlerDispatchAgentRunner;
  }
): Promise<{
  item: ButlerInboxItem;
  executed: boolean;
  backgroundRunStarted?: boolean;
  conversationId?: string;
}> {
  const existing = getButlerInboxItem(input.id);
  if (!existing) {
    throw new Error("Inbox item not found.");
  }

  const resolved =
    resolveButlerInboxItem({
      id: input.id,
      status: "approved",
      resolutionNote: input.resolutionNote
    }) ?? existing;

  const action = existing.proposedAction;
  if (!action) {
    return { item: resolved, executed: false };
  }

  if (action.type === "run_scheduled_task") {
    void import("./scheduledTasks.js")
      .then(({ runScheduledTask }) =>
        runScheduledTask(action.taskId, options?.webContents)
      )
      .catch(() => false);
    return { item: resolved, executed: true, backgroundRunStarted: true };
  }

  if (action.type !== "run_prompt") {
    return { item: resolved, executed: false };
  }

  const targetConvId = (
    action.conversationId ||
    existing.conversationId ||
    ""
  ).trim();
  if (!targetConvId) {
    return { item: resolved, executed: false };
  }

  const conv = requireOwnedConversation(targetConvId);
  if (
    !conv ||
    conv.archived ||
    conv.kind === "workflow" ||
    conv.kind === "delegation"
  ) {
    return { item: resolved, executed: false };
  }

  const member = listCliMembers().find(
    (candidate) =>
      candidate.id === conv.agentId && candidate.enabled !== false
  );
  if (!member) {
    return { item: resolved, executed: false };
  }

  const callerId = existing.ownerId ?? getCallerUserId();
  const silentUnread = isConversationButlerSilentUnread(conv.id);
  const runId = silentUnread
    ? `${BUTLER_SILENT_RUN_PREFIX}${randomUUID()}`
    : randomUUID();
  const runner =
    options?.runAgent ?? createDefaultRunner(options?.webContents);

  const runFollowup = async (): Promise<void> => {
    let claimed = false;
    for (
      let attempt = 0;
      attempt <= APPROVAL_CLAIM_MAX_RETRIES;
      attempt += 1
    ) {
      try {
        claimed = claimHeadlessConversationSend({
          conversationId: conv.id,
          sessionId: runId
        });
      } catch {
        return;
      }
      if (claimed) break;
      if (attempt < APPROVAL_CLAIM_MAX_RETRIES) {
        await waitMs(APPROVAL_CLAIM_RETRY_MS);
      }
    }
    if (!claimed) {
      try {
        createButlerInboxItem({
          kind: "alert",
          title: existing.title,
          summary:
            "Could not run approved follow-up because the worker conversation remained busy.",
          sourceKind: "butler",
          conversationId: conv.id,
          ...(existing.dispatchId ? { dispatchId: existing.dispatchId } : {}),
          ...(existing.replyConversationId
            ? { replyConversationId: existing.replyConversationId }
            : {}),
          proposedAction: {
            type: "open_conversation",
            conversationId: conv.id
          }
        });
      } catch {
        // Best-effort inbox alert.
        if (silentUnread) {
          releaseSilentWorkerUnreadOnFallback(conv.id);
        }
      }
      return;
    }

    const previousMessages = listMessages(conv.id);
    const workspaceRoots = resolveWorkspaceRootsForConversation(conv);
    const userMessageId = randomUUID();
    const assistantMessageId = randomUUID();
    let accepted = false;

    try {
      appendMessage({
        id: userMessageId,
        conversationId: conv.id,
        role: "user",
        status: "done",
        content: action.prompt,
        agentId: member.id,
        agentName: member.name,
        adapter: member.cli.adapter
      });
      appendMessage({
        id: assistantMessageId,
        conversationId: conv.id,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: runId,
        agentId: member.id,
        agentName: member.name,
        adapter: member.cli.adapter
      });

      try {
        acceptHeadlessConversationSend({
          conversationId: conv.id,
          sessionId: runId
        });
        accepted = true;
      } catch (error) {
        deletePlaceholderMessage(assistantMessageId);
        throw error;
      }

      let desktopRunStarted = false;
      try {
        startDesktopRun({
          runId,
          conversationId: conv.id,
          ownerId: callerId ?? conv.ownerId ?? undefined,
          agentId: member.id,
          cwd: conv.cwd,
          workspaceRoots
        });
        desktopRunStarted = true;
      } catch {
        // Best-effort remote tracking.
      }

      const toolSessionScope = `conversation:${conv.id}`;
      const priorToolSession = getToolSession(member.id, toolSessionScope);
      const activeAccountId = getActiveAccountContext(
        member.cli.adapter as CLIAdapterId
      ).accountId;
      const accountMismatch = Boolean(
        activeAccountId &&
          priorToolSession?.accountId &&
          activeAccountId !== priorToolSession.accountId
      );
      const storedSessionId =
        priorToolSession?.adapter === member.cli.adapter && !accountMismatch
          ? priorToolSession.sessionId
          : undefined;
      const resumedSessionId = accountMismatch
        ? undefined
        : storedSessionId ?? latestSessionId(previousMessages, member.cli.adapter);

      const replay = collectReplayData(previousMessages);
      const historyPrefix = !resumedSessionId
        ? buildPriorConversationPrefix(previousMessages)
        : "";
      const rawPrompt = historyPrefix
        ? `${historyPrefix}\n\n${action.prompt}`
        : action.prompt;

      const runArgs: CliRunArgs = {
        sessionId: runId,
        conversationId: conv.id,
        agentId: member.id,
        agentName: member.name,
        adapter: member.cli.adapter as CLIAdapterId,
        binary: member.cli.binary,
        extraArgs: member.cli.extraArgs,
        env: member.cli.env,
        ...(conv.configOptionOverrides &&
        Object.keys(conv.configOptionOverrides).length > 0
          ? { configOptionOverrides: conv.configOptionOverrides }
          : {}),
        prompt: applyAgentLanguagePreference(rawPrompt, getLanguage()),
        cwd: conv.cwd,
        workspaceRoots,
        workspaceAccess: "read-write",
        approvalMode: "auto",
        toolSessionScope,
        ...(resumedSessionId ? { toolSessionId: resumedSessionId } : {}),
        resumeToolSession: true,
        userMessageId,
        ...replay,
        skills: conv.skillSnapshot,
        announceSkills: !resumedSessionId
      };

      const { items, errored, exitCode, thrownError } =
        await executeCliRunWithLivePersistence({
          assistantMessageId,
          runArgs,
          runner,
          ...(desktopRunStarted
            ? {
                onRawEvent: (event) => onDesktopRunEvent(runId, event)
              }
            : {})
        });

      const terminalError =
        thrownError !== null
          ? thrownError instanceof Error
            ? thrownError.message
            : String(thrownError)
          : resolveAgentRunError(items, errored, exitCode);
      const failed = terminalError !== null;
      const settled = settleStreamItems(
        thrownError !== null
          ? appendItems(
              items,
              terminalError
                ? [{ kind: "error", message: terminalError, terminal: true }]
                : []
            )
          : items,
        failed
      );

      updateMessage({
        id: assistantMessageId,
        status: failed ? "failed" : "done",
        content: serializeStreamItemsForPersist(settled)
      });
      try {
        finishDesktopRunForMessage(
          assistantMessageId,
          failed ? "failed" : "done"
        );
      } catch {
        // Best-effort remote tracking.
      }
      conversationSendEvent(conv.id, runId, {
        type: "done",
        exitCode: failed ? 1 : 0
      });
      acknowledgeConversationSend(assistantMessageId);
      notifyConversationsChanged(conv.id);

      const taskWorkspace = conv.metadata?.taskWorkspace as
        | { mode?: string; worktreeRoot?: string }
        | undefined;
      const worktreeSummary =
        taskWorkspace?.mode === "worktree" &&
        typeof taskWorkspace.worktreeRoot === "string"
          ? await collectWorktreeChangesSummary(taskWorkspace.worktreeRoot)
          : undefined;

      if (failed) {
        try {
          const followUpItem = createButlerInboxItem({
            kind: "alert",
            title: existing.title,
            summary: terminalError || "Approved follow-up execution failed.",
            sourceKind: "butler",
            conversationId: conv.id,
            ...(existing.dispatchId ? { dispatchId: existing.dispatchId } : {}),
            ...(existing.replyConversationId
              ? { replyConversationId: existing.replyConversationId }
              : {}),
            proposedAction: {
              type: "open_conversation",
              conversationId: conv.id
            }
          });
          if (existing.dispatchId) {
            updateDispatchedTaskRow(existing.dispatchId, {
              inboxItemId: followUpItem.id
            });
          }
        } catch {
          // Best-effort inbox notification.
          if (silentUnread) {
            releaseSilentWorkerUnreadOnFallback(conv.id);
          }
        }
        notifyButlerInboxRefresh();
        return;
      }

      const parsed = parseRoutineInboxOutput(
        plainAssistantText(settled).trim(),
        existing.title
      );
      const detail =
        [parsed.detail, worktreeSummary].filter(Boolean).join("\n\n---\n") ||
        undefined;
      try {
        const followUpItem = createButlerInboxItem({
          kind: parsed.needsApproval ? "approval" : "report",
          title: existing.title,
          summary: parsed.summary,
          ...(detail ? { detail } : {}),
          sourceKind: "butler",
          conversationId: conv.id,
          ...(existing.dispatchId ? { dispatchId: existing.dispatchId } : {}),
          ...(existing.replyConversationId
            ? { replyConversationId: existing.replyConversationId }
            : {}),
          proposedAction: parsed.needsApproval
            ? {
                type: "run_prompt",
                prompt:
                  "Approved. Please proceed with the proposed action you outlined above.",
                conversationId: conv.id
              }
            : {
                type: "open_conversation",
                conversationId: conv.id
              }
        });
        if (existing.dispatchId) {
          updateDispatchedTaskRow(existing.dispatchId, {
            inboxItemId: followUpItem.id
          });
        }
      } catch {
        // Best-effort inbox notification.
      }
      notifyButlerInboxRefresh();
    } catch {
      if (!accepted) {
        try {
          releaseHeadlessConversationSend({
            conversationId: conv.id,
            sessionId: runId
          });
        } catch {
          // Best-effort lease release.
        }
      } else {
        try {
          clearConversationButlerSilentUnread(conv.id);
          updateMessage({ id: assistantMessageId, status: "failed" });
          finishDesktopRunForMessage(assistantMessageId, "failed");
          conversationSendEvent(conv.id, runId, { type: "done", exitCode: 1 });
          acknowledgeConversationSend(assistantMessageId);
          notifyConversationsChanged(conv.id);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  };

  const approvalPromise = (
    callerId ? runAsCaller(callerId, runFollowup) : runFollowup()
  ).finally(() => {
    inFlightApprovalPromises.delete(runId);
  });
  inFlightApprovalPromises.set(runId, approvalPromise);

  return {
    item: resolved,
    executed: true,
    backgroundRunStarted: true,
    conversationId: conv.id
  };
}
