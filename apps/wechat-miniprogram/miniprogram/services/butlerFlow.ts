/**
 * App-owned ButlerBuddy state, offline cache, live update, and write-action flow.
 *
 * Design mirrors `services/briefFlow.ts`:
 * - Host-scoped isolation: switching computers drops in-flight replies and hydrates that host's
 *   cached Butler overview (inbox, dispatches, memories, proactive settings);
 * - Graceful version gate: an older desktop build returning `method_not_allowed` flips
 *   `unsupported = true` and automatically rechecks if `hostStore` reports a newer `appVersion`;
 * - Real-time sync: consumes `butler.updated` events immediately for inbox badge updates and
 *   coalesces a background overview refresh when online;
 * - Safe write locks: per-target action state prevents duplicate submissions and keeps unknown
 *   transport outcomes explicit until confirmed by a fresh read.
 */

import type {
  RemoteButlerDispatchedTask,
  RemoteButlerInboxItem,
  RemoteButlerInboxResolveAction,
  RemoteButlerInboxSummary,
  RemoteButlerMemoryCategory,
  RemoteButlerMemoryItem,
  RemoteButlerOverview,
  RemoteButlerProactiveSettings,
  RemoteButlerRuntime,
  RemoteButlerUpdatedEvent,
  RemoteButlerWorktreeInspectResult,
  RemoteId,
  RemoteMethodParamsMap,
  RemoteTimestamp
} from "../protocol/remote.generated";
import { createStore } from "../stores/createStore";
import {
  pickButlerDispatchedTask,
  pickButlerInboxItem,
  pickButlerInboxSummary,
  pickButlerMemoryItem,
  pickButlerProactiveSettings,
  pickButlerRuntime
} from "../stores/entityFields";
import type { HostStore } from "../stores/hostStore";
import { createDefaultScheduler, type Scheduler } from "../utils/scheduler";
import type { ReadRpcApi } from "./readRpc";
import type { StorageSyncApi } from "./resumeCursorStorage";
import type { WriteActionReceipt, WriteRpcApi } from "./writeRpc";

export const BUTLER_CACHE_STORAGE_KEY = "freebuddy.remote.butlerCache.v1";
export const MAX_CACHED_BUTLER_HOSTS = 8;
export const MAX_CACHED_BUTLER_INBOX = 60;
export const MAX_CACHED_BUTLER_DISPATCHES = 50;
export const MAX_CACHED_BUTLER_MEMORIES = 80;

const DEFAULT_OVERVIEW_REUSE_MS = 15_000;
const EMPTY_INBOX_SUMMARY: RemoteButlerInboxSummary = {
  pendingCount: 0,
  unreadCount: 0
};
const DEFAULT_PROACTIVE_SETTINGS: RemoteButlerProactiveSettings = {
  replyMode: "all",
  quietHoursEnabled: false,
  quietHoursStart: "23:00",
  quietHoursEnd: "08:00"
};

export interface HostButlerCacheRecord {
  readonly runtime?: RemoteButlerRuntime;
  readonly cachedAtMs: number;
  readonly available: boolean;
  readonly defaultConversationId?: RemoteId;
  readonly agentId: RemoteId;
  readonly agentName: string;
  readonly inboxSummary: RemoteButlerInboxSummary;
  readonly inboxItems: readonly RemoteButlerInboxItem[];
  readonly dispatches: readonly RemoteButlerDispatchedTask[];
  readonly memories: readonly RemoteButlerMemoryItem[];
  readonly proactiveSettings: RemoteButlerProactiveSettings;
  readonly updatedAt: RemoteTimestamp;
}

export interface ButlerCacheStorage {
  readHost(hostId: RemoteId): HostButlerCacheRecord | null;
  writeHost(hostId: RemoteId, record: HostButlerCacheRecord): void;
  clearHost(hostId: RemoteId): void;
  clearAll(): void;
}

export interface ButlerActionState {
  readonly key: string;
  readonly phase: "in_flight" | "unknown" | "error";
  readonly action: string;
  readonly message: string;
  readonly receipt?: WriteActionReceipt;
}

export interface ButlerState {
  readonly runtime?: RemoteButlerRuntime;
  readonly hostId: RemoteId | null;
  readonly available: boolean;
  readonly agentId: RemoteId;
  readonly agentName: string;
  readonly defaultConversationId: RemoteId | null;
  readonly inboxSummary: RemoteButlerInboxSummary;
  readonly inboxItems: readonly RemoteButlerInboxItem[];
  readonly dispatches: readonly RemoteButlerDispatchedTask[];
  readonly memories: readonly RemoteButlerMemoryItem[];
  readonly proactiveSettings: RemoteButlerProactiveSettings;
  readonly worktreeDetails: Readonly<Record<RemoteId, RemoteButlerWorktreeInspectResult>>;
  readonly loadingWorktreeId: RemoteId | null;
  readonly worktreeError: { readonly dispatchId: RemoteId; readonly message: string } | null;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly unsupported: boolean;
  readonly error: string | null;
  readonly updatedAt: RemoteTimestamp | null;
  readonly cachedAtMs: number | null;
  readonly actions: Readonly<Record<string, ButlerActionState>>;
}

export type ButlerEnsureSessionOutcome =
  | { readonly ok: true; readonly conversationId: RemoteId; readonly title: string; readonly created: boolean; readonly agentId: RemoteId }
  | { readonly ok: false; readonly message: string };

export interface ButlerResolveInboxOutcome {
  readonly ok: boolean;
  readonly message: string;
  readonly targetConversationId?: RemoteId;
  readonly executed?: boolean;
}

export interface ButlerDispatchCancelOutcome {
  readonly ok: boolean;
  readonly message: string;
}

export interface ButlerWorktreeActionOutcome {
  readonly ok: boolean;
  readonly message: string;
  readonly appliedFiles?: readonly string[];
}

