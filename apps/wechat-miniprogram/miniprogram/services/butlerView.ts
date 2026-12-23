/**
 * Pure ViewModels for ButlerBuddy cards, workbench tabs, worktree inspector,
 * persistent memories, proactive settings, and chat inline companion surfaces.
 *
 * Intentionally contains no RPC transport names or side effects so it can be
 * unit-tested directly and imported safely by pages.
 */

import type {
  RemoteButlerDispatchedTask,
  RemoteButlerInboxItem,
  RemoteButlerInboxKind,
  RemoteButlerInboxStatus,
  RemoteButlerMemoryCategory,
  RemoteButlerMemoryItem,
  RemoteButlerMemorySource,
  RemoteButlerProactiveReplyMode,
  RemoteButlerWorktreeStatus
} from "../protocol/remote.generated";
import type { ConversationListState } from "../stores/conversationStore";
import type { MessageStoreState } from "../stores/messageStore";
import type { RunStoreState } from "../stores/runStore";
import { agentAvatarSrc, inferAgentIconKey } from "../utils/agentAvatar";
import { compareConversationsByActivity, conversationActivityTimestamp } from "../utils/order";
import { displayConversationTitle, formatConversationClock, previewText, type Tone } from "../utils/view";
import type { ButlerActionState, ButlerState } from "./butlerFlow";

export const BUTLER_AGENT_ID = "cli-butlerbuddy" as const;
export const BUTLER_ICON_KEY = "bilibili" as const;

export type ButlerWorkbenchTab = "chats" | "inbox" | "dispatches" | "memory";
export type ButlerInboxFilter = "pending" | "all";
export type ButlerMemoryCategoryFilter = "all" | RemoteButlerMemoryCategory;

export function isButlerAgentId(agentId: string | undefined | null): boolean {
  return agentId === BUTLER_AGENT_ID;
}

function inboxKindLabel(kind: RemoteButlerInboxKind): string {
  switch (kind) {
    case "approval":
      return "待确认";
    case "report":
      return "汇报";
    case "alert":
      return "提醒";
    default:
      return "消息";
  }
}

function inboxKindTone(kind: RemoteButlerInboxKind): Tone {
  switch (kind) {
    case "approval":
      return "warn";
    case "alert":
      return "error";
    case "report":
    default:
      return "ok";
  }
}

function inboxStatusLabel(status: RemoteButlerInboxStatus): string {
  switch (status) {
    case "pending":
      return "待处理";
    case "approved":
      return "已批准";
    case "dismissed":
      return "已忽略";
    case "resolved":
      return "已解决";
    default:
      return "未知";
  }
}

function worktreeStatusLabel(status: RemoteButlerWorktreeStatus | undefined): string {
  switch (status) {
    case "active":
      return "待合并";
    case "applied":
      return "已合并";
    case "cleaned":
      return "已清理";
    default:
      return "";
  }
}

function dispatchStatusLabel(status: RemoteButlerDispatchedTask["status"]): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "已失败";
    case "cancelled":
      return "已取消";
    default:
      return "未知";
  }
}

function dispatchStatusTone(status: RemoteButlerDispatchedTask["status"]): "brand" | "ok" | "error" | "neutral" {
  switch (status) {
    case "running":
      return "brand";
    case "completed":
      return "ok";
    case "failed":
      return "error";
    case "cancelled":
    default:
      return "neutral";
  }
}

function memoryCategoryLabel(category: RemoteButlerMemoryCategory): string {
  switch (category) {
    case "preference":
      return "偏好";
    case "project":
      return "项目";
    case "workflow":
      return "工作流";
    case "fact":
      return "事实";
    default:
      return "记录";
  }
}

function memorySourceLabel(source: RemoteButlerMemorySource): string {
  switch (source) {
    case "manual":
      return "手动";
    case "butler_tool":
      return "管家提炼";
    case "auto_digest":
      return "自动整理";
    default:
      return "未知";
  }
}

function proactiveReplyModeLabel(mode: RemoteButlerProactiveReplyMode): string {
  switch (mode) {
    case "all":
      return "全部主动汇报";
    case "attention_only":
      return "仅需关注/失败";
    case "off":
      return "关闭主动汇报";
    default:
      return "默认";
  }
}

function formatOfflineCachedHint(isOnline: boolean, cachedAtMs: number | null, nowMs: number): string {
  if (isOnline || cachedAtMs === null) return "";
  return `离线缓存 · 更新于 ${formatConversationClock(new Date(cachedAtMs).toISOString(), nowMs)}`;
}

