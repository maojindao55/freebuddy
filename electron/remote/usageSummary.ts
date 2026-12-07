import type {
  RemoteMethodResultMap,
  UsageProvider,
  UsageProviderId,
  UsageProviderStatus,
  UsageWindow
} from "@freebuddy/protocol/remote";
import { getAccountRevision, getActiveAccountContext } from "../cli/accounts/accountContext.js";
import { getActiveAccountRecord } from "../cli/accounts/accountStore.js";
import { readAntigravityUsage, type AntigravityUsageResult } from "../cli/antigravityUsage.js";
import { readCodexUsage, type CodexUsageResult } from "../cli/codexUsage.js";
import { listCliMembers } from "../cli/members.js";
import { getSetting, setSetting } from "../cli/settings.js";

type UsageSummary = RemoteMethodResultMap["usage.summary"];
type FailureReason = Extract<CodexUsageResult | AntigravityUsageResult, { ok: false }>["reason"];

export interface UsageMember {
  readonly id: string;
  readonly adapter: string;
}

export interface CachedUsageProviderSnapshot {
  readonly planType?: string;
  readonly windows: readonly UsageWindow[];
  readonly resetCredits?: UsageProvider["resetCredits"];
  readonly cachedAt: string;
  readonly accountKey?: string;
}

export interface UsageProviderCacheStore {
  load(): Partial<Record<UsageProviderId, CachedUsageProviderSnapshot>>;
  save(entries: Partial<Record<UsageProviderId, CachedUsageProviderSnapshot>>): void;
}

export interface UsageSummaryReader {
  (): Promise<UsageSummary>;
  invalidate(options?: { readonly clearProvider?: UsageProviderId }): void;
}

export interface UsageSummaryReaderOptions {
  readonly readCodex?: () => Promise<CodexUsageResult>;
  readonly readAntigravity?: () => Promise<AntigravityUsageResult>;
  readonly listMembers?: () => readonly UsageMember[];
  readonly now?: () => number;
  /** Upstream quota APIs are rate limited; phones reopening the page reuse this window. */
  readonly cacheMs?: number;
  readonly failureCacheMs?: number;
  readonly upstreamTimeoutMs?: number;
  readonly cacheStore?: UsageProviderCacheStore;
  readonly loadFallbackProvider?: (provider: UsageProviderId) => CachedUsageProviderSnapshot | undefined;
  readonly getProviderAccountKey?: (provider: UsageProviderId) => string | undefined;
  readonly getCacheRevision?: () => string | undefined;
  readonly maxExpiredCacheAgeMs?: number;
}

const DEFAULT_CACHE_MS = 60_000;
const DEFAULT_FAILURE_CACHE_MS = 10_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_EXPIRED_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_WINDOWS = 32;
const MAX_AGENT_IDS = 100;
const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLAN_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/;
const SETTINGS_CACHE_KEY = "remote.usageSummary.lastOk.v1";

const PROVIDER_ADAPTERS: Record<UsageProviderId, { adapters: readonly string[]; memberIds: readonly string[] }> = {
  codex: { adapters: ["codex-acp", "codex"], memberIds: ["cli-codex-acp"] },
  antigravity: { adapters: ["agy-acp", "antigravity"], memberIds: ["cli-agy-acp"] }
};

