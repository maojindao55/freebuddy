import { getDb } from "./db.js";
import { electronModule } from "../shared/electronModule.js";
import { acpProcessPool } from "./acpProcessPool.js";
import { removeDocStudioEmbeddedConversation } from "../docStudioWindowRegistry.js";
import {
  discardManagedAttachmentIfUnreferenced,
  isManagedAttachmentPath
} from "./attachments.js";
import { resolveSkillSnapshots } from "./skills.js";
import type { SkillSnapshot } from "./skillTypes.js";
import { mergeRequiredSkillIds } from "./agentProfiles.js";
import { getCallerUserId, isCallerAdmin } from "./callerContext.js";
import { getUserById } from "./users.js";
import {
  addProjectFolderIfMissing,
  cwdForProjectLookup,
  ensureProjectForCwd,
  findProjectByCwd,
  findProjectFolderOwner,
  getProject
} from "./projects.js";
import {
  listRemoteWorkspaces,
  sourcePathForManagedWorkspace,
  type RemoteWorkspace
} from "./remoteWorkspaces.js";
import { safeSendToWebContents } from "./ipcSend.js";
import { broadcastEvent } from "../eventBus.js";
import { markMainWindowConversationRead } from "../uiPresence.js";
import { supportsMessageQueue } from "../shared/messageQueueTypes.js";
import {
  IPC_LIST_MESSAGES_PAGE_SIZE,
  IPC_LIST_MESSAGES_PAGE_CHARS,
  MAX_IPC_MESSAGE_CONTENT_CHARS,
  OMITTED_ASSISTANT_CONTENT
} from "./messagePayloadSanitize.js";

export interface MessagesChangedNoticeOptions {
  silent?: boolean;
}

let notifyMessagesChangedHandler:
  | ((conversationId: string, options?: MessagesChangedNoticeOptions) => void)
  | null = null;
let notifyScheduledTasksChangedHandler: (() => void) | null = null;
let notifyTurnFinishedHandler: ((conversationId: string) => void) | null = null;
let notifyConversationDeletedHandler: ((conversationId: string) => void) | null = null;
let notifyConversationReadHandler: ((conversationId: string) => void) | null = null;

export function bindConversationNotifier(
  fn:
    | ((conversationId: string, options?: MessagesChangedNoticeOptions) => void)
    | null
): void {
  notifyMessagesChangedHandler = fn;
}

export function notifyMessagesChanged(
  conversationId: string,
  options?: MessagesChangedNoticeOptions
): void {
  notifyMessagesChangedHandler?.(conversationId, options);
}

export function bindScheduledTasksChangedNotifier(
  fn: (() => void) | null
): void {
  notifyScheduledTasksChangedHandler = fn;
}

export function bindConversationTurnFinishedNotifier(
  fn: ((conversationId: string) => void) | null
): void {
  notifyTurnFinishedHandler = fn;
}

export function bindConversationDeletedNotifier(
  fn: ((conversationId: string) => void) | null
): void {
  notifyConversationDeletedHandler = fn;
}

export function bindConversationReadNotifier(
  fn: ((conversationId: string) => void) | null
): void {
  notifyConversationReadHandler = fn;
}

export function notifyConversationRead(conversationId: string): void {
  markMainWindowConversationRead(conversationId);
  try {
    notifyConversationReadHandler?.(conversationId);
  } catch {
    /* isolated */
  }
  const BrowserWindow = electronModule()?.BrowserWindow;
  const windows = BrowserWindow?.getAllWindows().filter((win) => !win.isDestroyed()) ?? [];
  const payload = { conversationId, at: Date.now() };
  if (windows.length === 0) {
    broadcastEvent("conversations://read", payload);
  }
  for (const win of windows) {
    safeSendToWebContents(win.webContents, "conversations://read", payload);
  }
}

export function notifyConversationsChanged(conversationId?: string): void {
  const BrowserWindow = electronModule()?.BrowserWindow;
  const windows = BrowserWindow?.getAllWindows().filter((win) => !win.isDestroyed()) ?? [];
  const payload = { at: Date.now(), ...(conversationId ? { conversationId } : {}) };
  if (windows.length === 0) {
    broadcastEvent("conversations://changed", payload);
  }
  for (const win of windows) {
    safeSendToWebContents(win.webContents, "conversations://changed", payload);
  }
}

export interface ChatAttachment {
  id: string;
  kind: "image" | "document" | "code";
  name: string;
  path: string;
  mimeType?: string;
  size?: number;
  extension?: string;
  managed?: boolean;
}

export type ConversationTitleSource = "default" | "prompt" | "agent" | "user";
export type ConversationKind = "default" | "workflow" | "scheduled" | string;

export interface Conversation {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  adapter: string;
  kind?: ConversationKind;
  metadata?: Record<string, unknown>;
  cwd?: string;
  /** Assigned source path shown to remote users; cwd remains the execution path. */
  sourceCwd?: string;
  projectId?: string;
  approvalMode?: "auto" | "ask";
  configOptionOverrides?: Record<string, string>;
  skillSnapshot: SkillSnapshot[];
  titleSource?: ConversationTitleSource;
  archived: boolean;
  messageQueueSupported?: boolean;
  /** Pinned conversations float to the top of their list group. */
  pinned?: boolean;
  pinnedAt?: string;
  /** Marked as a todo; remains in its regular list and also appears in Todos. */
  todo?: boolean;
  todoAt?: string;
  /** Manual list position; null = order by activity (new arrivals float in). */
  sortPosition?: number | null;
  createdAt: string;
  updatedAt: string;
  lastMessageAt?: string;
  sourceConversationId?: string;
  sourceAgentId?: string;
  sourceAgentName?: string;
  sourceAdapter?: string;
  sourceBriefId?: string;
  ownerId?: string | null;
  ownerUsername?: string | null;
}

