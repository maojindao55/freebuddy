/**
 * Dedicated ButlerBuddy Workbench page controller (`pages/butler/butler`).
 *
 * Three segments:
 * 1. `inbox`: Proactive inbox items (approvals, completion reports, alerts) with read/approve/dismiss.
 * 2. `dispatches`: Background agent dispatches, cancel controls, and Worktree diff/apply/cleanup sheet.
 * 3. `memory`: Persistent memory CRUD + proactive reply & quiet-hours settings.
 */

import type { PageRuntime } from "../../platform/pageRuntime";
import type { RemoteButlerMemoryCategory, RemoteButlerProactiveReplyMode } from "../../protocol/remote.generated";
import type { AdminConnection } from "../../services/adminConnection";
import {
  buildButlerWorkbenchView,
  type ButlerInboxFilter,
  type ButlerMemoryCategoryFilter,
  type ButlerWorkbenchTab,
  type ButlerWorkbenchView
} from "../../services/butlerView";
import { buildConnectionBanner, chatRoute, type ConnectionBanner } from "../../services/pageViews";
import { subscribeConnectionStatus, subscribeRunSummaries } from "../../services/pageSubscriptions";
import { isAgentIconKey } from "../../utils/agentAvatar";

export interface ButlerMemoryDraft {
  readonly open: boolean;
  readonly editingId: string;
  readonly category: RemoteButlerMemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly pinned: boolean;
  readonly enabled: boolean;
  readonly error: string;
  readonly saving: boolean;
}

export const EMPTY_MEMORY_DRAFT: ButlerMemoryDraft = {
  open: false,
  editingId: "",
  category: "preference",
  title: "",
  content: "",
  pinned: false,
  enabled: true,
  error: "",
  saving: false
};

export interface ButlerPageData extends ButlerWorkbenchView {
  readonly banner: ConnectionBanner;
  readonly memoryDraft: ButlerMemoryDraft;
}

export interface ButlerControllerOptions {
  readonly connection: AdminConnection;
  readonly runtime: PageRuntime;
  readonly initialTab?: ButlerWorkbenchTab | null;
  readonly initialDispatchId?: string | null;
  readonly setData: (data: ButlerPageData) => void;
  readonly nowMs?: () => number;
}

export interface ButlerController {
  start(): void;
  stop(): void;
  render(): void;
  refresh(): Promise<void>;
  reconnect(): void;
  selectTab(tab: unknown): void;
  setInboxFilter(filter: unknown): void;
  setMemoryCategory(category: unknown): void;
  openSession(): Promise<void>;
  openConversation(conversationId: unknown): void;
  markAllRead(): Promise<void>;
  approveInbox(id: unknown): Promise<void>;
  dismissInbox(id: unknown): Promise<void>;
  markInboxRead(id: unknown): Promise<void>;
  cancelDispatch(dispatchId: unknown): Promise<void>;
  openWorktreeInspector(dispatchId: unknown): Promise<void>;
  closeWorktreeInspector(): void;
  reloadWorktreeInspector(): Promise<void>;
  applyWorktree(dispatchId: unknown): Promise<void>;
  cleanupWorktree(dispatchId: unknown): Promise<void>;
  openNewMemory(): void;
  openEditMemory(id: unknown): void;
  closeMemoryEditor(): void;
  setMemoryDraftCategory(category: unknown): void;
  setMemoryDraftTitle(value: unknown): void;
  setMemoryDraftContent(value: unknown): void;
  toggleMemoryDraftPinned(): void;
  toggleMemoryDraftEnabled(): void;
  saveMemory(): Promise<void>;
  toggleMemoryPinned(id: unknown): Promise<void>;
  toggleMemoryEnabled(id: unknown): Promise<void>;
  deleteMemory(id: unknown): Promise<void>;
  selectRuntime(index: unknown): Promise<void>;
  setProactiveReplyMode(mode: unknown): Promise<void>;
  setQuietHoursEnabled(enabled: unknown): Promise<void>;
  setQuietHoursStart(hhmm: unknown): Promise<void>;
  setQuietHoursEnd(hhmm: unknown): Promise<void>;
  onAgentAvatarError(iconKey: unknown): void;
}

