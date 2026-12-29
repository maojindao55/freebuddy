import { listCliMembers } from "../cli/members.js";
import {
  listConversations,
  getConversation,
  listMessages,
  listMessagesPageBefore,
  type Conversation,
  type ConversationMessage
} from "../cli/conversations.js";
import { getAdapterDefinition } from "../cli/adapters.js";
import { BUTLERBUDDY_AGENT_ID } from "../cli/agentProfiles.js";
import { listOverrides } from "../cli/store.js";
import { listProjects, projectKeyFromCwd, resolveWorkspaceRootsForConversation, type Project } from "../cli/projects.js";
import { getTask, listTaskConversationIds, listTasks, readTaskLog, type CliTaskRow } from "../cli/tasks.js";
import { listActiveWorkflowRuns } from "../cli/workflows.js";
import { listDelegationTeams, getDelegationTeam } from "../cli/delegationTeams.js";
import { MAX_CHUNK_BYTES, MAX_FRAME_BYTES, REMOTE_ID_RE as ID, type AgentPresentation, type ConversationSummary, type ConversationUnreadInfo, type DecisionSummary, type HostStatus, type MessageSummary, type RemoteMethodResultMap, type RunSummary, type TaskSummary } from "@freebuddy/protocol/remote";
import { getAgentIconId, resolveAgentDisplayName } from "../shared/agentPresentation.js";
import { getMainWindowPresence } from "../uiPresence.js";
import { validateHostStatus, type HostStatusInput } from "./hostStatusPublisher.js";
import { truncateUtf8Bytes } from "./streamProjection.js";
import { remoteAttachmentService, type AttachmentProjectionContext, type RemoteAttachmentService } from "./attachmentService.js";