export interface ConversationMessage {
  id: string;
  /** SQLite insertion order, used to break equal createdAt timestamps. */
  sequence?: number;
  conversationId: string;
  role: "user" | "assistant" | "system";
  /** running | done | failed | killed | sent */
  status: string;
  /** For user messages: raw text. For assistant: serialized CliStreamItem[]. */
  content: string;
  attachments?: ChatAttachment[];
  skillSnapshot?: SkillSnapshot[];
  taskId?: string;
  agentId?: string;
  agentName?: string;
  adapter?: string;
  roleLabel?: string;
  workflowRunId?: string;
  workflowStepRowId?: string;
  authorUsername?: string | null;
  createdAt: string;
  updatedAt: string;
}

function parseConfigOptionOverrides(
  raw: unknown
): Record<string, string> | undefined {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (
    entries.length === 0 ||
    !entries.every(
      ([, v]) => typeof v === "string"
    )
  ) {
    return undefined;
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

const TITLE_SOURCES: ConversationTitleSource[] = [
  "default",
  "prompt",
  "agent",
  "user"
];

function parseTitleSource(raw: unknown): ConversationTitleSource | undefined {
  return TITLE_SOURCES.includes(raw as ConversationTitleSource)
    ? (raw as ConversationTitleSource)
    : undefined;
}

function rowToConversation(
  r: any,
  workspaceCache = new Map<string, RemoteWorkspace[]>()
): Conversation {
  const ownerId = r.owner_id ?? null;
  const cwd = r.cwd ?? undefined;
  let sourceCwd: string | undefined;
  if (ownerId && cwd) {
    let workspaces = workspaceCache.get(ownerId);
    if (!workspaces) {
      workspaces = listRemoteWorkspaces(ownerId);
      workspaceCache.set(ownerId, workspaces);
    }
    sourceCwd = sourcePathForManagedWorkspace(cwd, workspaces);
  }
  let metadata: Record<string, unknown> | undefined;
  if (r.metadata) {
    try {
      metadata = typeof r.metadata === "string" ? JSON.parse(r.metadata) : r.metadata;
    } catch {
      /* ignore invalid json */
    }
  }
  const taskWorkspace = metadata?.taskWorkspace;
  if (
    !sourceCwd &&
    taskWorkspace &&
    typeof taskWorkspace === "object" &&
    (taskWorkspace as Record<string, unknown>).mode === "worktree" &&
    typeof (taskWorkspace as Record<string, unknown>).sourceCwd === "string"
  ) {
    sourceCwd = (taskWorkspace as Record<string, unknown>).sourceCwd as string;
  }
  const kind = (r.kind as ConversationKind) || "default";
  const archived = r.archived === 1;
  const messageQueueSupported = supportsMessageQueue({ kind, archived }) &&
    !getDb().prepare("SELECT 1 FROM workflow_runs WHERE conversation_id = ? LIMIT 1").get(r.id);
  return {
    id: r.id,
    title: r.title,
    agentId: r.agent_id,
    agentName: r.agent_name,
    adapter: r.adapter,
    kind,
    messageQueueSupported,
    metadata,
    cwd,
    sourceCwd,
    projectId: r.project_id ?? undefined,
    approvalMode:
      r.approval_mode === "ask" || r.approval_mode === "auto"
        ? r.approval_mode
        : undefined,
    configOptionOverrides: parseConfigOptionOverrides(
      r.config_option_overrides
    ),
    skillSnapshot: parseSkillSnapshot(r.skill_snapshot),
    titleSource: parseTitleSource(r.title_source),
    archived,
    pinned: r.pinned === 1,
    pinnedAt: r.pinned_at ?? undefined,
    todo: r.todo === 1,
    todoAt: r.todo_at ?? undefined,
    /** Manual list position; null = order by activity (new arrivals float in). */
    sortPosition: typeof r.sort_position === "number" ? r.sort_position : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastMessageAt: r.last_message_at ?? undefined,
    sourceConversationId: r.source_conversation_id ?? undefined,
    sourceAgentId: r.source_agent_id ?? undefined,
    sourceAgentName: r.source_agent_name ?? undefined,
    sourceAdapter: r.source_adapter ?? undefined,
    sourceBriefId: r.source_brief_id ?? undefined,
    ownerId,
    ownerUsername: r.owner_username ?? null
  };
}

function parseSkillSnapshot(raw: unknown): SkillSnapshot[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is SkillSnapshot =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof entry.id === "string" &&
        typeof entry.name === "string" &&
        typeof entry.rootPath === "string" &&
        typeof entry.contentHash === "string"
    );
  } catch {
    return [];
  }
}