export function createUsageSummaryReader(options: UsageSummaryReaderOptions = {}): UsageSummaryReader {
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
  const failureCacheMs = options.failureCacheMs ?? DEFAULT_FAILURE_CACHE_MS;
  const timeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const maxExpiredCacheAgeMs = options.maxExpiredCacheAgeMs ?? DEFAULT_MAX_EXPIRED_CACHE_AGE_MS;
  let cached: { at: number; ttlMs: number; revision: string | undefined; value: UsageSummary } | null = null;
  let inFlight: Promise<UsageSummary> | null = null;
  const lastOk: Partial<Record<UsageProviderId, CachedUsageProviderSnapshot>> = {};
  let hydrated = false;

  function ensureHydrated(): void {
    if (hydrated) return;
    hydrated = true;
    if (!options.cacheStore) return;
    try {
      const loaded = options.cacheStore.load();
      if (!loaded || typeof loaded !== "object") return;
      for (const providerId of ["codex", "antigravity"] as const) {
        const sanitized = sanitizeCachedSnapshot(loaded[providerId]);
        if (sanitized) lastOk[providerId] = sanitized;
      }
    } catch {
      // Ignore corrupt or inaccessible cache store; live probes remain authoritative.
    }
  }

  function persistLastOk(): void {
    if (!options.cacheStore) return;
    try {
      options.cacheStore.save({ ...lastOk });
    } catch {
      // Best-effort persistence only.
    }
  }

  function resolveProviderState(
    id: UsageProviderId,
    projected: UsageProvider,
    fetchedAt: string,
    nowMs: number
  ): { provider: UsageProvider; dirty: boolean } {
    const accountKey = options.getProviderAccountKey?.(id);
    if (projected.status === "ok") {
      if (projected.windows.length > 0) {
        lastOk[id] = {
          ...(projected.planType ? { planType: projected.planType } : {}),
          windows: cloneWindows(projected.windows),
          ...(projected.resetCredits ? { resetCredits: { ...projected.resetCredits } } : {}),
          cachedAt: fetchedAt,
          ...(accountKey ? { accountKey } : {})
        };
        return { provider: projected, dirty: true };
      }
      return { provider: projected, dirty: false };
    }

    if (projected.status === "not_signed_in") {
      if (lastOk[id]) {
        delete lastOk[id];
        return { provider: projected, dirty: true };
      }
      return { provider: projected, dirty: false };
    }

    if (projected.status === "expired") {
      let dirty = false;
      let saved = lastOk[id];
      if (saved && saved.accountKey !== accountKey) {
        delete lastOk[id];
        dirty = true;
        saved = undefined;
      }
      if (!saved && options.loadFallbackProvider) {
        try {
          const fallback = sanitizeCachedSnapshot(options.loadFallbackProvider(id));
          if (fallback && fallback.accountKey === accountKey) {
            saved = fallback;
            lastOk[id] = fallback;
            dirty = true;
          }
        } catch {
          // Ignore fallback errors; degrade cleanly to uncached expired status.
        }
      }
      if (saved && saved.windows.length > 0) {
        const cachedMs = Date.parse(saved.cachedAt);
        const ageMs = nowMs - cachedMs;
        const isFresh =
          maxExpiredCacheAgeMs > 0 &&
          Number.isFinite(cachedMs) &&
          ageMs >= 0 &&
          ageMs <= maxExpiredCacheAgeMs;
        if (isFresh) {
          return {
            provider: {
              provider: id,
              status: "expired",
              ...(saved.planType ? { planType: saved.planType } : {}),
              agentIds: projected.agentIds,
              windows: cloneWindows(saved.windows),
              ...(saved.resetCredits ? { resetCredits: { ...saved.resetCredits } } : {})
            },
            dirty
          };
        }
        if (lastOk[id]) {
          delete lastOk[id];
          dirty = true;
        }
      }
      return { provider: projected, dirty };
    }

    return { provider: projected, dirty: false };
  }

  async function load(): Promise<UsageSummary> {
    ensureHydrated();
    const members = (options.listMembers ?? defaultMembers)();
    const [codex, antigravity] = await Promise.all([
      withTimeout(options.readCodex ?? (() => readCodexUsage()), timeoutMs),
      withTimeout(options.readAntigravity ?? (() => readAntigravityUsage()), timeoutMs)
    ]);
    const nowMs = now();
    const fetchedAt = new Date(nowMs).toISOString();
    const resolvedCodex = resolveProviderState(
      "codex",
      projectCodex(codex, agentIdsFor("codex", members)),
      fetchedAt,
      nowMs
    );
    const resolvedAgy = resolveProviderState(
      "antigravity",
      projectAntigravity(antigravity, agentIdsFor("antigravity", members)),
      fetchedAt,
      nowMs
    );
    if (resolvedCodex.dirty || resolvedAgy.dirty) {
      persistLastOk();
    }
    return {
      fetchedAt,
      providers: [resolvedCodex.provider, resolvedAgy.provider]
    };
  }

  const reader = (() => {
    const currentRevision = options.getCacheRevision?.();
    if (cached && cached.revision === currentRevision && now() - cached.at < cached.ttlMs) {
      return Promise.resolve(cached.value);
    }
    if (inFlight) return inFlight;
    const requestRevision = currentRevision;
    inFlight = load()
      .then((value) => {
        const latestRevision = options.getCacheRevision?.();
        const hasShortTtlStatus = value.providers.some(
          (provider) => provider.status === "unavailable" || provider.status === "expired"
        );
        const ttlMs = hasShortTtlStatus ? Math.min(cacheMs, failureCacheMs) : cacheMs;
        cached =
          ttlMs > 0 && latestRevision === requestRevision
            ? { at: now(), ttlMs, revision: latestRevision, value }
            : null;
        return value;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }) as UsageSummaryReader;

  reader.invalidate = (invalidateOptions) => {
    cached = null;
    if (invalidateOptions?.clearProvider) {
      ensureHydrated();
      if (lastOk[invalidateOptions.clearProvider]) {
        delete lastOk[invalidateOptions.clearProvider];
        persistLastOk();
      }
    }
  };

  return reader;
}

function defaultMembers(): UsageMember[] {
  return listCliMembers().map((member) => ({ id: member.id, adapter: member.cli.adapter }));
}

async function withTimeout<T>(read: () => Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read().catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function agentIdsFor(provider: UsageProviderId, members: readonly UsageMember[]): string[] {
  const { adapters, memberIds } = PROVIDER_ADAPTERS[provider];
  const ids = members
    .filter((member) => adapters.includes(member.adapter) || memberIds.includes(member.id))
    .map((member) => member.id)
    .filter((id) => REMOTE_ID_RE.test(id));
  return [...new Set(ids)].slice(0, MAX_AGENT_IDS);
}

function statusFor(reason: FailureReason | undefined): UsageProviderStatus {
  switch (reason) {
    case "missing_auth":
    case "invalid_auth":
    case "unsupported_platform":
      return "not_signed_in";
    case "expired_token":
      return "expired";
    default:
      return "unavailable";
  }
}

function failed(provider: UsageProviderId, result: { ok: false; reason: FailureReason } | null, agentIds: string[]): UsageProvider {
  return { provider, status: statusFor(result?.reason), agentIds, windows: [] };
}

function projectCodex(result: CodexUsageResult | null, agentIds: string[]): UsageProvider {
  if (!result?.ok) return failed("codex", result, agentIds);
  const windows = result.windows
    .map((window) => usageWindow(window.windowSeconds, window.leftPercent, window.resetAt))
    .filter((window): window is UsageWindow => window !== null)
    .slice(0, MAX_WINDOWS);
  const credits = result.resetCredits;
  const nextExpiresAt = credits ? isoFromSeconds(credits.nextExpiresAt) : undefined;
  return {
    provider: "codex",
    status: "ok",
    ...planType(result.planType),
    agentIds,
    windows,
    ...(credits
      ? {
          resetCredits: {
            available: count(credits.availableCount),
            total: count(credits.totalCount),
            ...(nextExpiresAt ? { nextExpiresAt } : {})
          }
        }
      : {})
  };
}

interface AntigravityGroupInput {
  readonly displayName?: string;
  readonly buckets: readonly {
    readonly windowSeconds: number;
    readonly leftPercent: number;
    readonly resetAt?: number;
  }[];
}

function projectAntigravityGroups(groups: readonly AntigravityGroupInput[]): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const group of groups) {
    const groupName = displayName(group.displayName);
    for (const bucket of group.buckets) {
      const window = usageWindow(bucket.windowSeconds, bucket.leftPercent, bucket.resetAt);
      if (!window) continue;
      windows.push(groupName ? { group: groupName, ...window } : window);
      if (windows.length >= MAX_WINDOWS) break;
    }
    if (windows.length >= MAX_WINDOWS) break;
  }
  return windows;
}

function projectAntigravity(result: AntigravityUsageResult | null, agentIds: string[]): UsageProvider {
  if (!result?.ok) return failed("antigravity", result, agentIds);
  return {
    provider: "antigravity",
    status: "ok",
    ...planType(result.planType),
    agentIds,
    windows: projectAntigravityGroups(result.groups)
  };
}

function usageWindow(windowSeconds: number, leftPercent: number, resetAtSeconds: number | undefined): UsageWindow | null {
  if (!Number.isFinite(windowSeconds) || !Number.isFinite(leftPercent)) return null;
  const resetAt = isoFromSeconds(resetAtSeconds);
  return {
    windowSeconds: Math.max(0, Math.min(31_536_000, Math.round(windowSeconds))),
    leftPercent: Math.max(0, Math.min(100, Math.round(leftPercent * 100) / 100)),
    ...(resetAt ? { resetAt } : {})
  };
}

function cloneWindows(windows: readonly UsageWindow[]): UsageWindow[] {
  return windows.map((window) => ({ ...window }));
}

function normalizeResetAtIso(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return undefined;
  const date = new Date(parsed);
  const year = date.getUTCFullYear();
  return Number.isNaN(date.getTime()) || year < 2000 || year > 9999 ? undefined : date.toISOString();
}

function sanitizeUsageWindow(raw: unknown): UsageWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.windowSeconds !== "number" || typeof record.leftPercent !== "number") return null;
  if (!Number.isFinite(record.windowSeconds) || !Number.isFinite(record.leftPercent)) return null;
  const group = typeof record.group === "string" ? displayName(record.group) : undefined;
  const resetAt = normalizeResetAtIso(record.resetAt);
  return {
    ...(group ? { group } : {}),
    windowSeconds: Math.max(0, Math.min(31_536_000, Math.round(record.windowSeconds))),
    leftPercent: Math.max(0, Math.min(100, Math.round(record.leftPercent * 100) / 100)),
    ...(resetAt ? { resetAt } : {})
  };
}