function formatDurationText(startedAt: string, endedAt?: string): string {
  if (!endedAt) return "";
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return "";
  const sec = Math.max(1, Math.round((endMs - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function actionBusy(action: ButlerActionState | undefined): boolean {
  return action?.phase === "in_flight" || action?.phase === "unknown";
}

function actionHintText(action: ButlerActionState | undefined): string {
  if (!action) return "";
  return action.phase === "in_flight" || action.phase === "unknown" || action.phase === "error"
    ? action.message
    : "";
}

export interface HomeButlerCardView {
  readonly visible: boolean;
  readonly loading: boolean;
  readonly agentName: string;
  readonly agentIconSrc: string;
  readonly pendingCount: number;
  readonly unreadCount: number;
  readonly badgeCount: number;
  readonly runningDispatchCount: number;
  readonly activeWorktreeCount: number;
  readonly memoryCount: number;
  readonly statusText: string;
  readonly latestHeadline: string;
  readonly canNewChat: boolean;
  readonly defaultConversationId: string;
  readonly chatBusy: boolean;
  readonly cachedHint: string;
}

export const EMPTY_HOME_BUTLER_CARD: HomeButlerCardView = {
  visible: false,
  loading: false,
  agentName: "ButlerBuddy",
  agentIconSrc: agentAvatarSrc(BUTLER_ICON_KEY),
  pendingCount: 0,
  unreadCount: 0,
  badgeCount: 0,
  runningDispatchCount: 0,
  activeWorktreeCount: 0,
  memoryCount: 0,
  statusText: "",
  latestHeadline: "",
  canNewChat: false,
  defaultConversationId: "",
  chatBusy: false,
  cachedHint: ""
};

export function buildHomeButlerCardView(
  state: ButlerState,
  options: {
    readonly hasHost: boolean;
    readonly isOnline: boolean;
    readonly canWrite: boolean;
    readonly nowMs?: number;
  }
): HomeButlerCardView {
  const nowMs = options.nowMs ?? Date.now();
  const visible =
    options.hasHost &&
    !state.unsupported &&
    (state.available || state.loading || state.cachedAtMs !== null || state.updatedAt !== null);

  if (!visible) {
    return EMPTY_HOME_BUTLER_CARD;
  }

  const pendingCount = state.inboxSummary.pendingCount;
  const unreadCount = state.inboxSummary.unreadCount;
  const runningDispatchCount = state.dispatches.filter((item) => item.status === "running").length;
  const activeWorktreeCount = state.dispatches.filter(
    (item) => item.workspaceMode === "worktree" && item.worktreeStatus === "active"
  ).length;
  const memoryCount = state.memories.filter((item) => item.enabled).length;

  const statusParts: string[] = [];
  if (pendingCount > 0) statusParts.push(`${pendingCount} 项待确认`);
  if (unreadCount > 0) statusParts.push(`${unreadCount} 条未读`);
  if (runningDispatchCount > 0) statusParts.push(`${runningDispatchCount} 个后台任务运行中`);
  if (activeWorktreeCount > 0) statusParts.push(`${activeWorktreeCount} 项改动待合并`);
  if (statusParts.length === 0 && memoryCount > 0) {
    statusParts.push(`已启用 ${memoryCount} 条记忆`);
  }

  const statusText =
    statusParts.length > 0
      ? statusParts.join(" · ")
      : state.loading
        ? "正在同步管家状态…"
        : "待命 · 可随时发起管家对话";

  const latestPending = state.inboxItems.find((item) => item.status === "pending");
  const latestRunning = state.dispatches.find((item) => item.status === "running");
  const latestHeadline = previewText(
    state.inboxSummary.latestPendingTitle || latestPending?.title || latestRunning?.title || "",
    120
  );

  const defaultConversationId = state.defaultConversationId ?? "";
  const canNewChat = options.hasHost && options.isOnline && options.canWrite;
  const chatBusy = actionBusy(state.actions["session:ensure"]);

  return {
    visible: true,
    loading: state.loading && !state.updatedAt && state.cachedAtMs === null,
    agentName: previewText(state.agentName || "ButlerBuddy", 40) || "ButlerBuddy",
    agentIconSrc: agentAvatarSrc(BUTLER_ICON_KEY),
    pendingCount,
    unreadCount,
    badgeCount: pendingCount > 0 ? pendingCount : unreadCount,
    runningDispatchCount,
    activeWorktreeCount,
    memoryCount,
    statusText,
    latestHeadline,
    canNewChat,
    defaultConversationId,
    chatBusy,
    cachedHint: formatOfflineCachedHint(options.isOnline, state.cachedAtMs, nowMs)
  };
}

export interface ButlerConversationRowView {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly isRunning: boolean;
  readonly isUnread: boolean;
  readonly hasPendingDecision: boolean;
  readonly archived: boolean;
  readonly isDefault: boolean;
}

export interface ButlerInboxItemView {
  readonly id: string;
  readonly kind: RemoteButlerInboxKind;
  readonly kindLabel: string;
  readonly kindTone: Tone;
  readonly status: RemoteButlerInboxStatus;
  readonly statusLabel: string;
  readonly unread: boolean;
  readonly title: string;
  readonly summary: string;
  readonly detail: string;
  readonly createdText: string;
  readonly sourceLabel: string;
  readonly resolutionNote: string;
  readonly approveLabel: string;
  readonly canApprove: boolean;
  readonly canDismiss: boolean;
  readonly canMarkRead: boolean;
  readonly canOpenTarget: boolean;
  readonly targetConversationId: string;
  readonly hasWorktree: boolean;
  readonly dispatchId: string;
  readonly canInspectWorktree: boolean;
  readonly busy: boolean;
  readonly actionHint: string;
}

export interface ButlerDispatchItemView {
  readonly dispatchId: string;
  readonly conversationId: string;
  readonly replyConversationId: string;
  readonly title: string;
  readonly agentName: string;
  readonly agentIconKey: string;
  readonly agentIconSrc: string;
  readonly projectName: string;
  readonly modeLabel: string;
  readonly workspaceLabel: string;
  readonly branch: string;
  readonly status: RemoteButlerDispatchedTask["status"];
  readonly statusLabel: string;
  readonly statusTone: "brand" | "ok" | "error" | "neutral";
  readonly startedText: string;
  readonly durationText: string;
  readonly worktreeStatus: RemoteButlerWorktreeStatus | "";
  readonly worktreeStatusLabel: string;
  readonly error: string;
  readonly canOpenChat: boolean;
  readonly canCancel: boolean;
  readonly isWorktree: boolean;
  readonly canInspectWorktree: boolean;
  readonly canApplyWorktree: boolean;
  readonly canCleanupWorktree: boolean;
  readonly busyCancel: boolean;
  readonly busyWorktree: boolean;
  readonly actionHint: string;
}

export interface ButlerWorktreeFileView {
  readonly status: string;
  readonly statusLabel: string;
  readonly path: string;
}

export interface ButlerWorktreeInspectorView {
  readonly open: boolean;
  readonly dispatchId: string;
  readonly title: string;
  readonly branch: string;
  readonly projectName: string;
  readonly loading: boolean;
  readonly error: string;
  readonly exists: boolean;
  readonly worktreeStatus: RemoteButlerWorktreeStatus | "";
  readonly worktreeStatusLabel: string;
  readonly committedCount: number;
  readonly mainRepoClean: boolean;
  readonly changedFiles: readonly ButlerWorktreeFileView[];
  readonly diffStat: string;
  readonly diffPreview: string;
  readonly truncated: boolean;
  readonly canApply: boolean;
  readonly canCleanup: boolean;
  readonly busy: boolean;
  readonly actionHint: string;
}

export const EMPTY_WORKTREE_INSPECTOR: ButlerWorktreeInspectorView = {
  open: false,
  dispatchId: "",
  title: "",
  branch: "",
  projectName: "",
  loading: false,
  error: "",
  exists: false,
  worktreeStatus: "",
  worktreeStatusLabel: "",
  committedCount: 0,
  mainRepoClean: true,
  changedFiles: [],
  diffStat: "",
  diffPreview: "",
  truncated: false,
  canApply: false,
  canCleanup: false,
  busy: false,
  actionHint: ""
};

export interface ButlerMemoryItemView {
  readonly id: string;
  readonly category: RemoteButlerMemoryCategory;
  readonly categoryLabel: string;
  readonly title: string;
  readonly content: string;
  readonly preview: string;
  readonly sourceLabel: string;
  readonly pinned: boolean;
  readonly enabled: boolean;
  readonly updatedText: string;
  readonly busy: boolean;
  readonly actionHint: string;
}

export interface ButlerSettingsView {
  readonly replyMode: RemoteButlerProactiveReplyMode;
  readonly replyModeLabel: string;
  readonly quietHoursEnabled: boolean;
  readonly quietHoursStart: string;
  readonly quietHoursEnd: string;
  readonly saving: boolean;
  readonly canEdit: boolean;
  readonly actionHint: string;
}

export interface ButlerWorkbenchView {
  readonly runtimePicker: {
    readonly labels: readonly string[];
    readonly index: number;
    readonly canEdit: boolean;
    readonly saving: boolean;
    readonly needsUpgrade: boolean;
  };
  readonly hasHost: boolean;
  readonly unsupported: boolean;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly offlineCached: boolean;
  readonly offlineHint: string;
  readonly errorText: string;
  readonly agentName: string;
  readonly agentIconSrc: string;
  readonly defaultConversationId: string;
  readonly canNewChat: boolean;
  readonly sessionBusy: boolean;
  readonly tab: ButlerWorkbenchTab;
  readonly inboxFilter: ButlerInboxFilter;
  readonly memoryCategory: ButlerMemoryCategoryFilter;
  readonly totalChatCount: number;
  readonly chatItems: readonly ButlerConversationRowView[];
  readonly pendingCount: number;
  readonly unreadCount: number;
  readonly totalInboxCount: number;
  readonly canMarkAllRead: boolean;
  readonly runningDispatchCount: number;
  readonly totalDispatchCount: number;
  readonly memoryCount: number;
  readonly inboxItems: readonly ButlerInboxItemView[];
  readonly dispatches: readonly ButlerDispatchItemView[];
  readonly memories: readonly ButlerMemoryItemView[];
  readonly settings: ButlerSettingsView;
  readonly worktreeInspector: ButlerWorktreeInspectorView;
  readonly canWrite: boolean;
}

export const EMPTY_BUTLER_WORKBENCH: ButlerWorkbenchView = {
  runtimePicker: { labels: [], index: -1, canEdit: false, saving: false, needsUpgrade: false },
  hasHost: false,
  unsupported: false,
  loading: false,
  refreshing: false,
  offlineCached: false,
  offlineHint: "",
  errorText: "",
  agentName: "ButlerBuddy",
  agentIconSrc: agentAvatarSrc(BUTLER_ICON_KEY),
  defaultConversationId: "",
  canNewChat: false,
  sessionBusy: false,
  tab: "chats",
  inboxFilter: "pending",
  memoryCategory: "all",
  totalChatCount: 0,
  chatItems: [],
  pendingCount: 0,
  unreadCount: 0,
  totalInboxCount: 0,
  canMarkAllRead: false,
  runningDispatchCount: 0,
  totalDispatchCount: 0,
  memoryCount: 0,
  inboxItems: [],
  dispatches: [],
  memories: [],
  settings: {
    replyMode: "all",
    replyModeLabel: proactiveReplyModeLabel("all"),
    quietHoursEnabled: false,
    quietHoursStart: "23:00",
    quietHoursEnd: "08:00",
    saving: false,
    canEdit: false,
    actionHint: ""
  },
  worktreeInspector: EMPTY_WORKTREE_INSPECTOR,
  canWrite: false
};

function fileStatusLabel(status: string): string {
  const code = status.trim().toUpperCase();
  if (code.includes("A") || code === "??") return "新增";
  if (code.includes("D")) return "删除";
  if (code.includes("R")) return "重命名";
  if (code.includes("M")) return "修改";
  return code || "变更";
}

function buildWorktreeInspectorView(
  state: ButlerState,
  dispatchId: string | null,
  open: boolean,
  writable: boolean
): ButlerWorktreeInspectorView {
  if (!open || !dispatchId) {
    return EMPTY_WORKTREE_INSPECTOR;
  }
  const dispatch = state.dispatches.find((item) => item.dispatchId === dispatchId);
  const detail = state.worktreeDetails[dispatchId];
  const loading = state.loadingWorktreeId === dispatchId;
  const error = state.worktreeError?.dispatchId === dispatchId ? state.worktreeError.message : "";
  const action = state.actions[`worktree:${dispatchId}`];
  const busy = actionBusy(action);
  const status: RemoteButlerWorktreeStatus | "" = detail?.worktreeStatus ?? dispatch?.worktreeStatus ?? "";
  const exists = detail?.exists ?? status === "active";

  return {
    open: true,
    dispatchId,
    title: dispatch?.title ?? "后台任务工作区",
    branch: dispatch?.branch ?? "",
    projectName: dispatch?.projectName ?? "",
    // Keep the current preview mounted during a recheck. Actions below still wait for it.
    loading: loading && !detail,
    error,
    exists,
    worktreeStatus: status,
    worktreeStatusLabel: worktreeStatusLabel(status || undefined),
    committedCount: detail?.committedCount ?? 0,
    mainRepoClean: detail?.mainRepoClean ?? true,
    changedFiles: (detail?.changedFiles ?? []).slice(0, 80).map((file) => ({
      status: file.status,
      statusLabel: fileStatusLabel(file.status),
      path: file.path
    })),
    diffStat: detail?.diffStat ?? "",
    diffPreview: detail?.diffPreview ?? "",
    truncated: detail?.truncated ?? false,
    canApply: writable && !busy && !loading && exists && status === "active",
    canCleanup: writable && !busy && !loading && exists && status !== "cleaned",
    busy,
    actionHint: actionHintText(action)
  };
}

function buildDispatchItemView(
  task: RemoteButlerDispatchedTask,
  state: ButlerState,
  isOnline: boolean,
  writable: boolean,
  nowMs: number,
  failedAgentIcons?: ReadonlySet<string>
): ButlerDispatchItemView {
  const iconKey = inferAgentIconKey(task.agentId, task.agentName) ?? "";
  const cancelAction = state.actions[`dispatch:${task.dispatchId}:cancel`];
  const worktreeAction = state.actions[`worktree:${task.dispatchId}`];
  const isWorktree = task.workspaceMode === "worktree";
  const wtStatus = task.worktreeStatus ?? "";
  const busyCancel = actionBusy(cancelAction);
  const busyWorktree = actionBusy(worktreeAction);
  const actionHint = actionHintText(cancelAction) || actionHintText(worktreeAction);

  return {
    dispatchId: task.dispatchId,
    conversationId: task.conversationId,
    replyConversationId: task.replyConversationId ?? "",
    title: previewText(task.title, 120),
    agentName: previewText(task.agentName, 40) || "Agent",
    agentIconKey: iconKey,
    agentIconSrc: iconKey && !failedAgentIcons?.has(iconKey) ? agentAvatarSrc(iconKey) : "",
    projectName: previewText(task.projectName ?? "", 60),
    modeLabel: task.mode === "research" ? "只读调研" : "写入代码",
    workspaceLabel: isWorktree ? "Worktree 隔离" : "本地工作区",
    branch: task.branch ?? "",
    status: task.status,
    statusLabel: dispatchStatusLabel(task.status),
    statusTone: dispatchStatusTone(task.status),
    startedText: formatConversationClock(task.startedAt, nowMs),
    durationText: formatDurationText(task.startedAt, task.endedAt),
    worktreeStatus: wtStatus,
    worktreeStatusLabel: worktreeStatusLabel(task.worktreeStatus),
    error: task.error ?? "",
    canOpenChat: task.conversationId.length > 0,
    canCancel: writable && task.status === "running" && !busyCancel,
    isWorktree,
    canInspectWorktree: isOnline && isWorktree && task.status !== "running",
    canApplyWorktree: writable && isWorktree && wtStatus === "active" && !busyWorktree,
    canCleanupWorktree: writable && isWorktree && wtStatus !== "cleaned" && Boolean(wtStatus) && !busyWorktree,
    busyCancel,
    busyWorktree,
    actionHint
  };
}

function buildInboxItemView(
  item: RemoteButlerInboxItem,
  state: ButlerState,
  isOnline: boolean,
  writable: boolean,
  nowMs: number,
  worktreeDispatchIds: ReadonlySet<string>
): ButlerInboxItemView {
  const action = state.actions[`inbox:${item.id}`];
  const allAction = state.actions["inbox:all"];
  const busy = actionBusy(action) || actionBusy(allAction);
  const dispatchId = item.dispatchId ?? "";
  const targetConversationId = item.proposedAction?.conversationId ?? item.conversationId ?? item.replyConversationId ?? "";
  const hasWorktree = dispatchId.length > 0 && worktreeDispatchIds.has(dispatchId);
  const canApprove = writable && item.status === "pending" && item.kind === "approval" && !busy;
  const approveLabel =
    item.proposedAction?.label ||
    (item.proposedAction?.type === "run_scheduled_task" ? "批准并运行" : "批准并执行");

  return {
    id: item.id,
    kind: item.kind,
    kindLabel: inboxKindLabel(item.kind),
    kindTone: inboxKindTone(item.kind),
    status: item.status,
    statusLabel: inboxStatusLabel(item.status),
    unread: !item.readAt,
    title: previewText(item.title, 120),
    summary: previewText(item.summary, 320),
    detail: item.detail ?? "",
    createdText: formatConversationClock(item.createdAt, nowMs),
    sourceLabel:
      item.sourceKind === "scheduled_task"
        ? "定时任务"
        : item.sourceKind === "system"
          ? "系统"
          : "ButlerBuddy",
    resolutionNote: item.resolutionNote ?? "",
    approveLabel,
    canApprove,
    canDismiss: writable && item.status === "pending" && !busy,
    canMarkRead: writable && !item.readAt && !busy,
    canOpenTarget: targetConversationId.length > 0,
    targetConversationId,
    hasWorktree,
    dispatchId,
    canInspectWorktree: isOnline && hasWorktree,
    busy,
    actionHint: actionHintText(action)
  };
}

function buildButlerConversationRows(
  state: ButlerState,
  conversations: ConversationListState | undefined,
  runs: RunStoreState | undefined,
  messages: MessageStoreState | undefined,
  nowMs: number
): readonly ButlerConversationRowView[] {
  if (!conversations) return [];
  const runningConversationIds = new Set<string>();
  const pendingDecisionConversationIds = new Set<string>();
  const latestRunAgentByConversation = new Map<string, string>();
  if (runs) {
    for (const runId of runs.runOrder) {
      const run = runs.runsById[runId];
      if (!run) continue;
      if (run.status === "running") runningConversationIds.add(run.conversationId);
      if (run.agentId && !latestRunAgentByConversation.has(run.conversationId)) {
        latestRunAgentByConversation.set(run.conversationId, run.agentId);
      }
    }
    for (const decisionId of runs.decisionOrder) {
      const decision = runs.decisionsById[decisionId];
      if (decision && decision.status !== "resolved") {
        pendingDecisionConversationIds.add(decision.conversationId);
      }
    }
  }

  return [...conversations.items]
    .filter((conv) => {
      const hasProject = typeof conv.projectId === "string" && conv.projectId.trim().length > 0;
      if (hasProject) return false;
      const agentId =
        conversations.conversationAgents?.[conv.conversationId]?.agentId ??
        messages?.threads[conv.conversationId]?.conversationAgent?.agentId ??
        latestRunAgentByConversation.get(conv.conversationId);
      return agentId === BUTLER_AGENT_ID || conv.conversationId === state.defaultConversationId;
    })
    .sort(compareConversationsByActivity)
    .map((conv) => {
      const isRunning = runningConversationIds.has(conv.conversationId);
      const isUnread = !isRunning && conversations.unreadConversations?.[conv.conversationId] !== undefined;
      return {
        id: conv.conversationId,
        title: displayConversationTitle(conv.title, 80) || "ButlerBuddy 对话",
        updatedAt: formatConversationClock(conversationActivityTimestamp(conv), nowMs),
        isRunning,
        isUnread,
        hasPendingDecision: pendingDecisionConversationIds.has(conv.conversationId),
        archived: conv.archived,
        isDefault: conv.conversationId === state.defaultConversationId
      };
    });
}

export function buildButlerWorkbenchView(
  state: ButlerState,
  options: {
    readonly hasHost: boolean;
    readonly isOnline: boolean;
    readonly canWrite: boolean;
    readonly tab: ButlerWorkbenchTab;
    readonly inboxFilter: ButlerInboxFilter;
    readonly memoryCategory: ButlerMemoryCategoryFilter;
    readonly activeWorktreeDispatchId: string | null;
    readonly inspectorOpen: boolean;
    readonly conversations?: ConversationListState;
    readonly runs?: RunStoreState;
    readonly messages?: MessageStoreState;
    readonly failedAgentIcons?: ReadonlySet<string>;
    readonly nowMs?: number;
  }
): ButlerWorkbenchView {
  const nowMs = options.nowMs ?? Date.now();
  const writable = options.hasHost && options.isOnline && options.canWrite;
  const worktreeDispatchIds = new Set(
    state.dispatches.filter((item) => item.workspaceMode === "worktree").map((item) => item.dispatchId)
  );

  const filteredInbox =
    options.inboxFilter === "pending"
      ? state.inboxItems.filter((item) => item.status === "pending")
      : state.inboxItems;
  const inboxItems = filteredInbox.map((item) =>
    buildInboxItemView(item, state, options.isOnline, writable, nowMs, worktreeDispatchIds)
  );

  const dispatches = state.dispatches.map((task) =>
    buildDispatchItemView(task, state, options.isOnline, writable, nowMs, options.failedAgentIcons)
  );

  const filteredMemories =
    options.memoryCategory === "all"
      ? state.memories
      : state.memories.filter((item) => item.category === options.memoryCategory);
  const memories: ButlerMemoryItemView[] = filteredMemories.map((item: RemoteButlerMemoryItem) => {
    const action = state.actions[`memory:${item.id}`];
    return {
      id: item.id,
      category: item.category,
      categoryLabel: memoryCategoryLabel(item.category),
      title: previewText(item.title, 120),
      content: item.content,
      preview: previewText(item.content, 180),
      sourceLabel: memorySourceLabel(item.source),
      pinned: item.pinned,
      enabled: item.enabled,
      updatedText: formatConversationClock(item.updatedAt, nowMs),
      busy: actionBusy(action),
      actionHint: actionHintText(action)
    };
  });

  const settingsAction = state.actions["settings:save"];
  const changingRuntime = settingsAction?.action === "setRuntime";
  const sessionAction = state.actions["session:ensure"];
  const allReadAction = state.actions["inbox:all"];
  const runtimeIndex = state.runtime?.options.findIndex(({ key }) => key === state.runtime?.key) ?? -1;
  const offlineCached = !options.isOnline && state.cachedAtMs !== null;

  const chatItems = buildButlerConversationRows(
    state,
    options.conversations,
    options.runs,
    options.messages,
    nowMs
  );

  return {
    hasHost: options.hasHost,
    runtimePicker: {
      labels: state.runtime?.options.map(({ label }) => label) ?? [],
      index: runtimeIndex,
      saving: changingRuntime && actionBusy(settingsAction),
      canEdit: runtimeIndex >= 0 && writable && !state.unsupported && !state.refreshing && !state.error &&
        !actionBusy(settingsAction) && !actionBusy(sessionAction),
      needsUpgrade: !state.runtime && options.isOnline && !!state.updatedAt && !state.error
    },
    unsupported: state.unsupported,
    loading: state.loading && !state.updatedAt && state.cachedAtMs === null,
    refreshing: state.refreshing,
    offlineCached,
    offlineHint: formatOfflineCachedHint(options.isOnline, state.cachedAtMs, nowMs),
    errorText: state.error ?? "",
    agentName: previewText(state.agentName || "ButlerBuddy", 40) || "ButlerBuddy",
    agentIconSrc: agentAvatarSrc(BUTLER_ICON_KEY),
    defaultConversationId: state.defaultConversationId ?? "",
    canNewChat: writable && !actionBusy(sessionAction),
    sessionBusy: actionBusy(sessionAction),
    tab: options.tab,
    inboxFilter: options.inboxFilter,
    memoryCategory: options.memoryCategory,
    totalChatCount: chatItems.length,
    chatItems,
    pendingCount: state.inboxSummary.pendingCount,
    unreadCount: state.inboxSummary.unreadCount,
    totalInboxCount: state.inboxItems.length,
    canMarkAllRead: writable && state.inboxSummary.unreadCount > 0 && !actionBusy(allReadAction),
    runningDispatchCount: state.dispatches.filter((item) => item.status === "running").length,
    totalDispatchCount: state.dispatches.length,
    memoryCount: state.memories.length,
    inboxItems,
    dispatches,
    memories,
    settings: {
      replyMode: state.proactiveSettings.replyMode,
      replyModeLabel: proactiveReplyModeLabel(state.proactiveSettings.replyMode),
      quietHoursEnabled: state.proactiveSettings.quietHoursEnabled,
      quietHoursStart: state.proactiveSettings.quietHoursStart,
      quietHoursEnd: state.proactiveSettings.quietHoursEnd,
      saving: !changingRuntime && actionBusy(settingsAction),
      canEdit: writable && !actionBusy(settingsAction),
      actionHint: changingRuntime ? "" : actionHintText(settingsAction)
    },
    worktreeInspector: buildWorktreeInspectorView(
      state,
      options.activeWorktreeDispatchId,
      options.inspectorOpen,
      writable
    ),
    canWrite: writable
  };
}

export interface ChatProactiveInboxFooterView {
  readonly inboxId: string;
  readonly kindLabel: string;
  readonly kindTone: Tone;
  readonly status: RemoteButlerInboxStatus;
  readonly statusLabel: string;
  readonly title: string;
  readonly approveLabel: string;
  readonly canApprove: boolean;
  readonly canDismiss: boolean;
  readonly canOpenTarget: boolean;
  readonly targetConversationId: string;
  readonly hasWorktree: boolean;
  readonly dispatchId: string;
  readonly canInspectWorktree: boolean;
  readonly busy: boolean;
  readonly actionHint: string;
  readonly resolutionNote: string;
}

export interface ChatLinkedDispatchView {
  readonly dispatchId: string;
  readonly conversationId: string;
  readonly title: string;
  readonly agentName: string;
  readonly status: RemoteButlerDispatchedTask["status"];
  readonly statusLabel: string;
  readonly statusTone: "brand" | "ok" | "error" | "neutral";
  readonly workspaceLabel: string;
  readonly worktreeStatus: RemoteButlerWorktreeStatus | "";
  readonly worktreeStatusLabel: string;
  readonly canOpenChat: boolean;
  readonly canCancel: boolean;
  readonly isWorktree: boolean;
  readonly canInspectWorktree: boolean;
  readonly canApplyWorktree: boolean;
  readonly busy: boolean;
  readonly actionHint: string;
}

export interface ChatButlerCompanionView {
  readonly visible: boolean;
  readonly isButlerConversation: boolean;
  readonly agentIconSrc: string;
  readonly pendingCount: number;
  readonly unreadCount: number;
  readonly runningDispatchCount: number;
  readonly summaryText: string;
  readonly workbenchActionLabel: string;
  readonly canOpenWorkbench: boolean;
  readonly linkedDispatches: readonly ChatLinkedDispatchView[];
  readonly proactiveByMessageId: Readonly<Record<string, ChatProactiveInboxFooterView>>;
  readonly hasProactiveFooters: boolean;
}

export const EMPTY_CHAT_BUTLER_COMPANION: ChatButlerCompanionView = {
  visible: false,
  isButlerConversation: false,
  agentIconSrc: agentAvatarSrc(BUTLER_ICON_KEY),
  pendingCount: 0,
  unreadCount: 0,
  runningDispatchCount: 0,
  summaryText: "",
  workbenchActionLabel: "",
  canOpenWorkbench: false,
  linkedDispatches: [],
  proactiveByMessageId: {},
  hasProactiveFooters: false
};

export function buildChatButlerCompanionView(input: {
  readonly butler: ButlerState;
  readonly conversationId: string;
  readonly isButlerConversation: boolean;
  readonly hasHost: boolean;
  readonly isOnline: boolean;
  readonly canWrite: boolean;
}): ChatButlerCompanionView {
  const { butler, conversationId } = input;
  if (!input.hasHost || butler.unsupported) {
    return EMPTY_CHAT_BUTLER_COMPANION;
  }

  const writable = input.isOnline && input.canWrite;
  const worktreeDispatchIds = new Set(
    butler.dispatches.filter((item) => item.workspaceMode === "worktree").map((item) => item.dispatchId)
  );

  const proactiveByMessageId: Record<string, ChatProactiveInboxFooterView> = {};
  for (const item of butler.inboxItems) {
    if (!item.replyMessageId) continue;
    if (item.replyConversationId && item.replyConversationId !== conversationId) continue;
    if (!item.replyConversationId && !input.isButlerConversation) continue;
    const action = butler.actions[`inbox:${item.id}`];
    const busy = actionBusy(action);
    const dispatchId = item.dispatchId ?? "";
    const targetConversationId = item.proposedAction?.conversationId ?? item.conversationId ?? "";
    const hasWorktree = dispatchId.length > 0 && worktreeDispatchIds.has(dispatchId);
    proactiveByMessageId[item.replyMessageId] = {
      inboxId: item.id,
      kindLabel: inboxKindLabel(item.kind),
      kindTone: inboxKindTone(item.kind),
      status: item.status,
      statusLabel: inboxStatusLabel(item.status),
      title: previewText(item.title, 100),
      approveLabel:
        item.proposedAction?.label ||
        (item.proposedAction?.type === "run_scheduled_task" ? "批准并运行" : "批准并执行"),
      canApprove: writable && item.status === "pending" && item.kind === "approval" && !busy,
      canDismiss: writable && item.status === "pending" && !busy,
      canOpenTarget: targetConversationId.length > 0 && targetConversationId !== conversationId,
      targetConversationId,
      hasWorktree,
      dispatchId,
      canInspectWorktree: input.isOnline && hasWorktree,
      busy,
      actionHint: actionHintText(action),
      resolutionNote: item.resolutionNote ?? ""
    };
  }

  const linkedDispatches: ChatLinkedDispatchView[] = [];
  for (const task of butler.dispatches) {
    const matchesThisChat = task.conversationId === conversationId || task.replyConversationId === conversationId;
    if (!matchesThisChat) continue;
    // Show running tasks, active worktrees, or tasks directly targeting this conversation.
    if (
      task.status !== "running" &&
      !(task.workspaceMode === "worktree" && task.worktreeStatus === "active") &&
      task.conversationId !== conversationId
    ) {
      continue;
    }
    const cancelAction = butler.actions[`dispatch:${task.dispatchId}:cancel`];
    const worktreeAction = butler.actions[`worktree:${task.dispatchId}`];
    const busy = actionBusy(cancelAction) || actionBusy(worktreeAction);
    const isWorktree = task.workspaceMode === "worktree";
    const wtStatus = task.worktreeStatus ?? "";
    linkedDispatches.push({
      dispatchId: task.dispatchId,
      conversationId: task.conversationId,
      title: previewText(task.title, 90),
      agentName: previewText(task.agentName, 36) || "Agent",
      status: task.status,
      statusLabel: dispatchStatusLabel(task.status),
      statusTone: dispatchStatusTone(task.status),
      workspaceLabel: isWorktree ? "Worktree" : "本地",
      worktreeStatus: wtStatus,
      worktreeStatusLabel: worktreeStatusLabel(task.worktreeStatus),
      canOpenChat: task.conversationId.length > 0 && task.conversationId !== conversationId,
      canCancel: writable && task.status === "running" && !busy,
      isWorktree,
      canInspectWorktree: input.isOnline && isWorktree && task.status !== "running",
      canApplyWorktree: writable && isWorktree && wtStatus === "active" && !busy,
      busy,
      actionHint: actionHintText(cancelAction) || actionHintText(worktreeAction)
    });
    if (linkedDispatches.length >= 3) break;
  }

  const pendingCount = butler.inboxSummary.pendingCount;
  const unreadCount = butler.inboxSummary.unreadCount;
  const runningDispatchCount = butler.dispatches.filter((item) => item.status === "running").length;
  const runningLinkedCount = linkedDispatches.filter((item) => item.status === "running").length;
  const activeWorktreeLinkedCount = linkedDispatches.filter(
    (item) => item.isWorktree && item.worktreeStatus === "active"
  ).length;
  const hasProactiveFooters = Object.keys(proactiveByMessageId).length > 0;
  const visible = linkedDispatches.length > 0 || (input.isButlerConversation && pendingCount > 0);

  if (!visible && !hasProactiveFooters) {
    return {
      ...EMPTY_CHAT_BUTLER_COMPANION,
      isButlerConversation: input.isButlerConversation
    };
  }

  const summaryParts: string[] = [];
  if (visible) {
    if (input.isButlerConversation && pendingCount > 0) {
      summaryParts.push(`收件箱 ${pendingCount} 项待确认`);
    }
    if (runningLinkedCount > 0) {
      summaryParts.push(`${runningLinkedCount} 个后台任务运行中`);
    } else if (activeWorktreeLinkedCount > 0) {
      summaryParts.push(`${activeWorktreeLinkedCount} 项改动待合并`);
    } else if (linkedDispatches.length > 0 && summaryParts.length === 0) {
      summaryParts.push("关联后台任务");
    }
  }
  const summaryText = summaryParts.join(" · ");
  const workbenchActionLabel = visible
    ? input.isButlerConversation && pendingCount > 0
      ? "查看收件箱"
      : "全部任务"
    : "";

  return {
    visible,
    isButlerConversation: input.isButlerConversation,
    agentIconSrc: agentAvatarSrc(BUTLER_ICON_KEY),
    pendingCount,
    unreadCount,
    runningDispatchCount,
    summaryText,
    workbenchActionLabel,
    canOpenWorkbench: visible && input.hasHost && !butler.unsupported,
    linkedDispatches,
    proactiveByMessageId,
    hasProactiveFooters
  };
}