function rowToMessage(r: any): ConversationMessage {
  let attachments: ChatAttachment[] | undefined;
  if (r.attachments) {
    try {
      const parsed = JSON.parse(r.attachments);
      if (Array.isArray(parsed)) attachments = parsed;
    } catch {
      attachments = undefined;
    }
  }

  return {
    id: r.id,
    conversationId: r.conversation_id,
    sequence: r.message_sequence,
    role: r.role,
    status: r.status,
    content: r.content,
    attachments,
    skillSnapshot: r.skill_snapshot ? parseSkillSnapshot(r.skill_snapshot) : undefined,
    taskId: r.task_id ?? undefined,
    agentId: r.agent_id ?? undefined,
    agentName: r.agent_name ?? undefined,
    adapter: r.adapter ?? undefined,
    roleLabel: r.role_label ?? undefined,
    workflowRunId: r.workflow_run_id ?? undefined,
    workflowStepRowId: r.workflow_step_row_id ?? undefined,
    authorUsername: r.author_username ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

export interface CreateConversationInput {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  adapter: string;
  kind?: ConversationKind;
  metadata?: Record<string, unknown>;
  cwd?: string;
  projectId?: string;
  approvalMode?: "auto" | "ask";
  configOptionOverrides?: Record<string, string>;
  skillIds?: string[];
  titleSource?: ConversationTitleSource;
  sourceConversationId?: string;
  sourceAgentId?: string;
  sourceAgentName?: string;
  sourceAdapter?: string;
  sourceBriefId?: string;
  ownerId?: string | null;
}

export function createConversation(
  input: CreateConversationInput,
  // Forks inherit the source assignment, including an explicitly empty one.
  options: { autoAssignProject?: boolean } = {}
): Conversation {
  const now = new Date().toISOString();
  const ownerId = input.ownerId ?? getCallerUserId() ?? null;
  let projectId = input.projectId;
  if (!projectId && options.autoAssignProject !== false) {
    const lookupCwd = cwdForProjectLookup(input);
    if (lookupCwd) {
      const remoteMember = Boolean(getCallerUserId()) && !isCallerAdmin();
      projectId = remoteMember
        ? findProjectByCwd(lookupCwd)?.id
        : ensureProjectForCwd(lookupCwd).id;
    }
  }
  getDb()
    .prepare(
      `INSERT INTO conversations
         (id, title, agent_id, agent_name, adapter, kind, metadata, cwd, project_id, approval_mode,
          config_option_overrides, skill_snapshot, title_source, archived,
          source_conversation_id, source_agent_id, source_agent_name,
          source_adapter, source_brief_id, owner_id,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.id,
      input.title,
      input.agentId,
      input.agentName,
      input.adapter,
      input.kind || "default",
      input.metadata ? JSON.stringify(input.metadata) : null,
      input.cwd ?? null,
      projectId ?? null,
      input.approvalMode ?? null,
      input.configOptionOverrides &&
        Object.keys(input.configOptionOverrides).length > 0
        ? JSON.stringify(input.configOptionOverrides)
        : null,
      JSON.stringify(
        resolveSkillSnapshots(mergeRequiredSkillIds(input.agentId, input.skillIds))
      ),
      input.titleSource ?? "default",
      input.sourceConversationId ?? null,
      input.sourceAgentId ?? null,
      input.sourceAgentName ?? null,
      input.sourceAdapter ?? null,
      input.sourceBriefId ?? null,
      ownerId,
      now,
      now
    );
  return getConversation(input.id) as Conversation;
}

export function backfillMissingOwners(ownerId: string): number {
  const info = getDb()
    .prepare("UPDATE conversations SET owner_id = ? WHERE owner_id IS NULL")
    .run(ownerId);
  return info.changes;
}

export function setConversationSkills(
  id: string,
  skillIds: string[]
): Conversation | undefined {
  const conversation = getConversation(id);
  if (!conversation) return undefined;
  getDb()
    .prepare("UPDATE conversations SET skill_snapshot = ?, updated_at = ? WHERE id = ?")
    .run(
      JSON.stringify(
        resolveSkillSnapshots(mergeRequiredSkillIds(conversation.agentId, skillIds))
      ),
      new Date().toISOString(),
      id
    );
  return getConversation(id);
}

/** Rebind future turns without changing the authors of historical messages. */
export function updateConversationAgentBinding(
  id: string,
  agent: { id: string; name: string; cli: { adapter: string } }
): void {
  getDb().prepare(
    "UPDATE conversations SET agent_id = ?, agent_name = ?, adapter = ?, updated_at = ? WHERE id = ?"
  ).run(agent.id, agent.name, agent.cli.adapter, new Date().toISOString(), id);
}

export function updateConversationMetadata(
  id: string,
  patch: Record<string, unknown>
): void {
  const conv = getConversation(id);
  if (!conv) return;
  const merged = { ...(conv.metadata || {}), ...patch };
  getDb()
    .prepare("UPDATE conversations SET metadata = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(merged), new Date().toISOString(), id);
}

/** Whether a Butler-dispatched conversation currently suppresses worker unread badges. */
export function isConversationButlerSilentUnread(
  conversationId: string
): boolean {
  const row = getDb()
    .prepare("SELECT metadata FROM conversations WHERE id = ?")
    .get(conversationId) as { metadata: string | null } | undefined;
  if (!row?.metadata) return false;
  try {
    const parsed =
      typeof row.metadata === "string"
        ? (JSON.parse(row.metadata) as Record<string, unknown>)
        : (row.metadata as Record<string, unknown>);
    return parsed?.butlerSilentUnread === true;
  } catch {
    return false;
  }
}

/** Lift silent unread suppression on a Butler worker conversation (e.g. user takeover or fallback). */
export function clearConversationButlerSilentUnread(
  conversationId: string
): boolean {
  if (!isConversationButlerSilentUnread(conversationId)) return false;
  updateConversationMetadata(conversationId, { butlerSilentUnread: false });
  return true;
}

export function getConversationMcpServerIds(id: string): string[] {
  const conv = getConversation(id);
  if (!conv?.metadata) return [];
  const mcpServerIds = conv.metadata.mcpServerIds;
  if (!Array.isArray(mcpServerIds)) return [];
  return mcpServerIds.filter((id): id is string => typeof id === "string");
}

export function setConversationMcpServerIds(
  id: string,
  mcpServerIds: string[]
): void {
  const conv = getConversation(id);
  if (!conv) return;
  const cleanIds = mcpServerIds.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0
  );
  const metadata = { ...(conv.metadata || {}), mcpServerIds: cleanIds };
  getDb()
    .prepare("UPDATE conversations SET metadata = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(metadata), new Date().toISOString(), id);
}

/** Mark a local conversation as belonging to DocStudio and attach its file. */
export function markDocStudioConversation(id: string, filePath?: string): boolean {
  const conv = getConversation(id);
  if (!conv || (conv.kind !== "default" && conv.kind !== "doc-studio")) return false;
  const metadata = filePath
    ? { ...(conv.metadata ?? {}), docStudioFilePath: filePath }
    : conv.metadata ?? {};
  if (conv.kind === "doc-studio" && (!filePath || conv.metadata?.docStudioFilePath === filePath)) {
    return true;
  }
  getDb().transaction(() => {
    getDb().prepare("UPDATE conversations SET kind = ?, metadata = ? WHERE id = ?")
      .run("doc-studio", JSON.stringify(metadata), id);
    pausePendingMessages(id, "unsupported");
  })();
  notifyConversationsChanged();
  return true;
}

export function setConversationApprovalMode(
  id: string,
  approvalMode: "auto" | "ask" | null
): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE conversations SET approval_mode = ?, updated_at = ? WHERE id = ?`
    )
    .run(approvalMode, now, id);
}

export function setConversationProjectId(
  id: string,
  projectId: string | null
): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE conversations SET project_id = ?, updated_at = ? WHERE id = ?`
    )
    .run(projectId, now, id);
}

/**
 * Pin or unpin a conversation. Pinned conversations float above their list
 * group regardless of activity; pinnedAt keeps multiple pins in pin order.
 */
export function setConversationPinned(id: string, pinned: boolean): Conversation {
  const conversation = requireOwnedConversation(id);
  if (!conversation) throw new Error("Conversation not found");
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE conversations SET pinned = ?, pinned_at = ?, updated_at = ? WHERE id = ?`
    )
    .run(pinned ? 1 : 0, pinned ? now : null, now, id);
  return getConversation(id) as Conversation;
}

