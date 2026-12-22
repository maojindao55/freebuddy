/**
 * App-owned daily work brief cache and generation flow.
 *
 * Features:
 * - Single-flight list & detail reads with short reuse windows;
 * - Host-scoped isolation: switching computers drops in-flight results and hydrates the target
 *   host's cached briefs (if any);
 * - Silent `unsupported` flag when an older desktop returns `method_not_allowed`;
 * - Optional WeChat-only offline cache (`MAX_CACHED_BRIEF_LIST` dates, `MAX_CACHED_BRIEF_DETAILS`
 *   full detail records) cleared on sign-out and host revocation;
 * - Bounded backoff polling after `brief.generate` acknowledges `"running"`.
 */

import type {
  DailyBriefDetail,
  DailyBriefGenerateStatus,
  DailyBriefListItem,
  RemoteId
} from "../protocol/remote.generated";
import { createStore } from "../stores/createStore";
import { pickDailyBriefDetail, pickDailyBriefListItem } from "../stores/entityFields";
import type { HostStore } from "../stores/hostStore";
import { createDefaultScheduler, type Scheduler } from "../utils/scheduler";
import type { ReadRpcApi } from "./readRpc";
import type { StorageSyncApi } from "./resumeCursorStorage";
import type { WriteRpcApi } from "./writeRpc";

export const BRIEF_CACHE_STORAGE_KEY = "freebuddy.remote.briefCache.v1";
export const MAX_CACHED_BRIEF_LIST = 30;
export const MAX_CACHED_BRIEF_DETAILS = 7;
export const MAX_CACHED_BRIEF_HOSTS = 8;

const DEFAULT_LIST_REUSE_MS = 30_000;
const DEFAULT_DETAIL_REUSE_MS = 15_000;
const LATEST_DETAIL_KEY = "__latest__";
const POLL_DELAYS_MS = [2_000, 3_000, 4_000, 5_000, 5_000, 5_000, 5_000, 5_000, 5_000, 5_000, 5_000, 5_000];

export interface HostBriefCacheRecord {
  readonly cachedAtMs: number;
  readonly list: readonly DailyBriefListItem[];
  readonly details: Readonly<Record<string, DailyBriefDetail>>;
}

export interface BriefCacheStorage {
  readHost(hostId: RemoteId): HostBriefCacheRecord | null;
  writeHost(hostId: RemoteId, record: HostBriefCacheRecord): void;
  clearHost(hostId: RemoteId): void;
  clearAll(): void;
}

export interface BriefState {
  readonly hostId: RemoteId | null;
  readonly list: readonly DailyBriefListItem[];
  readonly details: Readonly<Record<string, DailyBriefDetail>>;
  readonly loadingList: boolean;
  readonly loadingDate: string | null;
  /** A successful null response for the selected date is also a renderable result. */
  readonly emptyDate?: string | null;
  readonly generatingDate: string | null;
  readonly unsupported: boolean;
  readonly listFailed: boolean;
  readonly detailError: { readonly localDate: string; readonly message: string } | null;
  readonly cachedAtMs: number | null;
}

export interface BriefGenerateOutcome {
  readonly ok: boolean;
  readonly status?: DailyBriefGenerateStatus;
  readonly message?: string;
}

export interface BriefFlow {
  getState(): BriefState;
  subscribe(listener: () => void): () => void;
  refreshList(options?: { readonly force?: boolean }): Promise<void>;
  refreshDetail(localDate?: string, options?: { readonly force?: boolean }): Promise<void>;
  generate(localDate: string, force?: boolean): Promise<BriefGenerateOutcome>;
  onHostChanged(hostId: RemoteId | null): void;
  clearHostCache(hostId: RemoteId): void;
  clearAll(): void;
  reset(): void;
  dispose(): void;
}