function sanitizeResetCredits(raw: unknown): UsageProvider["resetCredits"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.available !== "number" || typeof record.total !== "number") return undefined;
  if (!Number.isFinite(record.available) || !Number.isFinite(record.total)) return undefined;
  const nextExpiresAt = normalizeResetAtIso(record.nextExpiresAt);
  return {
    available: count(record.available),
    total: count(record.total),
    ...(nextExpiresAt ? { nextExpiresAt } : {})
  };
}

function sanitizeCachedSnapshot(raw: unknown): CachedUsageProviderSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const cachedAt = normalizeResetAtIso(record.cachedAt);
  if (!cachedAt || !Array.isArray(record.windows)) return undefined;
  const windows = record.windows
    .map((item) => sanitizeUsageWindow(item))
    .filter((item): item is UsageWindow => item !== null)
    .slice(0, MAX_WINDOWS);
  if (windows.length === 0) return undefined;
  const normalizedPlan = typeof record.planType === "string" ? planType(record.planType).planType : undefined;
  const resetCredits = sanitizeResetCredits(record.resetCredits);
  const accountKey = typeof record.accountKey === "string" && record.accountKey.length > 0 ? record.accountKey : undefined;
  return {
    ...(normalizedPlan ? { planType: normalizedPlan } : {}),
    windows,
    ...(resetCredits ? { resetCredits } : {}),
    cachedAt,
    ...(accountKey ? { accountKey } : {})
  };
}