/**
 * Mark or clear a conversation as a todo. Todos stay in their original
 * project/recent list and are aggregated in the Todos panel.
 */
export function setConversationTodo(id: string, todo: boolean): Conversation {
  const conversation = requireOwnedConversation(id);
  if (!conversation) throw new Error("Conversation not found");
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE conversations SET todo = ?, todo_at = ?, updated_at = ? WHERE id = ?`
    )
    .run(todo ? 1 : 0, todo ? now : null, now, id);
  return getConversation(id) as Conversation;
}

/**
 * Move a conversation into a project (or back to "recent" when projectId is
 * null). The conversation's owning folder — the worktree source cwd for
 * worktree conversations, and the host source path for remote managed
 * workspaces — is added to the target project's folders when missing so the
 * project keeps covering the conversation's workspace.
 *
 * Removing a conversation records `projectDetached` in its metadata: without
 * the marker the sidebar's cwd fallback would immediately regroup it under
 * the project that still owns its cwd, so "remove from project" would look
 * like a no-op (row stays in the group while also reappearing in Recent).
 *
 * Folder extension mutates host-global project configuration, so callers
 * pass { extendProjectFolders: false } for remote non-admin members (the
 * assignment itself is per-conversation data and still proceeds). Folder
 * extension also never steals a folder that already belongs to another
 * project: the conversation stays assigned via its explicit projectId and
 * the two projects' folder lists never overlap on the same path. The
 * ownership check is a pure query — it must not create the very projects it
 * is asked about (the cwd-groups migration would otherwise mint an ad-hoc
 * project for an unassigned conversation's folder mid-check and misread it
 * as pre-existing ownership). Worktree source folders keep their existing
 * owner too; workspace access uses the conversation's own worktree cwd.
 */
export function moveConversationToProject(
  id: string,
  projectId: string | null,
  options: { extendProjectFolders?: boolean } = {}
): Conversation {
  const conversation = requireOwnedConversation(id);
  if (!conversation) throw new Error("Conversation not found");

  const db = getDb();
  return db.transaction(() => {
    updateConversationMetadata(id, {
      // JSON.stringify drops undefined keys, so this clears the marker too.
      projectDetached: projectId ? undefined : true
    });
    if (projectId) {
      const project = getProject(projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      let folder = cwdForProjectLookup(conversation).trim();
      const sourceFolder = folder
        ? sourcePathForManagedWorkspace(folder)
        : undefined;
      if (sourceFolder) folder = sourceFolder;
      // Pure lookup: must not run the cwd-groups migration, which would
      // create an ad-hoc project for this very folder and misread it as a
      // pre-existing cross-project claim.
      const folderOwner = folder ? findProjectFolderOwner(folder) : null;
      const crossProjectFolder =
        folderOwner !== null &&
        folderOwner.id !== project.id;
      if (folder && options.extendProjectFolders !== false && !crossProjectFolder) {
        try {
          addProjectFolderIfMissing(project, folder);
        } catch {
          // A non-absolute/unresolvable cwd (e.g. remote-only path): the move
          // proceeds without extending the project's folders.
        }
      }
    }
    setConversationProjectId(id, projectId);
    return getConversation(id) as Conversation;
  })();
}

export const CONVERSATION_ORDER_STEP = 1024;

/**
 * Persist a manual list order for a group of conversations. The caller sends
 * the full desired order (top first); rows get evenly spaced positions.
 * Unlisted conversations keep their position (null = ordered by activity).
 * Reordering never touches updated_at — it must not reshuffle the
 * activity-based views.
 *
 * Positions are only meaningful inside the group they were assigned in (each
 * group starts at 0), so listConversations must NOT order by sort_position:
 * per-group positions from different groups overlap, and interleaving them
 * under the global LIMIT would silently drop rows from the sidebar. The DB
 * list stays activity-ordered (main's pagination contract: the most recent
 * rows survive the limit); applying the manual order within a group is the
 * client's job (compareConversationsForList, which floats unpositioned new
 * arrivals above positioned rows).
 */
export function setConversationOrder(conversationIds: string[]): Conversation[] {
  if (
    !Array.isArray(conversationIds) ||
    conversationIds.some((id) => typeof id !== "string" || !id.trim())
  ) {
    throw new Error("conversationIds must be an array of conversation ids.");
  }
  const db = getDb();
  return db.transaction(() => {
    const update = db.prepare(
      "UPDATE conversations SET sort_position = ? WHERE id = ?"
    );
    const updated: Conversation[] = [];
    const seen = new Set<string>();
    for (const [index, rawId] of conversationIds.entries()) {
      const id = rawId.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      if (!requireOwnedConversation(id)) continue;
      update.run(index * CONVERSATION_ORDER_STEP, id);
      const next = getConversation(id);
      if (next) updated.push(next);
    }
    return updated;
  })();
}

/** Drop manual ordering for the given conversations (back to activity order). */
export function resetConversationOrder(conversationIds: string[]): Conversation[] {
  if (
    !Array.isArray(conversationIds) ||
    conversationIds.some((id) => typeof id !== "string" || !id.trim())
  ) {
    throw new Error("conversationIds must be an array of conversation ids.");
  }
  const db = getDb();
  return db.transaction(() => {
    const update = db.prepare(
      "UPDATE conversations SET sort_position = NULL WHERE id = ?"
    );
    const updated: Conversation[] = [];
    const seen = new Set<string>();
    for (const rawId of conversationIds) {
      const id = rawId.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      if (!requireOwnedConversation(id)) continue;
      update.run(id);
      const next = getConversation(id);
      if (next) updated.push(next);
    }
    return updated;
  })();
}

export function setConversationConfigOptionOverrides(
  id: string,
  overrides: Record<string, string> | null
): void {
  const now = new Date().toISOString();
  const value =
    overrides && Object.keys(overrides).length > 0
      ? JSON.stringify(overrides)
      : null;
  getDb()
    .prepare(
      `UPDATE conversations SET config_option_overrides = ?, updated_at = ? WHERE id = ?`
    )
    .run(value, now, id);
}

export function getConversation(id: string): Conversation | undefined {
  const row = getDb()
    .prepare(
      `SELECT c.*, u.username AS owner_username
       FROM conversations c
       LEFT JOIN remote_users u ON u.id = c.owner_id
       WHERE c.id = ?`
    )
    .get(id) as any;
  return row ? rowToConversation(row) : undefined;
}

export interface ListConversationsArgs {
  archived?: boolean;
  agentId?: string;
  limit?: number;
  /** Keep the desktop's to-dos and open chat even when outside the recent window. */
  includeTodos?: boolean;
  includeId?: string;
  ownerId?: string | null;
}

export function listConversations(args: ListConversationsArgs = {}): Conversation[] {
  const where: string[] = [];
  const params: any[] = [];
  where.push("c.archived = ?");
  params.push(args.archived ? 1 : 0);
  if (args.agentId) {
    where.push("c.agent_id = ?");
    params.push(args.agentId);
  }
  const owner = args.ownerId !== undefined ? args.ownerId : getCallerUserId();
  if (owner !== null && owner !== undefined && !isCallerAdmin()) {
    where.push("c.owner_id = ?");
    params.push(owner);
  }
  const scope = where.join(" AND ");
  const order = "c.pinned DESC, c.pinned_at DESC, COALESCE(c.last_message_at, c.updated_at) DESC";
  // Use the same ownership, archive and agent filters for both sets of rows.
  const includeExtra = args.includeTodos || args.includeId;
  const sql = `
    SELECT c.*, u.username AS owner_username
    FROM conversations c
    LEFT JOIN remote_users u ON u.id = c.owner_id
    WHERE ${scope}
    ${includeExtra ? `AND (
      (? = 1 AND c.todo = 1) OR c.id = ? OR
      c.id IN (SELECT c.id FROM conversations c WHERE ${scope} ORDER BY ${order} LIMIT ?)
    )` : ""}
    ORDER BY ${order}
    ${includeExtra ? "" : "LIMIT ?"}`;
  if (includeExtra) params.push(args.includeTodos ? 1 : 0, args.includeId ?? null, ...params);
  params.push(args.limit ?? 200);
  const workspaceCache = new Map<string, RemoteWorkspace[]>();
  return (getDb().prepare(sql).all(...params) as any[]).map((row) =>
    rowToConversation(row, workspaceCache)
  );
}

export function requireOwnedConversation(id: string): Conversation | undefined {
  const conv = getConversation(id);
  if (!conv) return undefined;
  if (isCallerAdmin()) return conv;
  const caller = getCallerUserId();
  if (caller === null) return conv;
  return conv.ownerId === caller ? conv : undefined;
}

// Message-level gate for handlers that only receive a message id. Kept as a
// single joined query because it sits on the streaming update path.
export function callerCanAccessMessage(messageId: string): boolean {
  if (isCallerAdmin()) return true;
  const caller = getCallerUserId();
  if (caller === null) return true;
  const row = getDb()
    .prepare(
      `SELECT c.owner_id AS owner_id
       FROM conversation_messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = ?`
    )
    .get(messageId) as { owner_id: string | null } | undefined;
  return row ? row.owner_id === caller : false;
}

export function renameConversation(
  id: string,
  title: string,
  titleSource?: ConversationTitleSource | null
): void {
  const now = new Date().toISOString();
  // Remote caches compare updatedAt strictly. Two title writes in one millisecond
  // still need distinct versions.
  getDb()
    .prepare(
      `UPDATE conversations SET title = ?, title_source = COALESCE(?, title_source),
        updated_at = MAX(?, COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'), ''))
       WHERE id = ?`
    )
    .run(title, titleSource || null, now, id);
}

export function updateConversationAgentName(
  agentId: string,
  agentName: string
): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE conversations SET agent_name = ?, updated_at = ? WHERE agent_id = ?`
    )
    .run(agentName, now, agentId);
}