const VALID_CATEGORIES = new Set<RemoteButlerMemoryCategory>(["preference", "project", "workflow", "fact"]);
const VALID_REPLY_MODES = new Set<RemoteButlerProactiveReplyMode>(["all", "attention_only", "off"]);

export function createButlerController(options: ButlerControllerOptions): ButlerController {
  const { connection, runtime } = options;
  const butler = connection.butler;
  const nowMs = options.nowMs ?? Date.now;

  let activeTab: ButlerWorkbenchTab =
    options.initialTab ??
    (options.initialDispatchId
      ? "dispatches"
      : butler.getState().inboxSummary.pendingCount > 0
        ? "inbox"
        : "chats");
  let inboxFilter: ButlerInboxFilter = "all";
  let memoryCategory: ButlerMemoryCategoryFilter = "all";
  let activeWorktreeDispatchId: string | null = options.initialDispatchId ?? null;
  let inspectorOpen = Boolean(options.initialDispatchId);
  let pendingInitialDispatchId = options.initialDispatchId ?? null;
  let memoryDraft: ButlerMemoryDraft = EMPTY_MEMORY_DRAFT;
  let started = false;
  let lastStatus = connection.stores.connection.getState().status;
  let hostEpochId = connection.getHostId();
  const failedAgentIcons = new Set<string>();

  let unsubscribeButler: (() => void) | null = null;
  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeHost: (() => void) | null = null;
  let unsubscribeConversations: (() => void) | null = null;
  let unsubscribeRuns: (() => void) | null = null;
  let unsubscribeMessages: (() => void) | null = null;

  function build(): ButlerPageData {
    const hostId = connection.getHostId();
    if (hostEpochId !== hostId) {
      hostEpochId = hostId;
      inspectorOpen = false;
      activeWorktreeDispatchId = null;
      memoryDraft = EMPTY_MEMORY_DRAFT;
      failedAgentIcons.clear();
    }
    const connState = connection.stores.connection.getState();
    const view = buildButlerWorkbenchView(butler.getState(), {
      hasHost: hostId !== null,
      isOnline: connState.status === "online",
      canWrite: connection.canWrite(),
      tab: activeTab,
      inboxFilter,
      memoryCategory,
      activeWorktreeDispatchId,
      inspectorOpen,
      conversations: connection.stores.conversations.getState(),
      runs: connection.stores.runs.getState(),
      messages: connection.stores.messages.getState(),
      failedAgentIcons,
      nowMs: nowMs()
    });
    return {
      ...view,
      banner: buildConnectionBanner(connState),
      memoryDraft
    };
  }

  function render(): void {
    if (!started) return;
    options.setData(build());
  }

  function handleConnectionChange(): void {
    const status = connection.stores.connection.getState().status;
    const prev = lastStatus;
    lastStatus = status;
    if (status === "online" && prev !== "online") {
      void Promise.all([
        butler.refreshOverview({ force: true }),
        connection.state.loadConversations(true)
      ]).then(() => {
        if (started && inspectorOpen && activeWorktreeDispatchId) {
          void butler.inspectWorktree(activeWorktreeDispatchId, { force: true });
        }
      });
    }
    render();
  }

  async function refreshInternal(force = false): Promise<void> {
    await Promise.all([
      butler.refreshOverview({ force }),
      connection.state.loadConversations(force)
    ]);
    if (started && inspectorOpen && activeWorktreeDispatchId) {
      await butler.inspectWorktree(activeWorktreeDispatchId, { force });
    }
    if (started && pendingInitialDispatchId) {
      const target = pendingInitialDispatchId;
      pendingInitialDispatchId = null;
      activeWorktreeDispatchId = target;
      inspectorOpen = true;
      render();
      await butler.inspectWorktree(target, { force: true });
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      lastStatus = connection.stores.connection.getState().status;
      unsubscribeButler = butler.subscribe(render);
      unsubscribeConnection = subscribeConnectionStatus(connection.stores.connection, handleConnectionChange);
      unsubscribeHost = connection.stores.host.subscribe(render);
      unsubscribeConversations = connection.stores.conversations.subscribe(render);
      unsubscribeRuns = subscribeRunSummaries(connection.stores.runs, render);
      unsubscribeMessages = connection.stores.messages.subscribe(render);
      render();
      if (connection.stores.connection.getState().status === "online") {
        void refreshInternal(false);
      }
    },

    stop() {
      started = false;
      unsubscribeButler?.();
      unsubscribeButler = null;
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeHost?.();
      unsubscribeHost = null;
      unsubscribeConversations?.();
      unsubscribeConversations = null;
      unsubscribeRuns?.();
      unsubscribeRuns = null;
      unsubscribeMessages?.();
      unsubscribeMessages = null;
    },

    render,

    async refresh() {
      if (!started) return;
      await refreshInternal(true);
      runtime.stopPullDownRefresh();
    },

    reconnect() {
      connection.connect("管家页重连");
    },

    selectTab(tab) {
      if (tab !== "chats" && tab !== "inbox" && tab !== "dispatches" && tab !== "memory") return;
      if (activeTab === tab) return;
      activeTab = tab;
      render();
    },

    setInboxFilter(filter) {
      if (filter !== "pending" && filter !== "all") return;
      if (inboxFilter === filter) return;
      inboxFilter = filter;
      render();
    },

    setMemoryCategory(category) {
      if (category !== "all" && !VALID_CATEGORIES.has(category as RemoteButlerMemoryCategory)) return;
      if (memoryCategory === category) return;
      memoryCategory = category as ButlerMemoryCategoryFilter;
      render();
    },

    async openSession() {
      if (!started || !connection.canWrite()) return;
      const view = build();
      if (!view.canNewChat || view.runtimePicker.saving) return;
      const outcome = await butler.ensureSession({ createNew: true });
      if (!started) return;
      if (!outcome.ok) {
        runtime.showToast({ title: outcome.message, icon: "none" });
        return;
      }
      void connection.state.loadConversations(true);
      connection.markConversationRead(outcome.conversationId);
      runtime.navigateTo(chatRoute(outcome.conversationId));
    },

    openConversation(conversationId) {
      if (!started || typeof conversationId !== "string" || conversationId.length === 0 || conversationId.length > 128) {
        return;
      }
      connection.markConversationRead(conversationId);
      runtime.navigateTo(chatRoute(conversationId));
    },

    async markAllRead() {
      if (!started || !build().canMarkAllRead) return;
      const outcome = await butler.resolveInbox({ action: "mark_all_read" });
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async approveInbox(id) {
      if (!started || typeof id !== "string") return;
      const item = build().inboxItems.find((entry) => entry.id === id);
      if (!item || !item.canApprove) return;
      const outcome = await butler.resolveInbox({
        id: item.id,
        action: "approve",
        executeAction: true
      });
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async dismissInbox(id) {
      if (!started || typeof id !== "string") return;
      const item = build().inboxItems.find((entry) => entry.id === id);
      if (!item || !item.canDismiss) return;
      const outcome = await butler.resolveInbox({
        id: item.id,
        action: "dismiss"
      });
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async markInboxRead(id) {
      if (!started || typeof id !== "string") return;
      const item = build().inboxItems.find((entry) => entry.id === id);
      if (!item || !item.canMarkRead) return;
      const outcome = await butler.resolveInbox({
        id: item.id,
        action: "mark_read"
      });
      if (!started) return;
      if (!outcome.ok) {
        runtime.showToast({ title: outcome.message, icon: "none" });
      }
    },

    async cancelDispatch(dispatchId) {
      if (!started || typeof dispatchId !== "string") return;
      const target = build().dispatches.find((item) => item.dispatchId === dispatchId);
      if (!target || !target.canCancel) return;
      const confirmed = await runtime.showConfirm({
        title: "取消后台任务",
        content: `确认停止「${target.title}」的继续运行？`,
        confirmText: "停止任务"
      });
      if (!confirmed || !started) return;
      const outcome = await butler.cancelDispatch(dispatchId);
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async openWorktreeInspector(dispatchId) {
      if (!started || typeof dispatchId !== "string" || dispatchId.length === 0) return;
      activeWorktreeDispatchId = dispatchId;
      inspectorOpen = true;
      render();
      await butler.inspectWorktree(dispatchId, { force: true });
    },

    closeWorktreeInspector() {
      if (!inspectorOpen) return;
      inspectorOpen = false;
      render();
    },

    async reloadWorktreeInspector() {
      if (!started || !activeWorktreeDispatchId) return;
      await butler.inspectWorktree(activeWorktreeDispatchId, { force: true });
    },

    async applyWorktree(dispatchId) {
      if (!started || typeof dispatchId !== "string" || dispatchId.length === 0) return;
      const state = butler.getState();
      const detail = state.worktreeDetails[dispatchId];
      const task = state.dispatches.find((item) => item.dispatchId === dispatchId);
      const confirmContent = detail && !detail.mainRepoClean
        ? `注意：主工作区当前有未提交改动。仍确认将「${task?.title ?? dispatchId}」的隔离改动合入主工作区并清理临时分支吗？`
        : `确认将「${task?.title ?? dispatchId}」的 Worktree 改动应用到主工作区并清理临时工作区？`;
      const confirmed = await runtime.showConfirm({
        title: "应用 Worktree 改动",
        content: confirmContent,
        confirmText: "确认应用"
      });
      if (!confirmed || !started) return;
      const outcome = await butler.applyWorktree(dispatchId, true);
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
      if (outcome.ok && inspectorOpen && activeWorktreeDispatchId === dispatchId) {
        inspectorOpen = false;
        render();
      }
    },

    async cleanupWorktree(dispatchId) {
      if (!started || typeof dispatchId !== "string" || dispatchId.length === 0) return;
      const confirmed = await runtime.showConfirm({
        title: "清理隔离 Worktree",
        content: "清理后临时工作目录与隔离分支将被移除，未合并的改动不会写入主仓库。是否确认清理？",
        confirmText: "确认清理"
      });
      if (!confirmed || !started) return;
      const outcome = await butler.cleanupWorktree(dispatchId);
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
      if (outcome.ok && inspectorOpen && activeWorktreeDispatchId === dispatchId) {
        inspectorOpen = false;
        render();
      }
    },

    openNewMemory() {
      if (!started || !build().canWrite) return;
      memoryDraft = {
        ...EMPTY_MEMORY_DRAFT,
        open: true,
        category: memoryCategory === "all" ? "preference" : memoryCategory
      };
      render();
    },

    openEditMemory(id) {
      if (!started || !build().canWrite || typeof id !== "string") return;
      const target = butler.getState().memories.find((item) => item.id === id);
      if (!target) return;
      memoryDraft = {
        open: true,
        editingId: target.id,
        category: target.category,
        title: target.title,
        content: target.content,
        pinned: target.pinned,
        enabled: target.enabled,
        error: "",
        saving: false
      };
      render();
    },

    closeMemoryEditor() {
      if (!memoryDraft.open || memoryDraft.saving) return;
      memoryDraft = EMPTY_MEMORY_DRAFT;
      render();
    },

    setMemoryDraftCategory(category) {
      if (!memoryDraft.open || !VALID_CATEGORIES.has(category as RemoteButlerMemoryCategory)) return;
      memoryDraft = { ...memoryDraft, category: category as RemoteButlerMemoryCategory, error: "" };
      render();
    },

    setMemoryDraftTitle(value) {
      if (!memoryDraft.open) return;
      memoryDraft = { ...memoryDraft, title: typeof value === "string" ? value : "", error: "" };
      render();
    },

    setMemoryDraftContent(value) {
      if (!memoryDraft.open) return;
      memoryDraft = { ...memoryDraft, content: typeof value === "string" ? value : "", error: "" };
      render();
    },

    toggleMemoryDraftPinned() {
      if (!memoryDraft.open) return;
      memoryDraft = { ...memoryDraft, pinned: !memoryDraft.pinned };
      render();
    },

    toggleMemoryDraftEnabled() {
      if (!memoryDraft.open) return;
      memoryDraft = { ...memoryDraft, enabled: !memoryDraft.enabled };
      render();
    },

    async saveMemory() {
      if (!started || !memoryDraft.open || memoryDraft.saving) return;
      const title = memoryDraft.title.trim();
      const content = memoryDraft.content.trim();
      if (!title || !content) {
        memoryDraft = { ...memoryDraft, error: "标题和记忆内容不能为空" };
        render();
        return;
      }
      memoryDraft = { ...memoryDraft, saving: true, error: "" };
      render();
      const outcome = await butler.upsertMemory({
        ...(memoryDraft.editingId ? { id: memoryDraft.editingId } : {}),
        category: memoryDraft.category,
        title,
        content,
        pinned: memoryDraft.pinned,
        enabled: memoryDraft.enabled
      });
      if (!started) return;
      if (!outcome.ok) {
        memoryDraft = { ...memoryDraft, saving: false, error: outcome.message };
        render();
        return;
      }
      memoryDraft = EMPTY_MEMORY_DRAFT;
      render();
      runtime.showToast({ title: outcome.message, icon: "success" });
    },

    async toggleMemoryPinned(id) {
      if (!started || !build().canWrite || typeof id !== "string") return;
      const target = butler.getState().memories.find((item) => item.id === id);
      if (!target) return;
      const outcome = await butler.upsertMemory({
        id: target.id,
        category: target.category,
        title: target.title,
        content: target.content,
        pinned: !target.pinned,
        enabled: target.enabled
      });
      if (!started) return;
      if (!outcome.ok) {
        runtime.showToast({ title: outcome.message, icon: "none" });
      }
    },

    async toggleMemoryEnabled(id) {
      if (!started || !build().canWrite || typeof id !== "string") return;
      const target = butler.getState().memories.find((item) => item.id === id);
      if (!target) return;
      const outcome = await butler.upsertMemory({
        id: target.id,
        category: target.category,
        title: target.title,
        content: target.content,
        pinned: target.pinned,
        enabled: !target.enabled
      });
      if (!started) return;
      if (!outcome.ok) {
        runtime.showToast({ title: outcome.message, icon: "none" });
      }
    },

    async deleteMemory(id) {
      if (!started || !build().canWrite || typeof id !== "string") return;
      const target = butler.getState().memories.find((item) => item.id === id);
      if (!target) return;
      const confirmed = await runtime.showConfirm({
        title: "删除管家记忆",
        content: `确认永久删除记忆「${target.title}」？`,
        confirmText: "删除"
      });
      if (!confirmed || !started) return;
      const outcome = await butler.deleteMemory(id);
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async selectRuntime(value) {
      if (!started || !build().runtimePicker.canEdit) return;
      const index = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
      if (typeof index !== "number" || !Number.isInteger(index)) return;
      const { hostId, runtime: current } = butler.getState();
      const target = current?.options[index];
      if (!hostId || hostId !== connection.getHostId() || !target || target.key === current?.key) return;
      const outcome = await butler.setSettings({ runtimeKey: target.key });
      if (!started || connection.getHostId() !== hostId) return;
      runtime.showToast({
        title: outcome.ok ? "管家 Agent 已切换" : outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async setProactiveReplyMode(mode) {
      if (!started || !build().settings.canEdit || !VALID_REPLY_MODES.has(mode as RemoteButlerProactiveReplyMode)) {
        return;
      }
      const outcome = await butler.setSettings({ replyMode: mode as RemoteButlerProactiveReplyMode });
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async setQuietHoursEnabled(enabled) {
      if (!started || !build().settings.canEdit || typeof enabled !== "boolean") return;
      const outcome = await butler.setSettings({ quietHoursEnabled: enabled });
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async setQuietHoursStart(hhmm) {
      if (!started || !build().settings.canEdit || typeof hhmm !== "string") return;
      const outcome = await butler.setSettings({ quietHoursStart: hhmm });
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    async setQuietHoursEnd(hhmm) {
      if (!started || !build().settings.canEdit || typeof hhmm !== "string") return;
      const outcome = await butler.setSettings({ quietHoursEnd: hhmm });
      if (!started) return;
      runtime.showToast({
        title: outcome.message,
        icon: outcome.ok ? "success" : "none"
      });
    },

    onAgentAvatarError(iconKey) {
      if (isAgentIconKey(iconKey) && !failedAgentIcons.has(iconKey)) {
        failedAgentIcons.add(iconKey);
        render();
      }
    }
  };
}