const PAGE_MAX = 100;
const MAX_MESSAGE_PAGE_BYTES = MAX_FRAME_BYTES - 8_192;
// Projection is deliberately a small lexical policy rather than a collection
// of punctuation-specific boundaries.  First consume ordinary http(s) URLs so
// their path components are left intact.  The remaining alternatives cover
// only local absolute roots, Windows drive and UNC paths, and file URLs
// (including the percent-encoded spelling seen in copied logs). A recognized local reference
// ends at a syntax delimiter or newline; that is conservative for ambiguous
// prose while keeping the replacement scope bounded by one text line.
const LOCAL_REFERENCE = /(https?:\/\/[^\s"'“”‘’<>\[\]{}]+)|(file(?:%3a|:)(?:(?:%2f|\/){2,})(?:[^\r\n"'“”‘’<>\[\]{}()），,;；!?！？：。]+|\([^\r\n"'“”‘’<>\[\]{}()），,;；!?！？：。]*\))*)|(\/(?:Applications|Library|Users|Volumes|bin|dev|etc|home|mnt|opt|private|proc|root|run|sbin|srv|sys|tmp|usr|var)(?:[^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*?\.[\p{L}\p{N}]{1,16}(?=\s|$)|[^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*))|([A-Za-z]:[\\/](?:[^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*?\.[\p{L}\p{N}]{1,16}(?=\s|$)|[^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*))|((?:\\\\|(?<!:)\/\/)[^\\/\r\n"'“”‘’<>\[\]{},;，；!?！？：。]+[\\/][^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*)/giu;

function isAttachedToRelativeText(source: string, offset: number): boolean {
  // A slash immediately following a word, digit, dot, underscore, or dash is
  // a relative fragment such as "tmp/private-token.txt", not an absolute
  // local reference. This lexical rule also avoids growing a list of locale-
  // specific punctuation characters.
  const previous = Array.from(source.slice(0, offset)).at(-1);
  return !!previous && /[\p{L}\p{N}_.-]/u.test(previous);
}

const sanitizeText = (value: string) => value
  .replace(LOCAL_REFERENCE, (
    reference,
    webUrl: string | undefined,
    _fileUrl: string | undefined,
    unixPath: string | undefined,
    _windowsPath: string | undefined,
    _uncPath: string | undefined,
    offset: number,
    source: string
  ) => webUrl || (unixPath && isAttachedToRelativeText(source, offset)) ? reference : "[local-path]")
  .replace(/(token|secret|password|api[_-]?key)\s*[:=]\s*\S+/gi, "$1=[redacted]");

export const sanitizeRemoteText = sanitizeText;

const safeText = (value: string, maxBytes = 8_192) => truncateUtf8Bytes(sanitizeText(value), maxBytes);
// Persisted assistant stream rows can legitimately reach MAX_IPC_MESSAGE_CONTENT_CHARS
// (400k chars, up to ~1.6 MiB UTF-8) because they include thinking and tool I/O alongside
// the final reply text. Keep a generous safety ceiling above that so real coding turns
// still project their reply text while pathological multi-megabyte blobs fail closed.
const MAX_PERSISTED_STREAM_BYTES = 4 * 1024 * 1024;
const MESSAGE_CURSOR_RE = /^before:(\d+):(.+)$/;

function parseMessageCursor(cursor?: string): { beforeSequence: number; beforeCreatedAt: string } | undefined {
  if (!cursor) return undefined;
  const match = MESSAGE_CURSOR_RE.exec(cursor);
  if (!match) return undefined;
  const beforeSequence = Number.parseInt(match[1], 10);
  const beforeCreatedAt = match[2];
  if (!Number.isSafeInteger(beforeSequence) || beforeSequence <= 0 || beforeCreatedAt.length === 0 || beforeCreatedAt.length > 64) {
    return undefined;
  }
  return { beforeSequence, beforeCreatedAt };
}

function formatMessageCursor(raw: ConversationMessage): string | null {
  return raw.sequence !== undefined && Number.isSafeInteger(raw.sequence)
    ? `before:${raw.sequence}:${raw.createdAt}`
    : null;
}

function buildFolderToProjectIdMap(projects: readonly Project[]): Map<string, string> {
  const folderToProjectId = new Map<string, string>();
  for (const project of projects) {
    for (const folder of project.folders) {
      const trimmed = folder.trim();
      if (!trimmed) continue;
      const key = projectKeyFromCwd(trimmed);
      if (!folderToProjectId.has(key)) {
        folderToProjectId.set(key, project.id);
      }
    }
  }
  return folderToProjectId;
}

function resolveEffectiveProjectId(
  conversation: Conversation,
  folderToProjectId?: ReadonlyMap<string, string>
): string | undefined {
  const explicit = conversation.projectId?.trim();
  if (explicit) return explicit;
  if (conversation.metadata?.projectDetached) return undefined;
  const cwd = conversation.sourceCwd?.trim() || conversation.cwd?.trim();
  if (!cwd || !folderToProjectId) return undefined;
  return folderToProjectId.get(projectKeyFromCwd(cwd));
}

export function projectRemoteConversation(
  conversation: Conversation,
  folderToProjectId?: ReadonlyMap<string, string>
): ConversationSummary {
  const rawProjectId = resolveEffectiveProjectId(conversation, folderToProjectId);
  const projectId = rawProjectId && ID.test(rawProjectId) ? rawProjectId : undefined;
  return {
    conversationId: conversation.id,
    ...(projectId ? { projectId } : {}),
    title: safeText(conversation.title, 200).trim() || "新会话",
    archived: conversation.archived,
    updatedAt: conversation.updatedAt,
    ...(conversation.lastMessageAt ? { lastMessageAt: conversation.lastMessageAt } : {})
  };
}

type ProjectedMessageContent = { content: string; truncated: boolean };

function limitChunkText(value: string): ProjectedMessageContent {
  if (Buffer.byteLength(value) <= MAX_CHUNK_BYTES) return { content: value, truncated: false };

  let bytes = 0;
  let content = "";
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > MAX_CHUNK_BYTES) break;
    content += character;
    bytes += characterBytes;
  }
  return { content, truncated: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Assistant rows persist renderer stream items, while MessageSummary.content is
 * a bounded plain-text protocol field. Never fall back to echoing structured
 * storage when parsing fails: those rows can contain control metadata or raw
 * tool data that is not safe for the remote projection.
 */
export function projectMessageContent(role: "user" | "assistant" | "system", storedContent: string): ProjectedMessageContent {
  if (role !== "assistant") return limitChunkText(sanitizeText(storedContent));

  if (storedContent.length > MAX_PERSISTED_STREAM_BYTES || Buffer.byteLength(storedContent) > MAX_PERSISTED_STREAM_BYTES) {
    return { content: "", truncated: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(storedContent);
  } catch {
    // Older assistant rows were plain text. A JSON-looking malformed value is
    // treated as an unsafe stream payload rather than reflected verbatim.
    return /^[\[{]/.test(storedContent.trim())
      ? { content: "", truncated: true }
      : limitChunkText(sanitizeText(storedContent));
  }
  if (!Array.isArray(parsed)) return { content: "", truncated: true };

  const parts: string[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (item.kind === "text" && item.role === "assistant" && typeof item.content === "string") {
      const text = sanitizeText(item.content);
      if (text.trim()) parts.push(text);
      continue;
    }
    // Renderer-visible error messages are intentionally projected without raw
    // diagnostic details. Thinking, tool I/O, sessions, configuration, usage,
    // and unknown items remain host-local by default.
    if (item.kind === "error" && typeof item.message === "string") {
      const message = safeText(item.message, 512).trim();
      if (message) parts.push(`Error: ${message}`);
    }
  }
  return limitChunkText(parts.join("\n\n"));
}

function projectRemoteMessage(
  message: ConversationMessage & { contentOmitted?: true },
  context?: AttachmentProjectionContext & { attachmentService?: RemoteAttachmentService }
): MessageSummary {
  const projected = message.contentOmitted
    ? { content: "", truncated: true }
    : projectMessageContent(message.role, message.content);
  const attachments = (context?.attachmentService ?? remoteAttachmentService)
    .projectMessageAttachments(message, context);
  return {
    messageId: message.id,
    conversationId: message.conversationId,
    role: message.role,
    ...(message.taskId && ID.test(message.taskId) ? { runId: message.taskId } : {}),
    content: projected.content,
    ...(projected.truncated ? { truncated: true } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    createdAt: message.createdAt
  };
}

function projectAgentPresentation(
  agent: { agentId?: string; agentName?: string; adapter?: string },
  icons: ReadonlyMap<string, string | undefined>
): AgentPresentation {
  const override = agent.agentId?.startsWith("cli-") ? icons.get(agent.agentId.slice(4)) : undefined;
  const icon = agent.agentId === BUTLERBUDDY_AGENT_ID
    ? "Bilibili"
    : getAgentIconId(agent.adapter, override || (agent.adapter ? icons.get(agent.adapter) : undefined));
  const iconKey = icon?.toLowerCase();
  const adapterLabel = agent.adapter ? getAdapterDefinition(agent.adapter)?.label : undefined;
  return {
    ...(agent.agentId && ID.test(agent.agentId) ? { agentId: agent.agentId } : {}),
    name: safeText(resolveAgentDisplayName(agent.agentName, adapterLabel), 120).trim() || "Agent",
    ...(iconKey && /^[a-z0-9][a-z0-9-]{0,63}$/.test(iconKey) ? { iconKey } : {})
  };
}

function page<T>(items: T[], cursor?: string, limit?: number) { const start = cursor ? Number.parseInt(cursor, 10) : 0; const size = Math.max(1, Math.min(PAGE_MAX, limit ?? 50)); const list = items.slice(Number.isSafeInteger(start) && start >= 0 ? start : 0, (Number.isSafeInteger(start) && start >= 0 ? start : 0) + size); const next = start + size < items.length ? String(start + size) : null; return { items: list, nextCursor: next }; }

/** Host-local state deliberately excludes Relay time. Snapshot output owns it. */
export type HostStatusSource = Omit<HostStatus, "serverTime"> & { serverTime?: unknown };

export interface SnapshotRuntimeState {
  activeRuns?: () => RunSummary[];
  pendingDecisions?: () => DecisionSummary[];
}

export class SnapshotService {
  constructor(
    private readonly status: () => HostStatusSource,
    private readonly baseSeq: () => number,
    private readonly now: () => number = Date.now,
    private readonly runtimeState?: SnapshotRuntimeState,
    private readonly attachmentService: RemoteAttachmentService = remoteAttachmentService
  ) {}
  snapshot(conversationLimit = 50): RemoteMethodResultMap["sync.snapshot"] {
    const activeRuns = (this.runtimeState?.activeRuns?.() ?? [])
      .filter(run => ID.test(run.runId) && ID.test(run.conversationId))
      .slice(0, 50);
    const activeRunIds = new Set(activeRuns.map(run => run.runId));
    const pendingDecisions = (this.runtimeState?.pendingDecisions?.() ?? [])
      .filter(decision => ID.test(decision.decisionId) && ID.test(decision.runId) && ID.test(decision.conversationId))
      .slice(0, 50);
    return {
      baseSeq: this.baseSeq(),
      host: this.currentHostStatus(activeRuns.length, pendingDecisions.length),
      projects: this.projects(),
      agents: this.agents(),
      conversations: this.conversations().slice(0, Math.min(PAGE_MAX, conversationLimit)),
      activeRuns,
      pendingDecisions,
      activeWorkflows: [],
      activeDelegations: [],
      activeTasks: this.tasks().filter(x => x.status === "running" && !activeRunIds.has(x.taskId)).slice(0, 50),
      activeTerminals: []
    };
  }
  hostStatus(): HostStatus {
    return this.currentHostStatus();
  }
  /**
   * `serverTime` is a host-generated protocol field, never a value copied
   * from a state callback. This keeps RPC snapshots and resume fallback
   * snapshots schema-complete even if an older caller omits, nulls, or
   * corrupts its cached time.
   */
  private currentHostStatus(
    liveRunCount = this.runtimeState?.activeRuns?.().length ?? 0,
    liveDecisionCount = this.runtimeState?.pendingDecisions?.().length ?? 0
  ): HostStatus {
    const raw = this.status();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("host status source is invalid");
    const { serverTime: _ignoredSourceTime, ...localStatus } = raw;
    const activeRunCount =
      typeof localStatus.activeRunCount === "number" &&
      Number.isSafeInteger(localStatus.activeRunCount) &&
      localStatus.activeRunCount >= 0
        ? Math.max(localStatus.activeRunCount, liveRunCount)
        : localStatus.activeRunCount;
    const pendingDecisionCount =
      typeof localStatus.pendingDecisionCount === "number" &&
      Number.isSafeInteger(localStatus.pendingDecisionCount) &&
      localStatus.pendingDecisionCount >= 0
        ? Math.max(localStatus.pendingDecisionCount, liveDecisionCount)
        : localStatus.pendingDecisionCount;
    return validateHostStatus(
      { ...localStatus, activeRunCount, pendingDecisionCount } as HostStatusInput,
      new Date(this.now()).toISOString()
    );
  }
  projects() { return listProjects().filter(p => ID.test(p.id)).map(p => ({ projectId: p.id, name: safeText(p.name, 120).trim() || "项目", updatedAt: p.updatedAt })); }
  project(id: string) { return this.projects().find(project => project.projectId === id); }
  agents() { return listCliMembers().filter(a => ID.test(a.id)).map(a => ({ agentId: a.id, name: safeText(a.name, 120).trim() || "Agent", kind: "cli", available: a.enabled === true })); }
  conversations(projectId?: string) {
    const folderMap = buildFolderToProjectIdMap(listProjects());
    const projected = listConversations({ limit: projectId ? 1000 : PAGE_MAX })
      .filter(c => ID.test(c.id))
      .map(c => projectRemoteConversation(c, folderMap));
    return projectId ? projected.filter(c => c.projectId === projectId) : projected;
  }
  conversationPage(projectId?: string, cursor?: string, limit?: number): RemoteMethodResultMap["conversation.list"] {
    const folderMap = buildFolderToProjectIdMap(listProjects());
    // Fetch one extra row beyond this page. Limiting the whole query to PAGE_MAX
    // used to make the 100th conversation look like the end of the history.
    const offset = Number.parseInt(cursor ?? "0", 10);
    const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
    const fetchLimit = projectId ? 1000 : Math.min(1000, start + PAGE_MAX + 1);
    let rows = listConversations({ limit: fetchLimit });
    if (rows.length === fetchLimit && fetchLimit < 1000 && rows.some(row => !ID.test(row.id))) {
      // Legacy IDs removed by the projection must not hide a later page.
      rows = listConversations({ limit: 1000 });
    }
    const matching = rows
      .filter(raw => ID.test(raw.id))
      .map(raw => ({ raw, summary: projectRemoteConversation(raw, folderMap) }))
      .filter(entry => !projectId || entry.summary.projectId === projectId);
    const { items: pagedEntries, nextCursor } = this.paged(matching, cursor, limit);
    const icons = new Map(listOverrides().map(override => [override.id, override.icon]));
    const members = listCliMembers();
    const conversationAgents = Object.fromEntries(
      pagedEntries
        .filter(entry => ID.test(entry.summary.conversationId))
        .map(({ raw, summary }) => {
          const member = (raw.agentId ? members.find(candidate => candidate.id === raw.agentId) : undefined) ??
            (raw.agentName ? members.find(candidate => candidate.name === raw.agentName) : undefined);
          return [
            summary.conversationId,
            projectAgentPresentation({
              agentId: raw.agentId ?? member?.id,
              agentName: raw.agentName ?? member?.name,
              adapter: raw.adapter ?? member?.cli.adapter
            }, icons)
          ];
        })
    );
    const presence = getMainWindowPresence();
    const rawUnread = new Map<string, ConversationUnreadInfo>();
    if (presence) {
      for (const item of presence.completedUnreadTasks) {
        const parsedMs = Date.parse(item.completedAt);
        if (Number.isFinite(parsedMs)) {
          rawUnread.set(item.id, { kind: item.result, at: new Date(parsedMs).toISOString() });
        }
      }
      if (presence.unreadConversations) {
        for (const [convId, info] of Object.entries(presence.unreadConversations)) {
          const parsedMs = Date.parse(info.at);
          rawUnread.set(convId, {
            kind: info.kind,
            at: Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : new Date(this.now()).toISOString()
          });
        }
      }
    }
    const unreadConversations = Object.fromEntries(
      pagedEntries.flatMap(({ raw, summary }) => {
        if (!ID.test(summary.conversationId)) return [];
        if (raw.metadata?.butlerSilentUnread === true) return [];
        const info = rawUnread.get(summary.conversationId);
        return info ? [[summary.conversationId, info] as const] : [];
      })
    );
    return {
      items: pagedEntries.map(entry => entry.summary),
      nextCursor,
      conversationAgents,
      ...(presence ? { unreadConversations } : {})
    };
  }
  conversation(id: string) {
    if (!ID.test(id)) return undefined;
    const c = getConversation(id);
    if (!c || !ID.test(c.id)) return undefined;
    const needsFolderLookup = !c.projectId?.trim() && !c.metadata?.projectDetached && Boolean(c.sourceCwd?.trim() || c.cwd?.trim());
    const folderMap = needsFolderLookup ? buildFolderToProjectIdMap(listProjects()) : undefined;
    return projectRemoteConversation(c, folderMap);
  }
  private attachmentContextForConversation(conversation?: Conversation): AttachmentProjectionContext & { attachmentService: RemoteAttachmentService } {
    const workspaceRoots = conversation ? resolveWorkspaceRootsForConversation(conversation) : [];
    return {
      ...(conversation?.cwd ? { cwd: conversation.cwd } : {}),
      workspaceRoots,
      attachmentService: this.attachmentService
    };
  }
  messages(conversationId: string) {
    const conversation = getConversation(conversationId);
    const context = this.attachmentContextForConversation(conversation);
    return listMessages(conversationId).map(message => projectRemoteMessage(message, context));
  }
  latestMessage(conversationId: string): MessageSummary | undefined {
    const conversation = getConversation(conversationId);
    if (!conversation) return undefined;
    const { messages } = listMessagesPageBefore(conversationId, {
      limit: 1, maxAssistantBytes: MAX_PERSISTED_STREAM_BYTES
    });
    return messages[0] && projectRemoteMessage(messages[0], this.attachmentContextForConversation(conversation));
  }
  rehydrateAttachments(): void {
    for (const conversation of listConversations({ limit: PAGE_MAX })) {
      this.messages(conversation.id);
    }
  }
  messagePage(conversationId: string, cursor?: string, limit?: number): RemoteMethodResultMap["message.list"] | undefined {
    const conversation = getConversation(conversationId);
    if (!conversation) return undefined;
    const parsedCursor = parseMessageCursor(cursor);
    const attachmentContext = this.attachmentContextForConversation(conversation);
    const size = Math.max(1, Math.min(PAGE_MAX, limit ?? 50));
    const { messages: candidates, hasMore: dbHasMore } = listMessagesPageBefore(conversationId, {
      limit: size,
      maxAssistantBytes: MAX_PERSISTED_STREAM_BYTES,
      ...parsedCursor
    });

    const icons = new Map(listOverrides().map(override => [override.id, override.icon]));
    const members = listCliMembers();
    const conversationAgent = projectAgentPresentation(conversation, icons);
    const fittedRaw: ConversationMessage[] = [];
    const fittedItems: MessageSummary[] = [];
    const messageAgents: Record<string, AgentPresentation> = {};
    let usedBytes = Buffer.byteLength(
      JSON.stringify({
        items: [],
        nextCursor: "before:9999999999:9999-12-31T23:59:59.999Z",
        conversationAgent,
        messageAgents: {}
      }),
      "utf8"
    );

    for (const raw of candidates) {
      const projected = projectRemoteMessage(raw, attachmentContext);
      let agentEntryBytes = 0;
      let authorPresentation: AgentPresentation | undefined;
      if (raw.role === "assistant" && ID.test(raw.id)) {
        const member = (raw.agentId ? members.find(candidate => candidate.id === raw.agentId) : undefined) ??
          (raw.agentName ? members.find(candidate => candidate.name === raw.agentName) : undefined);
        authorPresentation = projectAgentPresentation({
          agentId: raw.agentId ?? member?.id ?? conversation.agentId,
          agentName: raw.agentName ?? member?.name ?? conversation.agentName,
          adapter: raw.adapter ?? member?.cli.adapter ?? conversation.adapter
        }, icons);
        agentEntryBytes =
          Buffer.byteLength(JSON.stringify(raw.id), "utf8") +
          Buffer.byteLength(JSON.stringify(authorPresentation), "utf8") +
          2;
      }
      const itemBytes = Buffer.byteLength(JSON.stringify(projected), "utf8") + 1 + agentEntryBytes;
      if (fittedItems.length > 0 && usedBytes + itemBytes > MAX_MESSAGE_PAGE_BYTES) {
        break;
      }
      usedBytes += itemBytes;
      fittedRaw.push(raw);
      fittedItems.push(projected);
      if (authorPresentation) {
        messageAgents[raw.id] = authorPresentation;
      }
    }

    const truncatedByBudget = fittedRaw.length < candidates.length;
    const hasMore = dbHasMore || truncatedByBudget;
    const oldestRaw = fittedRaw[fittedRaw.length - 1];
    const nextCursor = hasMore && oldestRaw ? formatMessageCursor(oldestRaw) : null;
    fittedItems.reverse();
    return { items: fittedItems, nextCursor, conversationAgent, messageAgents };
  }
  tasks() {
    const rows = listTasks({ limit: PAGE_MAX }).filter(row => ID.test(row.id));
    const conversationIds = listTaskConversationIds(rows.map(row => row.id));
    return rows.map(row => projectTask(row, conversationIds.get(row.id)));
  }
  task(id: string) {
    if (!ID.test(id)) return undefined;
    const t = getTask(id);
    if (!t || !ID.test(t.id)) return undefined;
    const conversationIds = listTaskConversationIds([t.id]);
    return projectTask(t, conversationIds.get(t.id));
  }
  async taskLog(taskId: string) { const log = await readTaskLog(taskId, { limit: PAGE_MAX, maxBytes: 32_768 }); return log.entries.map((entry, index) => ({ seq: index, text: safeText(entry.content, 4096), createdAt: entry.ts || new Date(0).toISOString() })); }
  workflows() { return listActiveWorkflowRuns().filter((w: any) => typeof w?.id === "string" && ID.test(w.id)).map((w: any) => ({ workflowId: w.id, name: safeText(w.name || w.workflowId || w.id, 120).trim() || "工作流", status: normalizeFlowStatus(w.status), updatedAt: w.updatedAt || w.startedAt || new Date(0).toISOString() })); }
  delegations() { return listDelegationTeams().filter(t => ID.test(t.id)).map(t => ({ delegationId: t.id, name: safeText(t.name, 120).trim() || "团队", status: t.enabled ? "idle" as const : "stopped" as const, updatedAt: new Date(0).toISOString() })); }
  delegation(id: string) { const t = getDelegationTeam(id); return t && ID.test(t.id) ? { delegationId: t.id, name: safeText(t.name, 120).trim() || "团队", status: t.enabled ? "idle" as const : "stopped" as const, updatedAt: new Date(0).toISOString() } : undefined; }
  paged<T>(items: T[], cursor?: string, limit?: number) { return page(items, cursor, limit); }
}
function projectTask(t: CliTaskRow, conversationId?: string) {
  return {
    taskId: t.id,
    title: safeText(t.promptSummary || t.prompt, 200).trim() || "任务",
    status: normalizeTaskStatus(t.status),
    ...(conversationId && ID.test(conversationId) ? { conversationId } : {}),
    updatedAt: t.updatedAt
  } satisfies TaskSummary;
}

function normalizeTaskStatus(value: string): "pending" | "running" | "blocked" | "completed" | "failed" | "cancelled" {
  if (value === "done") return "completed";
  if (value === "killed") return "cancelled";
  return (["pending", "running", "blocked", "completed", "failed", "cancelled"] as const).includes(value as any) ? value as any : "failed";
}
function normalizeFlowStatus(value: unknown): "idle" | "running" | "paused" | "blocked" | "completed" | "failed" | "stopped" { return (["idle", "running", "paused", "blocked", "completed", "failed", "stopped"] as const).includes(value as any) ? value as any : "failed"; }