function pausePendingMessages(id: string, reason: string): void {
  getDb().prepare(`UPDATE conversation_queue_state SET paused = 1, reason = ?, error = NULL
    WHERE conversation_id = ? AND EXISTS (
      SELECT 1 FROM conversation_message_queue WHERE conversation_id = ?
    )`).run(reason, id, id);
}

export function archiveConversation(id: string, archived: boolean): void {
  const now = new Date().toISOString();
  let pausedScheduledTasks = 0;
  getDb().transaction(() => {
    getDb().prepare(`UPDATE conversations SET archived = ?, updated_at = ? WHERE id = ?`)
      .run(archived ? 1 : 0, now, id);
    if (archived) {
      pausePendingMessages(id, "archived");
      pausedScheduledTasks = getDb()
        .prepare(
          `UPDATE scheduled_tasks
           SET enabled = 0, last_status = 'missed', updated_at = ?
           WHERE target_conversation_id = ?
             AND target_kind = 'conversation_message'
             AND enabled = 1`
        )
        .run(now, id).changes;
    }
  })();
  if (pausedScheduledTasks > 0) {
    notifyScheduledTasksChangedHandler?.();
  }
}

export function deleteConversation(id: string): void {
  // A deleted conversation can no longer be docked anywhere: drop its
  // embedded-viewer dock record. Every deletion path funnels through here
  // (the cli:deleteConversation handler and the butler conversation_delete
  // tool), so a dock record cannot outlive its conversation.
  removeDocStudioEmbeddedConversation(id);
  const managedPaths: string[] = [];
  const rows = getDb()
    .prepare(
      `SELECT attachments FROM conversation_messages WHERE conversation_id = ? AND attachments IS NOT NULL
       UNION ALL SELECT attachments FROM conversation_message_queue WHERE conversation_id = ?
       UNION ALL SELECT attachments FROM scheduled_tasks WHERE target_conversation_id = ? AND attachments IS NOT NULL`
    )
    .all(id, id, id) as Array<{ attachments: string | null }>;

  for (const row of rows) {
    if (!row.attachments) continue;
    try {
      const attachments = JSON.parse(row.attachments) as ChatAttachment[];
      for (const attachment of attachments) {
        if (isManagedAttachmentPath(attachment.path)) {
          managedPaths.push(attachment.path);
        }
      }
    } catch {
      // ignore malformed attachment JSON
    }
  }

  const db = getDb();
  const deletedScheduledTasks = db
    .prepare(`DELETE FROM scheduled_tasks WHERE target_conversation_id = ?`)
    .run(id).changes;
  db.prepare(`DELETE FROM conversation_topics WHERE conversation_id = ?`).run(id);
  db.prepare(`DELETE FROM conversation_digest_state WHERE conversation_id = ?`).run(id);
  db.prepare(`DELETE FROM conversations WHERE id = ?`).run(id);
  notifyConversationDeletedHandler?.(id);
  acpProcessPool.closeConversation(id);
  for (const filePath of managedPaths) {
    discardManagedAttachmentIfUnreferenced(filePath);
  }
  if (deletedScheduledTasks > 0) {
    notifyScheduledTasksChangedHandler?.();
  }
}

