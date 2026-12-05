import type {
  RemoteMethodResultMap,
  UsageProvider,
  UsageProviderId,
  UsageProviderStatus,
  UsageWindow
} from "@freebuddy/protocol/remote";
import { readAntigravityUsage, type AntigravityUsageResult } from "../cli/antigravityUsage.js";
import { readCodexUsage, type CodexUsageResult } from "../cli/codexUsage.js";
import { listCliMembers } from "../cli/members.js";

type UsageSummary = RemoteMethodResultMap["usage.summary"];
type FailureReason = Extract<CodexUsageResult | AntigravityUsageResult, { ok: false }>["reason"];

export interface UsageMember {
  readonly id: string;
  readonly adapter: string;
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
}

const DEFAULT_CACHE_MS = 60_000;
const DEFAULT_FAILURE_CACHE_MS = 10_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 20_000;
const MAX_WINDOWS = 32;
const MAX_AGENT_IDS = 100;
const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLAN_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/;

const PROVIDER_ADAPTERS: Record<UsageProviderId, { adapters: readonly string[]; memberIds: readonly string[] }> = {
  codex: { adapters: ["codex-acp", "codex"], memberIds: ["cli-codex-acp"] },
  antigravity: { adapters: ["agy-acp", "antigravity"], memberIds: ["cli-agy-acp"] }
};

export function createUsageSummaryReader(options: UsageSummaryReaderOptions = {}): () => Promise<UsageSummary> {
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
  const failureCacheMs = options.failureCacheMs ?? DEFAULT_FAILURE_CACHE_MS;
  const timeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  let cached: { at: number; ttlMs: number; value: UsageSummary } | null = null;
  let inFlight: Promise<UsageSummary> | null = null;

  async function load(): Promise<UsageSummary> {
    const members = (options.listMembers ?? defaultMembers)();
    const [codex, antigravity] = await Promise.all([
      withTimeout(options.readCodex ?? (() => readCodexUsage()), timeoutMs),
      withTimeout(options.readAntigravity ?? (() => readAntigravityUsage()), timeoutMs)
    ]);
    return {
      fetchedAt: new Date(now()).toISOString(),
      providers: [
        projectCodex(codex, agentIdsFor("codex", members)),
        projectAntigravity(antigravity, agentIdsFor("antigravity", members))
      ]
    };
  }

  return () => {
    if (cached && now() - cached.at < cached.ttlMs) return Promise.resolve(cached.value);
    if (inFlight) return inFlight;
    inFlight = load()
      .then((value) => {
        const hasUnavailable = value.providers.some((provider) => provider.status === "unavailable");
        const ttlMs = hasUnavailable ? Math.min(cacheMs, failureCacheMs) : cacheMs;
        cached = ttlMs > 0 ? { at: now(), ttlMs, value } : null;
        return value;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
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

function projectAntigravity(result: AntigravityUsageResult | null, agentIds: string[]): UsageProvider {
  if (!result?.ok) return failed("antigravity", result, agentIds);
  const windows: UsageWindow[] = [];
  for (const group of result.groups) {
    const groupName = displayName(group.displayName);
    for (const bucket of group.buckets) {
      const window = usageWindow(bucket.windowSeconds, bucket.leftPercent, bucket.resetAt);
      if (!window) continue;
      windows.push(groupName ? { group: groupName, ...window } : window);
      if (windows.length >= MAX_WINDOWS) break;
    }
    if (windows.length >= MAX_WINDOWS) break;
  }
  return { provider: "antigravity", status: "ok", ...planType(result.planType), agentIds, windows };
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

export const readUsageSummary = createUsageSummaryReader();