export interface ButlerMemorySaveOutcome {
  readonly ok: boolean;
  readonly item?: RemoteButlerMemoryItem;
  readonly message: string;
}

export interface ButlerSettingsOutcome {
  readonly ok: boolean;
  readonly settings?: RemoteButlerProactiveSettings;
  readonly message: string;
}

export interface ButlerFlow {
  getState(): ButlerState;
  subscribe(listener: () => void): () => void;
  refreshOverview(options?: { readonly force?: boolean }): Promise<void>;
  refreshInbox(params?: RemoteMethodParamsMap["butler.inbox.list"]): Promise<void>;
  refreshDispatches(params?: RemoteMethodParamsMap["butler.dispatch.list"]): Promise<void>;
  inspectWorktree(dispatchId: RemoteId, options?: { readonly force?: boolean }): Promise<RemoteButlerWorktreeInspectResult | null>;
  refreshMemories(params?: RemoteMethodParamsMap["butler.memory.list"]): Promise<void>;
  ensureSession(options?: { readonly botId?: RemoteId; readonly createNew?: boolean }): Promise<ButlerEnsureSessionOutcome>;
  resolveInbox(request: {
    readonly id?: RemoteId;
    readonly action: RemoteButlerInboxResolveAction;
    readonly executeAction?: boolean;
    readonly note?: string;
  }): Promise<ButlerResolveInboxOutcome>;
  cancelDispatch(dispatchId: RemoteId): Promise<ButlerDispatchCancelOutcome>;
  applyWorktree(dispatchId: RemoteId, cleanup?: boolean): Promise<ButlerWorktreeActionOutcome>;
  cleanupWorktree(dispatchId: RemoteId): Promise<ButlerWorktreeActionOutcome>;
  upsertMemory(request: {
    readonly id?: RemoteId;
    readonly category?: RemoteButlerMemoryCategory;
    readonly title: string;
    readonly content: string;
    readonly pinned?: boolean;
    readonly enabled?: boolean;
  }): Promise<ButlerMemorySaveOutcome>;
  deleteMemory(id: RemoteId): Promise<{ readonly ok: boolean; readonly message: string }>;
  setSettings(request: RemoteMethodParamsMap["butler.settings.set"]): Promise<ButlerSettingsOutcome>;
  onButlerUpdated(event: RemoteButlerUpdatedEvent): void;
  onHostChanged(hostId: RemoteId | null): void;
  clearHostCache(hostId: RemoteId): void;
  clearAll(): void;
  reset(): void;
  dispose(): void;
}

export interface ButlerFlowOptions {
  readonly reads: Pick<
    ReadRpcApi,
    "getButlerOverview" | "listButlerInbox" | "listButlerDispatches" | "inspectButlerWorktree" | "listButlerMemories"
  >;
  readonly writes: Pick<
    WriteRpcApi,
    | "ensureButlerSession"
    | "resolveButlerInbox"
    | "cancelButlerDispatch"
    | "applyButlerWorktree"
    | "cleanupButlerWorktree"
    | "upsertButlerMemory"
    | "deleteButlerMemory"
    | "setButlerSettings"
  >;
  readonly getHostId: () => RemoteId | null;
  readonly hostStore?: Pick<HostStore, "getState" | "subscribe">;
  readonly isOnline: () => boolean;
  readonly scheduler?: Scheduler;
  readonly nowMs?: () => number;
  readonly overviewReuseMs?: number;
  readonly cache?: ButlerCacheStorage;
}

const EMPTY_STATE: ButlerState = {
  hostId: null,
  available: false,
  agentId: "cli-butlerbuddy",
  agentName: "ButlerBuddy",
  defaultConversationId: null,
  inboxSummary: EMPTY_INBOX_SUMMARY,
  inboxItems: [],
  dispatches: [],
  memories: [],
  proactiveSettings: DEFAULT_PROACTIVE_SETTINGS,
  worktreeDetails: {},
  loadingWorktreeId: null,
  worktreeError: null,
  loading: false,
  refreshing: false,
  unsupported: false,
  error: null,
  updatedAt: null,
  cachedAtMs: null,
  actions: {}
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortMemories(items: readonly RemoteButlerMemoryItem[]): RemoteButlerMemoryItem[] {
  return [...items]
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, MAX_CACHED_BUTLER_MEMORIES);
}

function summarizeInbox(items: readonly RemoteButlerInboxItem[], fallback: RemoteButlerInboxSummary): RemoteButlerInboxSummary {
  if (items.length === 0) return fallback;
  let pendingCount = 0;
  let unreadCount = 0;
  let latestPendingTitle: string | undefined;
  for (const item of items) {
    if (item.status === "pending") {
      pendingCount += 1;
      if (!latestPendingTitle) latestPendingTitle = item.title;
    }
    if (!item.readAt) unreadCount += 1;
  }
  return {
    pendingCount,
    unreadCount,
    ...(latestPendingTitle ? { latestPendingTitle } : {})
  };
}