function touchConversation(id: string, lastMessageAt?: string) {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE conversations SET updated_at = MAX(updated_at, ?), last_message_at = COALESCE(?, last_message_at) WHERE id = ?`
    )
    .run(now, lastMessageAt ?? now, id);
}

export interface AppendMessageInput {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system";
  status: string;
  content: string;
  attachments?: ChatAttachment[];
  skillSnapshot?: SkillSnapshot[];
  taskId?: string;
  agentId?: string;
  agentName?: string;
  adapter?: string;
  roleLabel?: string;
  workflowRunId?: string;
  workflowStepRowId?: string;
  authorUsername?: string | null;
  silent?: boolean;
}

export function appendMessage(input: AppendMessageInput): ConversationMessage {
  const now = new Date().toISOString();
  const caller = getCallerUserId();
  const authorUsername =
    input.authorUsername !== undefined
      ? input.authorUsername
      : caller
        ? getUserById(caller)?.username ?? null
        : null;
  getDb()
    .prepare(
      `INSERT INTO conversation_messages
         (id, conversation_id, role, status, content, attachments, skill_snapshot, task_id,
          agent_id, agent_name, adapter, role_label,
          workflow_run_id, workflow_step_row_id, author_username,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.id,
      input.conversationId,
      input.role,
      input.status,
      input.content,
      input.attachments?.length ? JSON.stringify(input.attachments) : null,
      input.skillSnapshot?.length ? JSON.stringify(input.skillSnapshot) : null,
      input.taskId ?? null,
      input.agentId ?? null,
      input.agentName ?? null,
      input.adapter ?? null,
      input.roleLabel ?? null,
      input.workflowRunId ?? null,
      input.workflowStepRowId ?? null,
      authorUsername,
      now,
      now
    );
  touchConversation(input.conversationId, now);
  const silent =
    input.silent ?? isConversationButlerSilentUnread(input.conversationId);
  notifyMessagesChangedHandler?.(
    input.conversationId,
    silent ? { silent: true } : undefined
  );
  return getMessage(input.id) as ConversationMessage;
}

export interface UpdateMessageInput {
  id: string;
  status?: string;
  content?: string;
  taskId?: string;
  silent?: boolean;
}