function isoFromSeconds(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const date = new Date(seconds * 1000);
  const year = date.getUTCFullYear();
  return Number.isNaN(date.getTime()) || year < 2000 || year > 9999 ? undefined : date.toISOString();
}

function planType(value: string | undefined): { planType?: string } {
  const trimmed = value?.trim();
  return trimmed && PLAN_TYPE_RE.test(trimmed) ? { planType: trimmed } : {};
}

function displayName(value: string | undefined): string | undefined {
  const cleaned = value?.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? Array.from(cleaned).slice(0, 120).join("") : undefined;
}

function count(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1000, Math.round(value))) : 0;
}

function createSettingsUsageCacheStore(): UsageProviderCacheStore {
  return {
    load() {
      try {
        const raw = getSetting(SETTINGS_CACHE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === "object"
          ? (parsed as Partial<Record<UsageProviderId, CachedUsageProviderSnapshot>>)
          : {};
      } catch {
        return {};
      }
    },
    save(entries) {
      try {
        setSetting(SETTINGS_CACHE_KEY, JSON.stringify(entries));
      } catch {
        // Ignore database write failures (e.g. read-only mode).
      }
    }
  };
}

function loadDefaultFallbackProvider(provider: UsageProviderId): CachedUsageProviderSnapshot | undefined {
  if (provider !== "antigravity") return undefined;
  try {
    const record = getActiveAccountRecord("agy-acp");
    const snapshot = record?.quotaSnapshot;
    if (!record || !snapshot) return undefined;
    if (!snapshot.ok && snapshot.reason !== "expired_token") return undefined;
    if (!snapshot.groups || snapshot.groups.length === 0) return undefined;
    const windows = projectAntigravityGroups(snapshot.groups);
    if (windows.length === 0) return undefined;
    const cachedAt = snapshot.ok
      ? snapshot.fetchedAt
      : snapshot.cachedFetchedAt ?? snapshot.fetchedAt;
    const normalizedPlan = snapshot.ok ? planType(snapshot.planType).planType : undefined;
    return {
      ...(normalizedPlan ? { planType: normalizedPlan } : {}),
      windows,
      cachedAt,
      accountKey: record.id
    };
  } catch {
    return undefined;
  }
}

function getDefaultProviderAccountKey(provider: UsageProviderId): string | undefined {
  if (provider !== "antigravity") return undefined;
  try {
    return getActiveAccountContext("agy-acp").accountId;
  } catch {
    return undefined;
  }
}

function getDefaultCacheRevision(): string {
  return String(getAccountRevision("agy-acp"));
}

export const readUsageSummary = createUsageSummaryReader({
  cacheStore: createSettingsUsageCacheStore(),
  loadFallbackProvider: loadDefaultFallbackProvider,
  getProviderAccountKey: getDefaultProviderAccountKey,
  getCacheRevision: getDefaultCacheRevision
});

export const invalidateUsageSummaryCache = readUsageSummary.invalidate;