function sanitizeHostCacheRecord(raw: unknown): HostButlerCacheRecord | null {
  if (!isRecord(raw)) return null;
  const cachedAtMs =
    typeof raw.cachedAtMs === "number" && Number.isFinite(raw.cachedAtMs) && raw.cachedAtMs >= 0
      ? raw.cachedAtMs
      : 0;
  const available = raw.available === true;
  const defaultConversationId =
    typeof raw.defaultConversationId === "string" && raw.defaultConversationId.length > 0 && raw.defaultConversationId.length <= 128
      ? raw.defaultConversationId
      : undefined;
  const agentId =
    typeof raw.agentId === "string" && raw.agentId.length > 0 && raw.agentId.length <= 128
      ? raw.agentId
      : "cli-butlerbuddy";
  const agentName =
    typeof raw.agentName === "string" && raw.agentName.trim().length > 0
      ? Array.from(raw.agentName.trim()).slice(0, 60).join("")
      : "ButlerBuddy";
  const inboxSummary = pickButlerInboxSummary(raw.inboxSummary) ?? EMPTY_INBOX_SUMMARY;
  const inboxItems = (Array.isArray(raw.inboxItems) ? raw.inboxItems : [])
    .slice(0, MAX_CACHED_BUTLER_INBOX)
    .flatMap((entry) => pickButlerInboxItem(entry) ?? []);
  const dispatches = (Array.isArray(raw.dispatches) ? raw.dispatches : [])
    .slice(0, MAX_CACHED_BUTLER_DISPATCHES)
    .flatMap((entry) => pickButlerDispatchedTask(entry) ?? []);
  const memories = sortMemories(
    (Array.isArray(raw.memories) ? raw.memories : [])
      .slice(0, MAX_CACHED_BUTLER_MEMORIES)
      .flatMap((entry) => pickButlerMemoryItem(entry) ?? [])
  );
  const proactiveSettings = pickButlerProactiveSettings(raw.proactiveSettings) ?? DEFAULT_PROACTIVE_SETTINGS;
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.length > 0 && raw.updatedAt.length <= 40
      ? raw.updatedAt
      : new Date(cachedAtMs || 0).toISOString();

  return {
    cachedAtMs,
    runtime: pickButlerRuntime(raw.runtime),
    available,
    ...(defaultConversationId ? { defaultConversationId } : {}),
    agentId,
    agentName,
    inboxSummary,
    inboxItems,
    dispatches,
    memories,
    proactiveSettings,
    updatedAt
  };
}

function sanitizeCacheMap(raw: unknown): Record<string, HostButlerCacheRecord> {
  if (!isRecord(raw)) return {};
  const entries: Array<readonly [string, HostButlerCacheRecord]> = [];
  for (const [hostId, record] of Object.entries(raw)) {
    if (typeof hostId !== "string" || hostId.length === 0 || hostId.length > 128) continue;
    const sanitized = sanitizeHostCacheRecord(record);
    if (sanitized) entries.push([hostId, sanitized]);
  }
  entries.sort((a, b) => b[1].cachedAtMs - a[1].cachedAtMs);
  const result: Record<string, HostButlerCacheRecord> = {};
  for (const [hostId, record] of entries.slice(0, MAX_CACHED_BUTLER_HOSTS)) {
    result[hostId] = record;
  }
  return result;
}

/**
 * WeChat-backed per-host Butler cache. Returns `null` when persistence is disallowed (e.g.
 * Demo Sandbox / DEV modes) so host state never leaks into `wx` storage outside normal WeChat auth.
 */