export function updateMessage(input: UpdateMessageInput): void {
  const now = new Date().toISOString();
  const fields: string[] = ["updated_at = ?"];
  const params: any[] = [now];
  if (input.status !== undefined) {
    fields.push("status = ?");
    params.push(input.status);
  }
  if (input.content !== undefined) {
    fields.push("content = ?");
    params.push(input.content);
  }
  if (input.taskId !== undefined) {
    fields.push("task_id = ?");
    params.push(input.taskId);
  }
  params.push(input.id);
  getDb()
    .prepare(`UPDATE conversation_messages SET ${fields.join(", ")} WHERE id = ?`)
    .run(...params);
  if (input.status !== undefined) {
    const msg = getMessage(input.id);
    if (msg) {
      const silent =
        input.silent ?? isConversationButlerSilentUnread(msg.conversationId);
      notifyMessagesChangedHandler?.(
        msg.conversationId,
        silent ? { silent: true } : undefined
      );
      if (
        msg.role === "assistant" &&
        (input.status === "done" || input.status === "failed")
      ) {
        notifyTurnFinishedHandler?.(msg.conversationId);
      }
    }
  }
}

// A force-quit while an agent is streaming leaves the assistant message row at
// 'running'/'starting' with no live process to finish it. On restart the UI
// would otherwise show a permanent "thinking" state that can't be stopped, so
// reconcile those orphaned rows to a terminal status.
export function recoverInterruptedMessages(): number {
  const now = new Date().toISOString();
  const result = getDb()
    .prepare(
      `UPDATE conversation_messages
       SET status = 'failed', updated_at = ?
       WHERE status IN ('running', 'starting')`
    )
    .run(now);
  return result.changes;
}

// Force-quit leaves cli_tasks at 'running' with no live process. Install and
// upgrade refuse to start while any related row is running, so those orphans
// would block the agent forever.
export function recoverInterruptedTasks(): number {
  const db = getDb();
  const runningIds = (
    db.prepare(`SELECT id FROM cli_tasks WHERE status = 'running'`).all() as Array<{ id: string }>
  ).map((row) => row.id);
  if (runningIds.length === 0) return 0;
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE cli_tasks
       SET status = 'failed',
           error_message = COALESCE(error_message, 'Interrupted by app restart'),
           ended_at = COALESCE(ended_at, ?),
           updated_at = ?
       WHERE status = 'running'`
    )
    .run(now, now);
  for (const taskId of runningIds) {
    broadcastEvent("tasks://changed", { taskId });
  }
  return result.changes;
}

export function getMessage(id: string): ConversationMessage | undefined {
  const row = getDb()
    .prepare(`SELECT *, rowid AS message_sequence FROM conversation_messages WHERE id = ?`)
    .get(id) as any;
  return row ? rowToMessage(row) : undefined;
}

export function listMessage(id: string): ConversationMessage | undefined {
  return getMessage(id);
}

export function listMessages(conversationId: string): ConversationMessage[] {
  const rows = getDb()
    .prepare(
      `SELECT *, rowid AS message_sequence FROM conversation_messages
       WHERE conversation_id = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(conversationId) as any[];
  return rows.map(rowToMessage);
}

export interface ListMessagesPageBeforeOptions {
  limit: number;
  beforeCreatedAt?: string;
  beforeSequence?: number;
  maxAssistantBytes?: number;
}

export interface ListMessagesPageBeforeResult {
  /** Ordered newest-first (DESC by created_at, rowid) so callers can apply a byte budget from the newest edge. */
  messages: (ConversationMessage & { contentOmitted?: true })[];
  hasMore: boolean;
}