export interface BriefFlowOptions {
  readonly reads: Pick<ReadRpcApi, "listDailyBriefs" | "getDailyBrief">;
  readonly writes: Pick<WriteRpcApi, "generateDailyBrief">;
  readonly getHostId: () => RemoteId | null;
  readonly hostStore?: Pick<HostStore, "getState" | "subscribe">;
  readonly isOnline: () => boolean;
  readonly scheduler?: Scheduler;
  readonly nowMs?: () => number;
  readonly listReuseMs?: number;
  readonly detailReuseMs?: number;
  readonly pollDelaysMs?: readonly number[];
  readonly cache?: BriefCacheStorage;
}

const EMPTY_STATE: BriefState = {
  hostId: null,
  list: [],
  details: {},
  loadingList: false,
  loadingDate: null,
  generatingDate: null,
  unsupported: false,
  listFailed: false,
  detailError: null,
  cachedAtMs: null
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortListDescending(items: readonly DailyBriefListItem[]): DailyBriefListItem[] {
  return [...items]
    .sort((a, b) => b.localDate.localeCompare(a.localDate))
    .slice(0, MAX_CACHED_BRIEF_LIST);
}

export function listEntryFromDetail(detail: DailyBriefDetail): DailyBriefListItem {
  return {
    localDate: detail.localDate,
    status: detail.status,
    source: detail.source,
    headline: detail.headline,
    followUpCount: Math.min(50, detail.items.filter((item) => item.kind !== "done").length),
    blockedCount: Math.min(50, detail.items.filter((item) => item.kind === "blocked").length),
    conversationCount: Math.min(500, detail.metrics.conversationCount),
    updatedAt: detail.updatedAt
  };
}

function mergeListEntry(
  list: readonly DailyBriefListItem[],
  entry: DailyBriefListItem
): DailyBriefListItem[] {
  const next = list.filter((item) => item.localDate !== entry.localDate);
  next.push(entry);
  return sortListDescending(next);
}

function trimDetails(
  details: Readonly<Record<string, DailyBriefDetail>>,
  keep: readonly string[] = []
): Record<string, DailyBriefDetail> {
  // A historical read must survive the date cutoff, including when a newer poll finishes later.
  const dates = new Set([...keep, ...Object.keys(details).sort().reverse()]);
  const result: Record<string, DailyBriefDetail> = {};
  let count = 0;
  for (const date of dates) {
    const detail = details[date];
    if (!detail) continue;
    result[date] = detail;
    if (++count === MAX_CACHED_BRIEF_DETAILS) break;
  }
  return result;
}

function sanitizeHostCacheRecord(raw: unknown): HostBriefCacheRecord | null {
  if (!isRecord(raw)) return null;
  const cachedAtMs =
    typeof raw.cachedAtMs === "number" && Number.isFinite(raw.cachedAtMs) && raw.cachedAtMs >= 0
      ? raw.cachedAtMs
      : 0;
  const rawList = Array.isArray(raw.list) ? raw.list : [];
  const list = sortListDescending(
    rawList.slice(0, MAX_CACHED_BRIEF_LIST).flatMap((entry) => pickDailyBriefListItem(entry) ?? [])
  );
  const rawDetails = isRecord(raw.details) ? raw.details : {};
  const detailsMap: Record<string, DailyBriefDetail> = {};
  for (const [dateKey, entry] of Object.entries(rawDetails)) {
    const picked = pickDailyBriefDetail(entry);
    if (picked && picked.localDate === dateKey) {
      detailsMap[dateKey] = picked;
    }
  }
  return {
    cachedAtMs,
    list,
    details: trimDetails(detailsMap)
  };
}

function sanitizeCacheMap(raw: unknown): Record<string, HostBriefCacheRecord> {
  if (!isRecord(raw)) return {};
  const entries: Array<readonly [string, HostBriefCacheRecord]> = [];
  for (const [hostId, record] of Object.entries(raw)) {
    if (typeof hostId !== "string" || hostId.length === 0 || hostId.length > 128) continue;
    const sanitized = sanitizeHostCacheRecord(record);
    if (sanitized) entries.push([hostId, sanitized]);
  }
  entries.sort((a, b) => b[1].cachedAtMs - a[1].cachedAtMs);
  const result: Record<string, HostBriefCacheRecord> = {};
  for (const [hostId, record] of entries.slice(0, MAX_CACHED_BRIEF_HOSTS)) {
    result[hostId] = record;
  }
  return result;
}

/**
 * WeChat storage adapter for offline-readable daily briefs.
 * Persists only when `shouldPersist()` returns true (WeChat signed-in sessions only;
 * never in DEV or Demo sessions).
 */
export function createWechatBriefCacheStorage(
  api: StorageSyncApi,
  shouldPersist: () => boolean,
  key: string = BRIEF_CACHE_STORAGE_KEY
): BriefCacheStorage {
  function readAll(): Record<string, HostBriefCacheRecord> {
    try {
      const raw = api.getStorageSync(key);
      return raw === null || raw === undefined || raw === "" ? {} : sanitizeCacheMap(raw);
    } catch {
      return {};
    }
  }

  function writeAll(map: Record<string, HostBriefCacheRecord>): void {
    try {
      const sanitized = sanitizeCacheMap(map);
      if (Object.keys(sanitized).length === 0) {
        api.removeStorageSync(key);
      } else {
        api.setStorageSync(key, sanitized);
      }
    } catch {
      // Cache persistence is best-effort.
    }
  }

  return {
    readHost(hostId) {
      if (!shouldPersist()) return null;
      return readAll()[hostId] ?? null;
    },

    writeHost(hostId, record) {
      if (!shouldPersist()) return;
      const sanitized = sanitizeHostCacheRecord(record);
      if (!sanitized) return;
      const map = readAll();
      map[hostId] = sanitized;
      writeAll(map);
    },

    clearHost(hostId) {
      if (!shouldPersist()) return;
      const map = readAll();
      if (!(hostId in map)) return;
      delete map[hostId];
      writeAll(map);
    },

    clearAll() {
      try {
        api.removeStorageSync(key);
      } catch {
        // Ignore storage cleanup errors.
      }
    }
  };
}

export function createBriefFlow(options: BriefFlowOptions): BriefFlow {
  const nowMs = options.nowMs ?? Date.now;
  const listReuseMs = options.listReuseMs ?? DEFAULT_LIST_REUSE_MS;
  const detailReuseMs = options.detailReuseMs ?? DEFAULT_DETAIL_REUSE_MS;
  const pollDelaysMs = options.pollDelaysMs ?? POLL_DELAYS_MS;
  const scheduler = options.scheduler ?? createDefaultScheduler();

  const initialHostId = options.getHostId();
  const store = createStore<BriefState>(initialHostId ? hydrateHost(initialHostId) : EMPTY_STATE);
  let epoch = 0;
  let disposed = false;
  let listReceivedAtMs = 0;
  let selectedDate = "";
  const detailReceivedAtMs = new Map<string, number>();
  let unsupportedVersion: string | undefined;
  let inFlightList: { hostId: RemoteId; promise: Promise<void> } | null = null;
  const inFlightDetails = new Map<string, { hostId: RemoteId; promise: Promise<void> }>();
  const inFlightGenerate = new Map<string, { hostId: RemoteId; promise: Promise<BriefGenerateOutcome> }>();
  const pollTimers = new Map<string, unknown>();

  function clearPollTimer(localDate: string): void {
    const timer = pollTimers.get(localDate);
    if (timer !== undefined) {
      scheduler.clearTimeout(timer);
      pollTimers.delete(localDate);
    }
  }

  function invalidateRequests(): void {
    epoch += 1;
    for (const timer of pollTimers.values()) {
      scheduler.clearTimeout(timer);
    }
    pollTimers.clear();
    listReceivedAtMs = 0;
    detailReceivedAtMs.clear();
    inFlightList = null;
    inFlightDetails.clear();
    inFlightGenerate.clear();
  }

  function hostVersion(hostId: RemoteId): string | undefined {
    const host = options.hostStore?.getState().host;
    return host?.hostId === hostId ? host.appVersion : undefined;
  }

  // A rejection applies only to the desktop build that handled the request.
  // Recheck on a new version even if the page stayed open throughout the upgrade.
  function recheckSupport(hostId: RemoteId): void {
    const version = hostVersion(hostId);
    if (disposed || !version || version === unsupportedVersion) return;
    const startEpoch = epoch;
    const date = selectedDate;
    store.setState(() => ({ ...EMPTY_STATE, hostId, loadingList: options.isOnline() }));
    void refreshListInternal().then(() => {
      if (disposed || epoch !== startEpoch || options.getHostId() !== hostId || selectedDate !== date) return;
      const target = date || store.getState().list[0]?.localDate;
      if (target) void refreshDetailInternal(target === LATEST_DETAIL_KEY ? undefined : target);
    });
  }

  const unsubscribeHost = options.hostStore?.subscribe(({ host }) => {
    const current = store.getState();
    if (current.unsupported && host && host.hostId === current.hostId && host.hostId === options.getHostId()) {
      recheckSupport(host.hostId);
    }
  });

  function markUnsupported(hostId: RemoteId, requestVersion: string | undefined): void {
    // Retire concurrent reads so a late reply cannot hide a newly upgraded host.
    invalidateRequests();
    unsupportedVersion = requestVersion ?? hostVersion(hostId);
    store.setState(() => ({ ...EMPTY_STATE, hostId, unsupported: true }));
    // The host status may already have changed while this RPC was in flight.
    recheckSupport(hostId);
  }

  function hydrateHost(hostId: RemoteId): BriefState {
    const cached = options.cache?.readHost(hostId) ?? null;
    return {
      ...EMPTY_STATE,
      hostId,
      ...(cached
        ? {
            list: cached.list,
            details: cached.details,
            cachedAtMs: cached.cachedAtMs
          }
        : {})
    };
  }

  function scoped(hostId: RemoteId): BriefState {
    const current = store.getState();
    return current.hostId === hostId ? current : hydrateHost(hostId);
  }

  function persistHostState(hostId: RemoteId, state: BriefState): void {
    if (!options.cache) return;
    options.cache.writeHost(hostId, {
      cachedAtMs: state.cachedAtMs ?? nowMs(),
      list: state.list,
      details: trimDetails(state.details)
    });
  }

  function schedulePoll(
    hostId: RemoteId,
    localDate: string,
    startEpoch: number,
    attempt: number
  ): void {
    clearPollTimer(localDate);
    if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
    const delay = pollDelaysMs[attempt];
    if (delay === undefined) {
      store.setState((prev) =>
        prev.hostId === hostId && prev.generatingDate === localDate
          ? { ...prev, generatingDate: null }
          : prev
      );
      return;
    }
    const timer = scheduler.setTimeout(() => {
      pollTimers.delete(localDate);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
      if (!options.isOnline()) {
        store.setState((prev) =>
          prev.hostId === hostId && prev.generatingDate === localDate
            ? { ...prev, generatingDate: null }
            : prev
        );
        return;
      }
      void refreshDetailInternal(localDate, { force: true }).then(() => {
        if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
        const current = store.getState();
        if (current.unsupported) {
          store.setState((prev) =>
            prev.hostId === hostId ? { ...prev, generatingDate: null } : prev
          );
          return;
        }
        const detail = current.details[localDate];
        if (detail && detail.status !== "running") {
          store.setState((prev) =>
            prev.hostId === hostId && prev.generatingDate === localDate
              ? { ...prev, generatingDate: null }
              : prev
          );
          void refreshListInternal({ force: true });
          return;
        }
        schedulePoll(hostId, localDate, startEpoch, attempt + 1);
      });
    }, delay);
    pollTimers.set(localDate, timer);
  }

  async function refreshListInternal(refreshOptions?: { readonly force?: boolean }): Promise<void> {
    const hostId = options.getHostId();
    if (disposed || hostId === null || !options.isOnline()) return;
    const base = scoped(hostId);
    if (base.unsupported) return;
    if (inFlightList?.hostId === hostId) return inFlightList.promise;
    if (!refreshOptions?.force && listReceivedAtMs > 0 && nowMs() - listReceivedAtMs < listReuseMs) {
      return;
    }

    const startEpoch = epoch;
    const requestVersion = hostVersion(hostId);
    const promise = (async () => {
      store.setState((prev) => ({
        ...(prev.hostId === hostId ? prev : scoped(hostId)),
        loadingList: true,
        listFailed: false
      }));
      const result = await options.reads.listDailyBriefs(MAX_CACHED_BRIEF_LIST);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
      if (result.ok) {
        const fetchedAt = nowMs();
        listReceivedAtMs = fetchedAt;
        const sorted = sortListDescending(result.value.items);
        let nextState: BriefState | null = null;
        store.setState((prev) => {
          const baseState = prev.hostId === hostId ? prev : scoped(hostId);
          nextState = {
            ...baseState,
            hostId,
            list: sorted,
            loadingList: false,
            unsupported: false,
            listFailed: false,
            cachedAtMs: fetchedAt
          };
          return nextState;
        });
        if (nextState) persistHostState(hostId, nextState);
      } else if (result.error.code === "method_not_allowed") {
        markUnsupported(hostId, requestVersion);
      } else {
        store.setState((prev) => ({
          ...(prev.hostId === hostId ? prev : scoped(hostId)),
          loadingList: false,
          listFailed: true
        }));
      }
    })().finally(() => {
      if (inFlightList?.promise === promise) inFlightList = null;
    });
    inFlightList = { hostId, promise };
    return promise;
  }

  async function refreshDetailInternal(
    localDate?: string,
    refreshOptions?: { readonly force?: boolean }
  ): Promise<void> {
    const hostId = options.getHostId();
    if (disposed || hostId === null || !options.isOnline()) return;
    const base = scoped(hostId);
    if (base.unsupported) return;
    const flightKey = localDate ?? LATEST_DETAIL_KEY;
    const existing = inFlightDetails.get(flightKey);
    if (existing?.hostId === hostId) {
      // Switching A → B → A reuses A's request, but A owns the loading indicator again.
      if (flightKey === selectedDate && base.loadingDate !== flightKey) {
        store.setState((prev) => ({ ...prev, loadingDate: flightKey }));
      }
      return existing.promise;
    }

    if (!refreshOptions?.force && localDate) {
      const prevAt = detailReceivedAtMs.get(localDate) ?? 0;
      const existingDetail = base.details[localDate];
      if (existingDetail && existingDetail.status !== "running" && nowMs() - prevAt < detailReuseMs) {
        return;
      }
    }

    const startEpoch = epoch;
    const requestVersion = hostVersion(hostId);
    const promise = (async () => {
      store.setState((prev) => ({
        ...(prev.hostId === hostId ? prev : scoped(hostId)),
        loadingDate: flightKey === selectedDate ? flightKey : prev.loadingDate,
        detailError:
          localDate && prev.detailError?.localDate === localDate ? null : prev.detailError
      }));
      const result = await options.reads.getDailyBrief(localDate);
      if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) return;
      if (result.ok) {
        const fetchedAt = nowMs();
        const detail = result.value.brief;
        let nextState: BriefState | null = null;
        store.setState((prev) => {
          const baseState = prev.hostId === hostId ? prev : scoped(hostId);
          const loadingDate = baseState.loadingDate === flightKey ? null : baseState.loadingDate;
          const detailError = baseState.detailError?.localDate === flightKey
            ? null
            : baseState.detailError;
          if (!detail) {
            const details = { ...baseState.details };
            if (localDate) {
              delete details[localDate];
              detailReceivedAtMs.delete(localDate);
            }
            nextState = {
              ...baseState,
              list: baseState.list.filter((item) => item.localDate !== localDate),
              details,
              emptyDate: localDate && localDate === selectedDate ? localDate : baseState.emptyDate,
              loadingDate,
              detailError
            };
            return nextState;
          }
          detailReceivedAtMs.set(detail.localDate, fetchedAt);
          const mergedDetails = trimDetails(
            { ...baseState.details, [detail.localDate]: detail },
            [selectedDate, detail.localDate]
          );
          for (const date of detailReceivedAtMs.keys()) {
            if (!mergedDetails[date]) detailReceivedAtMs.delete(date);
          }
          const mergedList = mergeListEntry(baseState.list, listEntryFromDetail(detail));
          const settledGen =
            baseState.generatingDate === detail.localDate && detail.status !== "running"
              ? null
              : baseState.generatingDate;
          nextState = {
            ...baseState,
            hostId,
            list: mergedList,
            details: mergedDetails,
            emptyDate: baseState.emptyDate === detail.localDate ? null : baseState.emptyDate,
            loadingDate,
            generatingDate: settledGen,
            detailError,
            cachedAtMs: fetchedAt
          };
          return nextState;
        });
        if (nextState) {
          persistHostState(hostId, nextState);
        }
      } else if (result.error.code === "method_not_allowed") {
        markUnsupported(hostId, requestVersion);
      } else {
        store.setState((prev) => ({
          ...(prev.hostId === hostId ? prev : scoped(hostId)),
          loadingDate: prev.loadingDate === flightKey ? null : prev.loadingDate,
          detailError: localDate && localDate === selectedDate
            ? { localDate, message: result.error.message }
            : prev.detailError
        }));
      }
    })().finally(() => {
      if (inFlightDetails.get(flightKey)?.promise === promise) {
        inFlightDetails.delete(flightKey);
      }
    });
    inFlightDetails.set(flightKey, { hostId, promise });
    return promise;
  }

  return {
    getState() {
      const hostId = options.getHostId();
      if (hostId === null) return EMPTY_STATE;
      const current = store.getState();
      return current.hostId === hostId ? current : hydrateHost(hostId);
    },

    subscribe(listener) {
      return store.subscribe(() => listener());
    },

    refreshList: refreshListInternal,
    refreshDetail(localDate, refreshOptions) {
      selectedDate = localDate ?? LATEST_DETAIL_KEY;
      return refreshDetailInternal(localDate, refreshOptions);
    },

    generate(localDate, force = false) {
      const hostId = options.getHostId();
      if (disposed || hostId === null) {
        return Promise.resolve({ ok: false, message: "尚未连接电脑" });
      }
      const base = scoped(hostId);
      if (base.unsupported) {
        return Promise.resolve({ ok: false, message: "当前桌面端版本不支持工作简报" });
      }
      const existingFlight = inFlightGenerate.get(localDate);
      if (existingFlight?.hostId === hostId) {
        return existingFlight.promise;
      }

      const startEpoch = epoch;
      const promise = (async (): Promise<BriefGenerateOutcome> => {
        store.setState((prev) => ({
          ...(prev.hostId === hostId ? prev : scoped(hostId)),
          generatingDate: localDate,
          detailError: prev.detailError?.localDate === localDate ? null : prev.detailError
        }));
        const outcome = await options.writes.generateDailyBrief({ localDate, force });
        if (disposed || startEpoch !== epoch || options.getHostId() !== hostId) {
          return { ok: false, message: "连接已切换" };
        }
        if (!outcome.ok) {
          store.setState((prev) =>
            prev.hostId === hostId && prev.generatingDate === localDate
              ? { ...prev, generatingDate: null }
              : prev
          );
          return { ok: false, message: outcome.error.message };
        }
        if (outcome.ack.status === "running") {
          schedulePoll(hostId, localDate, startEpoch, 0);
          return { ok: true, status: "running" };
        }
        store.setState((prev) =>
          prev.hostId === hostId && prev.generatingDate === localDate
            ? { ...prev, generatingDate: null }
            : prev
        );
        await Promise.all([
          refreshDetailInternal(localDate, { force: true }),
          refreshListInternal({ force: true })
        ]);
        return { ok: true, status: outcome.ack.status };
      })().finally(() => {
        if (inFlightGenerate.get(localDate)?.promise === promise) {
          inFlightGenerate.delete(localDate);
        }
      });

      inFlightGenerate.set(localDate, { hostId, promise });
      return promise;
    },

    onHostChanged(hostId) {
      invalidateRequests();
      selectedDate = "";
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