export function createWechatButlerCacheStorage(
  api: StorageSyncApi,
  shouldPersist: () => boolean,
  key = BUTLER_CACHE_STORAGE_KEY
): ButlerCacheStorage {
  function readAll(): Record<string, HostButlerCacheRecord> {
    if (!shouldPersist()) return {};
    try {
      const raw = api.getStorageSync(key);
      if (typeof raw !== "string" || raw.length === 0) return {};
      return sanitizeCacheMap(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  function writeAll(map: Record<string, HostButlerCacheRecord>): void {
    if (!shouldPersist()) return;
    try {
      const trimmed = sanitizeCacheMap(map);
      if (Object.keys(trimmed).length === 0) {
        api.removeStorageSync(key);
      } else {
        api.setStorageSync(key, JSON.stringify(trimmed));
      }
    } catch {
      // Cache persistence is best-effort.
    }
  }

  return {
    readHost(hostId) {
      return readAll()[hostId] ?? null;
    },
    writeHost(hostId, record) {
      if (!shouldPersist()) return;
      const map = readAll();
      map[hostId] = record;
      writeAll(map);
    },
    clearHost(hostId) {
      const map = readAll();
      if (!(hostId in map)) return;
      delete map[hostId];
      writeAll(map);
    },
    clearAll() {
      try {
        api.removeStorageSync(key);
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}

export function createButlerFlow(options: ButlerFlowOptions): ButlerFlow {
  const nowMs = options.nowMs ?? Date.now;
  const overviewReuseMs = options.overviewReuseMs ?? DEFAULT_OVERVIEW_REUSE_MS;
  const scheduler = options.scheduler ?? createDefaultScheduler();

  function hydrateHost(hostId: RemoteId): ButlerState {
    const cached = options.cache?.readHost(hostId) ?? null;
    return {
      ...EMPTY_STATE,
      hostId,
      ...(cached
        ? {
            available: cached.available,
            agentId: cached.agentId,
            agentName: cached.agentName,
            runtime: cached.runtime,
            defaultConversationId: cached.defaultConversationId ?? null,
            inboxSummary: cached.inboxSummary,
            inboxItems: cached.inboxItems,
            dispatches: cached.dispatches,
            memories: cached.memories,
            proactiveSettings: cached.proactiveSettings,
            updatedAt: cached.updatedAt,
            cachedAtMs: cached.cachedAtMs
          }
        : {})
    };
  }

  const initialHostId = options.getHostId();
  const store = createStore<ButlerState>(initialHostId ? hydrateHost(initialHostId) : EMPTY_STATE);

  let epoch = 0;
  let disposed = false;
  let overviewReceivedAtMs = 0;
  let unsupportedVersion: string | undefined;
  let inFlightOverview: { hostId: RemoteId; promise: Promise<void> } | null = null;
  let inFlightInbox: { hostId: RemoteId; promise: Promise<void> } | null = null;
  let inFlightDispatches: { hostId: RemoteId; promise: Promise<void> } | null = null;
  let inFlightMemories: { hostId: RemoteId; promise: Promise<void> } | null = null;
  const inFlightWorktree = new Map<RemoteId, { hostId: RemoteId; promise: Promise<RemoteButlerWorktreeInspectResult | null> }>();
  let pendingUpdateRefreshTimer: unknown = null;

  function clearPendingRefreshTimer(): void {
    if (pendingUpdateRefreshTimer !== null) {
      scheduler.clearTimeout(pendingUpdateRefreshTimer);
      pendingUpdateRefreshTimer = null;
    }
  }

  function invalidateRequests(): void {
    epoch += 1;
    clearPendingRefreshTimer();
    overviewReceivedAtMs = 0;
    inFlightOverview = null;
    inFlightInbox = null;
    inFlightDispatches = null;
    inFlightMemories = null;
    inFlightWorktree.clear();
  }

  function hostVersion(hostId: RemoteId): string | undefined {
    const host = options.hostStore?.getState().host;
    return host?.hostId === hostId ? host.appVersion : undefined;
  }

  function persistState(hostId: RemoteId, state: ButlerState): void {
    if (!options.cache || state.unsupported || !state.updatedAt) return;
    options.cache.writeHost(hostId, {
      cachedAtMs: nowMs(),
      available: state.available,
      ...(state.defaultConversationId ? { defaultConversationId: state.defaultConversationId } : {}),
      agentId: state.agentId,
      agentName: state.agentName,
      runtime: state.runtime,
      inboxSummary: state.inboxSummary,
      inboxItems: state.inboxItems.slice(0, MAX_CACHED_BUTLER_INBOX),
      dispatches: state.dispatches.slice(0, MAX_CACHED_BUTLER_DISPATCHES),
      memories: state.memories.slice(0, MAX_CACHED_BUTLER_MEMORIES),
      proactiveSettings: state.proactiveSettings,
      updatedAt: state.updatedAt
    });
  }

  function scoped(hostId: RemoteId): ButlerState {
    const current = store.getState();
    return current.hostId === hostId ? current : hydrateHost(hostId);
  }

  function recheckSupport(hostId: RemoteId): void {
    const version = hostVersion(hostId);
    if (disposed || !version || version === unsupportedVersion) return;
    store.setState(() => ({ ...EMPTY_STATE, hostId, loading: options.isOnline() }));
    void refreshOverviewInternal({ force: true });
  }

  const unsubscribeHost = options.hostStore?.subscribe(({ host }) => {
    const current = store.getState();
    if (current.unsupported && host && host.hostId === current.hostId && host.hostId === options.getHostId()) {
      recheckSupport(host.hostId);
    }
  });

  function markUnsupported(hostId: RemoteId, requestVersion: string | undefined): void {
    invalidateRequests();
    unsupportedVersion = requestVersion ?? hostVersion(hostId);
    store.setState(() => ({ ...EMPTY_STATE, hostId, unsupported: true }));
    recheckSupport(hostId);
  }

  function applyOverview(hostId: RemoteId, overview: RemoteButlerOverview): void {
    let nextState: ButlerState | null = null;
    store.setState((prev) => {
      const base = prev.hostId === hostId ? prev : scoped(hostId);
      // Fresh authoritative overview clears stale unknown/in-flight client locks if not actively running.
      const nextActions: Record<string, ButlerActionState> = {};
      for (const [key, action] of Object.entries(base.actions)) {
        if (action.phase === "in_flight") {
          nextActions[key] = action;
        }
      }
      nextState = {
        ...base,
        hostId,
        available: overview.available,
        agentId: overview.agentId,
        agentName: overview.agentName,
        runtime: overview.runtime,
        defaultConversationId: overview.defaultConversationId ?? null,
        inboxSummary: overview.inboxSummary,
        inboxItems: overview.inboxItems,
        dispatches: overview.dispatches,
        memories: sortMemories(overview.memories),
        proactiveSettings: overview.proactiveSettings,
        loading: false,
        refreshing: false,
        unsupported: false,
        error: null,
        updatedAt: overview.updatedAt,
        cachedAtMs: nowMs(),
        actions: nextActions
      };
      return nextState;
    });
    if (nextState) persistState(hostId, nextState);
  }

  function setActionState(hostId: RemoteId, key: string, action: ButlerActionState | null): void {
    store.setState((prev) => {
      if (prev.hostId !== hostId) return prev;
      const nextActions = { ...prev.actions };
      if (action === null) {
        delete nextActions[key];
      } else {
        nextActions[key] = action;
      }
      return { ...prev, actions: nextActions };
    });
  }

  function actionLocked(hostId: RemoteId, key: string): boolean {
    const current = store.getState();
    if (current.hostId !== hostId) return false;
    const action = current.actions[key];
    return action?.phase === "in_flight" || action?.phase === "unknown";
  }

  async function refreshOverviewInternal(refreshOptions?: { readonly force?: boolean }): Promise<void> {
    const hostId = options.getHostId();
    if (disposed || hostId === null || !options.isOnline()) return;
    const base = scoped(hostId);
    if (base.unsupported) return;
    if (inFlightOverview?.hostId === hostId) {
      return inFlightOverview.promise;
    }
    if (
      refreshOptions?.force !== true &&
      overviewReceivedAtMs > 0 &&
      base.updatedAt !== null &&
      nowMs() - overviewReceivedAtMs < overviewReuseMs
    ) {
      return;
    }

    const startEpoch = epoch;
    const requestVersion = hostVersion(hostId);
    store.setState((prev) => {
      const current = prev.hostId === hostId ? prev : scoped(hostId);
      return {
        ...current,
        loading: current.updatedAt === null && current.cachedAtMs === null,
        refreshing: current.updatedAt !== null || current.cachedAtMs !== null,
        error: null
      };
    });

    const promise = (async () => {
      const result = await options.reads.getButlerOverview();
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
      if (!result.ok) {
        if (result.error.code === "method_not_allowed") {
          markUnsupported(hostId, requestVersion);
          return;
        }
        store.setState((prev) =>
          prev.hostId === hostId
            ? { ...prev, loading: false, refreshing: false, error: result.error.message }
            : prev
        );
        return;
      }
      overviewReceivedAtMs = nowMs();
      applyOverview(hostId, result.value);
    })().finally(() => {
      if (inFlightOverview?.promise === promise) {
        inFlightOverview = null;
      }
    });

    inFlightOverview = { hostId, promise };
    return promise;
  }

  async function refreshInboxInternal(params?: RemoteMethodParamsMap["butler.inbox.list"]): Promise<void> {
    const hostId = options.getHostId();
    if (disposed || hostId === null || !options.isOnline()) return;
    if (scoped(hostId).unsupported) return;
    if (inFlightInbox?.hostId === hostId) return inFlightInbox.promise;

    const startEpoch = epoch;
    const requestVersion = hostVersion(hostId);
    const promise = (async () => {
      const result = await options.reads.listButlerInbox(params);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
      if (!result.ok) {
        if (result.error.code === "method_not_allowed") markUnsupported(hostId, requestVersion);
        return;
      }
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        nextState = {
          ...prev,
          inboxItems: result.value.items,
          inboxSummary: result.value.summary,
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
    })().finally(() => {
      if (inFlightInbox?.promise === promise) inFlightInbox = null;
    });

    inFlightInbox = { hostId, promise };
    return promise;
  }

  async function refreshDispatchesInternal(params?: RemoteMethodParamsMap["butler.dispatch.list"]): Promise<void> {
    const hostId = options.getHostId();
    if (disposed || hostId === null || !options.isOnline()) return;
    if (scoped(hostId).unsupported) return;
    if (inFlightDispatches?.hostId === hostId) return inFlightDispatches.promise;

    const startEpoch = epoch;
    const requestVersion = hostVersion(hostId);
    const promise = (async () => {
      const result = await options.reads.listButlerDispatches(params);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
      if (!result.ok) {
        if (result.error.code === "method_not_allowed") markUnsupported(hostId, requestVersion);
        return;
      }
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        nextState = {
          ...prev,
          dispatches: result.value.items,
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
    })().finally(() => {
      if (inFlightDispatches?.promise === promise) inFlightDispatches = null;
    });

    inFlightDispatches = { hostId, promise };
    return promise;
  }

  async function refreshMemoriesInternal(params?: RemoteMethodParamsMap["butler.memory.list"]): Promise<void> {
    const hostId = options.getHostId();
    if (disposed || hostId === null || !options.isOnline()) return;
    if (scoped(hostId).unsupported) return;
    if (inFlightMemories?.hostId === hostId) return inFlightMemories.promise;

    const startEpoch = epoch;
    const requestVersion = hostVersion(hostId);
    const promise = (async () => {
      const result = await options.reads.listButlerMemories(params);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
      if (!result.ok) {
        if (result.error.code === "method_not_allowed") markUnsupported(hostId, requestVersion);
        return;
      }
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        nextState = {
          ...prev,
          memories: sortMemories(result.value.items),
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
    })().finally(() => {
      if (inFlightMemories?.promise === promise) inFlightMemories = null;
    });

    inFlightMemories = { hostId, promise };
    return promise;
  }

  return {
    getState: () => store.getState(),
    subscribe: (listener) => store.subscribe(listener),

    refreshOverview: refreshOverviewInternal,
    refreshInbox: refreshInboxInternal,
    refreshDispatches: refreshDispatchesInternal,
    refreshMemories: refreshMemoriesInternal,

    async inspectWorktree(dispatchId, inspectOptions) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) return null;
      const base = scoped(hostId);
      if (base.unsupported) return null;
      if (inspectOptions?.force !== true && base.worktreeDetails[dispatchId]) {
        return base.worktreeDetails[dispatchId];
      }
      if (!options.isOnline()) return null;

      const existing = inFlightWorktree.get(dispatchId);
      if (existing?.hostId === hostId) return existing.promise;

      const startEpoch = epoch;
      const requestVersion = hostVersion(hostId);
      store.setState((prev) =>
        prev.hostId === hostId
          ? {
              ...prev,
              loadingWorktreeId: dispatchId,
              worktreeError: prev.worktreeError?.dispatchId === dispatchId ? null : prev.worktreeError
            }
          : prev
      );

      const promise = (async (): Promise<RemoteButlerWorktreeInspectResult | null> => {
        const result = await options.reads.inspectButlerWorktree(dispatchId);
        if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return null;
        if (!result.ok) {
          if (result.error.code === "method_not_allowed") {
            markUnsupported(hostId, requestVersion);
            return null;
          }
          store.setState((prev) =>
            prev.hostId === hostId
              ? {
                  ...prev,
                  loadingWorktreeId: prev.loadingWorktreeId === dispatchId ? null : prev.loadingWorktreeId,
                  worktreeError: { dispatchId, message: result.error.message }
                }
              : prev
          );
          return null;
        }
        store.setState((prev) =>
          prev.hostId === hostId
            ? {
                ...prev,
                loadingWorktreeId: prev.loadingWorktreeId === dispatchId ? null : prev.loadingWorktreeId,
                worktreeError: prev.worktreeError?.dispatchId === dispatchId ? null : prev.worktreeError,
                worktreeDetails: {
                  ...prev.worktreeDetails,
                  [dispatchId]: result.value
                }
              }
            : prev
        );
        return result.value;
      })().finally(() => {
        if (inFlightWorktree.get(dispatchId)?.promise === promise) {
          inFlightWorktree.delete(dispatchId);
        }
      });

      inFlightWorktree.set(dispatchId, { hostId, promise });
      return promise;
    },

    async ensureSession(ensureOptions = {}) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return { ok: false, message: "尚未连接电脑" };
      }
      if (scoped(hostId).unsupported) {
        return { ok: false, message: "当前桌面端版本暂不支持管家功能" };
      }
      const actionKey = "session:ensure";
      if (actionLocked(hostId, actionKey)) {
        return { ok: false, message: "正在打开管家会话，请稍候" };
      }
      const startEpoch = epoch;
      setActionState(hostId, actionKey, {
        key: actionKey,
        phase: "in_flight",
        action: "ensureSession",
        message: "正在进入 ButlerBuddy 对话…"
      });
      const outcome = await options.writes.ensureButlerSession(ensureOptions);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
        return { ok: false, message: "连接已切换" };
      }
      if (!outcome.ok) {
        if (outcome.error.unknownOutcome) {
          setActionState(hostId, actionKey, {
            key: actionKey,
            phase: "unknown",
            action: "ensureSession",
            message: "请求超时，正在同步确认管家会话",
            receipt: outcome.receipt ?? undefined
          });
          void refreshOverviewInternal({ force: true });
          return { ok: false, message: "请求超时，状态未知，正在同步会话列表" };
        }
        setActionState(hostId, actionKey, null);
        return { ok: false, message: outcome.error.message };
      }
      setActionState(hostId, actionKey, null);
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        nextState = {
          ...prev,
          defaultConversationId: outcome.ack.conversationId,
          agentId: outcome.ack.agentId,
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
      return {
        ok: true,
        conversationId: outcome.ack.conversationId,
        title: outcome.ack.title,
        created: outcome.ack.created,
        agentId: outcome.ack.agentId
      };
    },

    async resolveInbox(request) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return { ok: false, message: "尚未连接电脑" };
      }
      if (scoped(hostId).unsupported) {
        return { ok: false, message: "当前桌面端版本暂不支持管家功能" };
      }
      const actionKey = request.action === "mark_all_read" ? "inbox:all" : `inbox:${request.id ?? ""}`;
      if (actionLocked(hostId, actionKey)) {
        return { ok: false, message: "上一笔操作仍在确认中" };
      }
      const startEpoch = epoch;
      setActionState(hostId, actionKey, {
        key: actionKey,
        phase: "in_flight",
        action: request.action,
        message: "正在提交处理…"
      });
      const outcome = await options.writes.resolveButlerInbox(request);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
        return { ok: false, message: "连接已切换" };
      }
      if (!outcome.ok) {
        if (outcome.error.unknownOutcome) {
          setActionState(hostId, actionKey, {
            key: actionKey,
            phase: "unknown",
            action: request.action,
            message: "结果未知，正在刷新收件箱确认",
            receipt: outcome.receipt ?? undefined
          });
          void refreshOverviewInternal({ force: true });
          return { ok: false, message: "请求超时，结果未知，正在刷新收件箱" };
        }
        setActionState(hostId, actionKey, {
          key: actionKey,
          phase: "error",
          action: request.action,
          message: outcome.error.message
        });
        return { ok: false, message: outcome.error.message };
      }
      setActionState(hostId, actionKey, null);
      const updatedItem = outcome.ack.item;
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        let nextItems = prev.inboxItems;
        if (request.action === "mark_all_read") {
          const readAt = new Date(nowMs()).toISOString();
          nextItems = prev.inboxItems.map((item) => (item.readAt ? item : { ...item, readAt }));
        } else if (updatedItem) {
          const exists = prev.inboxItems.some((item) => item.id === updatedItem.id);
          nextItems = exists
            ? prev.inboxItems.map((item) => (item.id === updatedItem.id ? updatedItem : item))
            : [updatedItem, ...prev.inboxItems];
        }
        const nextSummary =
          request.action === "mark_all_read"
            ? { ...prev.inboxSummary, unreadCount: 0 }
            : summarizeInbox(nextItems, prev.inboxSummary);
        nextState = {
          ...prev,
          inboxItems: nextItems,
          inboxSummary: nextSummary,
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
      void refreshOverviewInternal({ force: true });
      const defaultMsg =
        request.action === "approve"
          ? outcome.ack.executionMessage || (outcome.ack.executed ? "已批准并开始后台执行" : "已批准")
          : request.action === "dismiss"
            ? "已忽略该事项"
            : request.action === "mark_all_read"
              ? "已全部标为已读"
              : "已标为已读";
      return {
        ok: true,
        message: defaultMsg,
        ...(outcome.ack.targetConversationId ? { targetConversationId: outcome.ack.targetConversationId } : {}),
        ...(outcome.ack.executed !== undefined ? { executed: outcome.ack.executed } : {})
      };
    },

    async cancelDispatch(dispatchId) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return { ok: false, message: "尚未连接电脑" };
      }
      const actionKey = `dispatch:${dispatchId}:cancel`;
      if (actionLocked(hostId, actionKey)) {
        return { ok: false, message: "正在取消该任务，请稍候" };
      }
      const startEpoch = epoch;
      setActionState(hostId, actionKey, {
        key: actionKey,
        phase: "in_flight",
        action: "cancel",
        message: "正在停止后台任务…"
      });
      const outcome = await options.writes.cancelButlerDispatch({ dispatchId });
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
        return { ok: false, message: "连接已切换" };
      }
      if (!outcome.ok) {
        if (outcome.error.unknownOutcome) {
          setActionState(hostId, actionKey, {
            key: actionKey,
            phase: "unknown",
            action: "cancel",
            message: "结果未知，正在刷新任务状态",
            receipt: outcome.receipt ?? undefined
          });
          void refreshOverviewInternal({ force: true });
          return { ok: false, message: "请求超时，结果未知，正在刷新任务列表" };
        }
        setActionState(hostId, actionKey, {
          key: actionKey,
          phase: "error",
          action: "cancel",
          message: outcome.error.message
        });
        return { ok: false, message: outcome.error.message };
      }
      setActionState(hostId, actionKey, null);
      if (outcome.ack.dispatch) {
        const updatedDispatch = outcome.ack.dispatch;
        let nextState: ButlerState | null = null;
        store.setState((prev) => {
          if (prev.hostId !== hostId) return prev;
          nextState = {
            ...prev,
            dispatches: prev.dispatches.map((item) => (item.dispatchId === dispatchId ? updatedDispatch : item)),
            cachedAtMs: nowMs()
          };
          return nextState;
        });
        if (nextState) persistState(hostId, nextState);
      }
      void refreshOverviewInternal({ force: true });
      return {
        ok: outcome.ack.ok,
        message: outcome.ack.message || (outcome.ack.ok ? "后台任务已取消" : "未能取消任务")
      };
    },

    async applyWorktree(dispatchId, cleanup = true) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return { ok: false, message: "尚未连接电脑" };
      }
      const actionKey = `worktree:${dispatchId}`;
      if (actionLocked(hostId, actionKey)) {
        return { ok: false, message: "上一笔 Worktree 操作仍在确认中" };
      }
      const startEpoch = epoch;
      setActionState(hostId, actionKey, {
        key: actionKey,
        phase: "in_flight",
        action: "apply",
        message: "正在应用改动到主工作区…"
      });
      const outcome = await options.writes.applyButlerWorktree({ dispatchId, cleanup });
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
        return { ok: false, message: "连接已切换" };
      }
      if (!outcome.ok) {
        if (outcome.error.unknownOutcome) {
          setActionState(hostId, actionKey, {
            key: actionKey,
            phase: "unknown",
            action: "apply",
            message: "结果未知，正在刷新工作区状态",
            receipt: outcome.receipt ?? undefined
          });
          void refreshOverviewInternal({ force: true });
          return { ok: false, message: "请求超时，结果未知，正在重新核对 Worktree" };
        }
        setActionState(hostId, actionKey, {
          key: actionKey,
          phase: "error",
          action: "apply",
          message: outcome.error.message
        });
        return { ok: false, message: outcome.error.message };
      }
      setActionState(hostId, actionKey, null);
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        const existingDetail = prev.worktreeDetails[dispatchId];
        nextState = {
          ...prev,
          dispatches: prev.dispatches.map((item) =>
            item.dispatchId === dispatchId ? { ...item, worktreeStatus: outcome.ack.worktreeStatus } : item
          ),
          ...(existingDetail
            ? {
                worktreeDetails: {
                  ...prev.worktreeDetails,
                  [dispatchId]: {
                    ...existingDetail,
                    worktreeStatus: outcome.ack.worktreeStatus,
                    exists: outcome.ack.cleanedUp ? false : existingDetail.exists
                  }
                }
              }
            : {}),
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
      void refreshOverviewInternal({ force: true });
      return {
        ok: outcome.ack.ok,
        message: outcome.ack.message || "已应用到主工作区",
        appliedFiles: outcome.ack.appliedFiles
      };
    },

    async cleanupWorktree(dispatchId) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return { ok: false, message: "尚未连接电脑" };
      }
      const actionKey = `worktree:${dispatchId}`;
      if (actionLocked(hostId, actionKey)) {
        return { ok: false, message: "上一笔 Worktree 操作仍在确认中" };
      }
      const startEpoch = epoch;
      setActionState(hostId, actionKey, {
        key: actionKey,
        phase: "in_flight",
        action: "cleanup",
        message: "正在清理 Worktree…"
      });
      const outcome = await options.writes.cleanupButlerWorktree({ dispatchId });
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
        return { ok: false, message: "连接已切换" };
      }
      if (!outcome.ok) {
        if (outcome.error.unknownOutcome) {
          setActionState(hostId, actionKey, {
            key: actionKey,
            phase: "unknown",
            action: "cleanup",
            message: "结果未知，正在刷新 Worktree 状态",
            receipt: outcome.receipt ?? undefined
          });
          void refreshOverviewInternal({ force: true });
          return { ok: false, message: "请求超时，结果未知，正在重新核对" };
        }
        setActionState(hostId, actionKey, {
          key: actionKey,
          phase: "error",
          action: "cleanup",
          message: outcome.error.message
        });
        return { ok: false, message: outcome.error.message };
      }
      setActionState(hostId, actionKey, null);
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        const existingDetail = prev.worktreeDetails[dispatchId];
        nextState = {
          ...prev,
          dispatches: prev.dispatches.map((item) =>
            item.dispatchId === dispatchId ? { ...item, worktreeStatus: outcome.ack.worktreeStatus } : item
          ),
          ...(existingDetail
            ? {
                worktreeDetails: {
                  ...prev.worktreeDetails,
                  [dispatchId]: {
                    ...existingDetail,
                    worktreeStatus: outcome.ack.worktreeStatus,
                    exists: !outcome.ack.removed && existingDetail.exists
                  }
                }
              }
            : {}),
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
      void refreshOverviewInternal({ force: true });
      return {
        ok: outcome.ack.ok,
        message: outcome.ack.removed ? "已清理隔离工作区" : "该 Worktree 已不存在"
      };
    },

    async upsertMemory(request) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return { ok: false, message: "尚未连接电脑" };
      }
      const actionKey = `memory:${request.id ?? "new"}`;
      if (actionLocked(hostId, actionKey)) {
        return { ok: false, message: "正在保存该条记忆，请稍候" };
      }
      const startEpoch = epoch;
      setActionState(hostId, actionKey, {
        key: actionKey,
        phase: "in_flight",
        action: "upsert",
        message: "正在保存记忆…"
      });
      const outcome = await options.writes.upsertButlerMemory(request);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
        return { ok: false, message: "连接已切换" };
      }
      if (!outcome.ok) {
        if (outcome.error.unknownOutcome) {
          setActionState(hostId, actionKey, {
            key: actionKey,
            phase: "unknown",
            action: "upsert",
            message: "结果未知，正在刷新记忆列表",
            receipt: outcome.receipt ?? undefined
          });
          void refreshOverviewInternal({ force: true });
          return { ok: false, message: "请求超时，结果未知，正在刷新记忆列表" };
        }
        setActionState(hostId, actionKey, {
          key: actionKey,
          phase: "error",
          action: "upsert",
          message: outcome.error.message
        });
        return { ok: false, message: outcome.error.message };
      }
      setActionState(hostId, actionKey, null);
      const saved = outcome.ack.item;
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        const exists = prev.memories.some((item) => item.id === saved.id);
        const merged = exists
          ? prev.memories.map((item) => (item.id === saved.id ? saved : item))
          : [saved, ...prev.memories];
        nextState = {
          ...prev,
          memories: sortMemories(merged),
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
      return { ok: true, item: saved, message: request.id ? "记忆已更新" : "已新增一条记忆" };
    },

    async deleteMemory(id) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return { ok: false, message: "尚未连接电脑" };
      }
      const actionKey = `memory:${id}`;
      if (actionLocked(hostId, actionKey)) {
        return { ok: false, message: "正在处理该条记忆，请稍候" };
      }
      const startEpoch = epoch;
      setActionState(hostId, actionKey, {
        key: actionKey,
        phase: "in_flight",
        action: "delete",
        message: "正在删除记忆…"
      });
      const outcome = await options.writes.deleteButlerMemory({ id });
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
        return { ok: false, message: "连接已切换" };
      }
      if (!outcome.ok) {
        if (outcome.error.unknownOutcome) {
          setActionState(hostId, actionKey, {
            key: actionKey,
            phase: "unknown",
            action: "delete",
            message: "结果未知，正在刷新记忆列表",
            receipt: outcome.receipt ?? undefined
          });
          void refreshOverviewInternal({ force: true });
          return { ok: false, message: "请求超时，结果未知，正在刷新记忆列表" };
        }
        setActionState(hostId, actionKey, {
          key: actionKey,
          phase: "error",
          action: "delete",
          message: outcome.error.message
        });
        return { ok: false, message: outcome.error.message };
      }
      setActionState(hostId, actionKey, null);
      if (outcome.ack.deleted) {
        let nextState: ButlerState | null = null;
        store.setState((prev) => {
          if (prev.hostId !== hostId) return prev;
          nextState = {
            ...prev,
            memories: prev.memories.filter((item) => item.id !== id),
            cachedAtMs: nowMs()
          };
          return nextState;
        });
        if (nextState) persistState(hostId, nextState);
      }
      return { ok: true, message: outcome.ack.deleted ? "记忆已删除" : "该记忆已不存在" };
    },

    async setSettings(request) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return { ok: false, message: "尚未连接电脑" };
      }
      const actionKey = "settings:save";
      const action = request.runtimeKey !== undefined ? "setRuntime" : "setSettings";
      if (request.runtimeKey !== undefined &&
          !scoped(hostId).runtime?.options.some(({ key }) => key === request.runtimeKey)) {
        return { ok: false, message: "当前电脑不支持此管家 Agent" };
      }
      if (actionLocked(hostId, actionKey)) {
        return { ok: false, message: "正在保存设置，请稍候" };
      }
      const startEpoch = epoch;
      setActionState(hostId, actionKey, {
        key: actionKey,
        phase: "in_flight",
        action,
        message: request.runtimeKey ? "正在切换管家 Agent…" : "正在保存主动汇报设置…"
      });
      const outcome = await options.writes.setButlerSettings(request);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
        return { ok: false, message: "连接已切换" };
      }
      if (!outcome.ok) {
        if (outcome.error.unknownOutcome) {
          setActionState(hostId, actionKey, {
            key: actionKey,
            phase: "unknown",
            action,
            message: "结果未知，正在刷新设置",
            receipt: outcome.receipt ?? undefined
          });
          void refreshOverviewInternal({ force: true });
          return { ok: false, message: "请求超时，结果未知，正在刷新设置" };
        }
        setActionState(hostId, actionKey, {
          key: actionKey,
          phase: "error",
          action,
          message: outcome.error.message
        });
        return { ok: false, message: outcome.error.message };
      }
      setActionState(hostId, actionKey, null);
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        if (prev.hostId !== hostId) return prev;
        nextState = {
          ...prev,
          proactiveSettings: outcome.ack.settings,
          runtime: outcome.ack.runtimeKey && prev.runtime
            ? { ...prev.runtime, key: outcome.ack.runtimeKey }
            : prev.runtime,
          cachedAtMs: nowMs()
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
      return { ok: true, settings: outcome.ack.settings, message: "设置已保存" };
    },

    onButlerUpdated(event) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) return;
      const base = scoped(hostId);
      if (base.unsupported) return;
      let nextState: ButlerState | null = null;
      store.setState((prev) => {
        const current = prev.hostId === hostId ? prev : scoped(hostId);
        nextState = {
          ...current,
          available: true,
          inboxSummary: event.inboxSummary,
          updatedAt: event.updatedAt
        };
        return nextState;
      });
      if (nextState) persistState(hostId, nextState);
      if (!options.isOnline()) return;

      clearPendingRefreshTimer();
      const scheduledEpoch = epoch;
      pendingUpdateRefreshTimer = scheduler.setTimeout(() => {
        pendingUpdateRefreshTimer = null;
        if (disposed || scheduledEpoch !== epoch || options.getHostId() !== hostId || !options.isOnline()) {
          return;
        }
        void refreshOverviewInternal({ force: true });
      }, 120);
    },

    onHostChanged(hostId) {
      invalidateRequests();
      unsupportedVersion = undefined;
      store.setState(() => (hostId === null ? EMPTY_STATE : hydrateHost(hostId)));
    },

    clearHostCache(hostId) {
      options.cache?.clearHost(hostId);
      if (store.getState().hostId === hostId) {
        invalidateRequests();
        store.setState(() => EMPTY_STATE);
      }
    },

    clearAll() {
      options.cache?.clearAll();
      invalidateRequests();
      store.setState(() => EMPTY_STATE);
    },

    reset() {
      invalidateRequests();
      store.setState(() => EMPTY_STATE);
    },

    dispose() {
      disposed = true;
      unsubscribeHost?.();
      invalidateRequests();
      store.setState(() => EMPTY_STATE);
    }
  };
}