export function listMessagesPageBefore(
  conversationId: string,
  options: ListMessagesPageBeforeOptions
): ListMessagesPageBeforeResult {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
  const params: unknown[] = [conversationId];
  let where = "conversation_id = ?";
  if (
    options.beforeCreatedAt !== undefined &&
    options.beforeSequence !== undefined &&
    Number.isSafeInteger(options.beforeSequence)
  ) {
    where += " AND (created_at < ? OR (created_at = ? AND rowid < ?))";
    params.push(options.beforeCreatedAt, options.beforeCreatedAt, options.beforeSequence);
  }
  // Match the remote stream limit before materializing old tool output in the
  // Electron main process. Keep the row (and therefore its pagination cursor).
  const rows = getDb()
    .prepare(
      `SELECT id, rowid AS message_sequence, conversation_id, role, status,
         CASE WHEN role = 'assistant' AND octet_length(content) > ? THEN NULL ELSE content END AS content,
         attachments, skill_snapshot, task_id, agent_id, agent_name, adapter, role_label,
         workflow_run_id, workflow_step_row_id, author_username, created_at, updated_at
       FROM conversation_messages
       WHERE ${where}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(options.maxAssistantBytes ?? Number.MAX_SAFE_INTEGER, ...params, limit + 1) as any[];
  const hasMore = rows.length > limit;
  return {
    messages: rows.slice(0, limit).map(row => row.content === null
      ? { ...rowToMessage({ ...row, content: "" }), contentOmitted: true as const }
      : rowToMessage(row)),
    hasMore
  };
}

export interface ListMessagesIpcOptions {
  limit?: number;
  beforeCreatedAt?: string;
  beforeId?: string;
}

export interface ListMessagesIpcPage {
  messages: ConversationMessage[];
  hasMore: boolean;
}

// octet_length reads record metadata without loading the text. Four UTF-8
// bytes per character is a conservative bound for legacy oversized assistants.
// substr alone loads those hundreds of MB inside SQLite before slicing them.
const IPC_MESSAGE_SELECT = `
  SELECT
    id, rowid AS message_sequence, conversation_id, role, status,
    CASE
      WHEN role = 'assistant'
        AND octet_length(content) > ${MAX_IPC_MESSAGE_CONTENT_CHARS * 4}
      THEN '${OMITTED_ASSISTANT_CONTENT}'
      ELSE substr(content, 1, ?)
    END AS content,
    attachments, task_id, agent_id, agent_name, adapter, role_label,
    workflow_run_id, workflow_step_row_id, author_username,
    created_at, updated_at
  FROM conversation_messages
`;

const IPC_CONTENT_FETCH_CHARS = MAX_IPC_MESSAGE_CONTENT_CHARS + 1;
const IPC_LIST_MESSAGES_MAX_PAGE = 80;

function clampIpcMessageLimit(limit: number | undefined): number {
  const requested = limit ?? IPC_LIST_MESSAGES_PAGE_SIZE;
  if (!Number.isFinite(requested)) return IPC_LIST_MESSAGES_PAGE_SIZE;
  return Math.min(Math.max(1, Math.floor(requested)), IPC_LIST_MESSAGES_MAX_PAGE);
}

/** IPC reads: newest page only, content capped so Node never holds the full blob. */
export function getMessageForIpc(id: string): ConversationMessage | undefined {
  const row = getDb()
    .prepare(`${IPC_MESSAGE_SELECT} WHERE id = ?`)
    .get(IPC_CONTENT_FETCH_CHARS, id) as any;
  return row ? rowToMessage(row) : undefined;
}

export function listMessagesForIpc(
  conversationId: string,
  options: ListMessagesIpcOptions = {}
): ListMessagesIpcPage {
  const limit = clampIpcMessageLimit(options.limit);
  const params: unknown[] = [IPC_CONTENT_FETCH_CHARS, conversationId];
  let where = "conversation_id = ?";
  if (options.beforeCreatedAt && options.beforeId) {
    where += ` AND (
      created_at < ?
      OR (
        created_at = ?
        AND rowid < (SELECT rowid FROM conversation_messages WHERE id = ?)
      )
    )`;
    params.push(options.beforeCreatedAt, options.beforeCreatedAt, options.beforeId);
  } else if (options.beforeCreatedAt) {
    where += " AND created_at < ?";
    params.push(options.beforeCreatedAt);
  }
  const rows = getDb()
    .prepare(
      `${IPC_MESSAGE_SELECT}
       WHERE ${where}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(...params, limit + 1) as any[];
  const page: any[] = [];
  let chars = 0;
  for (const row of rows.slice(0, limit)) {
    if (page.length && chars + row.content.length > IPC_LIST_MESSAGES_PAGE_CHARS) break;
    page.push(row);
    chars += row.content.length;
  }
  const hasMore = rows.length > page.length;
  page.reverse();
  return { messages: page.map(rowToMessage), hasMore };
}

/**
 * Load a message window centered around a specific message ID so jumping to an
 * earlier requirement topic brings its surrounding context into the timeline.
 */
export function listMessagesAroundForIpc(
  conversationId: string,
  targetMessageId: string
): ListMessagesIpcPage {
  const db = getDb();
  const target = db
    .prepare(
      `SELECT id, rowid AS message_sequence, created_at
       FROM conversation_messages
       WHERE conversation_id = ? AND id = ?`
    )
    .get(conversationId, targetMessageId) as
    | { id: string; message_sequence: number; created_at: string }
    | undefined;
  if (!target) {
    return listMessagesForIpc(conversationId);
  }

  const newerRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM conversation_messages
       WHERE conversation_id = ?
         AND (created_at > ? OR (created_at = ? AND rowid > ?))`
    )
    .get(
      conversationId,
      target.created_at,
      target.created_at,
      target.message_sequence
    ) as { cnt: number };

  const olderRows = db
    .prepare(
      `${IPC_MESSAGE_SELECT}
       WHERE conversation_id = ?
         AND (created_at < ? OR (created_at = ? AND rowid < ?))
       ORDER BY created_at DESC, rowid DESC
       LIMIT 13`
    )
    .all(
      IPC_CONTENT_FETCH_CHARS,
      conversationId,
      target.created_at,
      target.created_at,
      target.message_sequence
    ) as any[];
  const hasMore = olderRows.length > 12;
  const olderPage = olderRows.slice(0, 12).reverse();

  const forwardLimit = newerRow.cnt <= 120 ? 140 : 41;
  const forwardRows = db
    .prepare(
      `${IPC_MESSAGE_SELECT}
       WHERE conversation_id = ?
         AND (created_at > ? OR (created_at = ? AND rowid >= ?))
       ORDER BY created_at ASC, rowid ASC
       LIMIT ?`
    )
    .all(
      IPC_CONTENT_FETCH_CHARS,
      conversationId,
      target.created_at,
      target.created_at,
      target.message_sequence,
      forwardLimit
    ) as any[];

  return {
    messages: [...olderPage, ...forwardRows].map(rowToMessage),
    hasMore
  };
}

/** Recent effective turns for context, independent of the UI's history window. */
export function listFollowupMessagesForIpc(
  conversationId: string,
  excludeMessageIds: string[] = []
): ConversationMessage[] {
  const excluded = excludeMessageIds.slice(0, 80);
  const exclusion = excluded.length
    ? ` AND id NOT IN (${excluded.map(() => "?").join(",")})`
    : "";
  const rows = getDb().prepare(
    `${IPC_MESSAGE_SELECT}
     WHERE conversation_id = ?
       AND role IN ('user', 'assistant')
       AND NOT (role = 'assistant' AND status IN ('running', 'starting'))
       ${exclusion}
     ORDER BY created_at DESC, rowid DESC LIMIT 12`
  ).all(IPC_CONTENT_FETCH_CHARS, conversationId, ...excluded) as any[];
  return rows.reverse().map(rowToMessage);
}
