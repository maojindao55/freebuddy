/**
 * App-owned Codex/Antigravity usage cache shared by Home and Chat.
 *
 * The host already caches upstream quota reads, so this layer only avoids redundant RPCs:
 * one request in flight, a short reuse window for non-forced refreshes, and a result is
 * dropped when the selected host changed while it was in flight. A host that answers
 * `method_not_allowed` (older desktop) is not asked again until the host changes.
 */

import type { RemoteId, UsageProvider, UsageSummary } from "../protocol/remote.generated";
import { createStore } from "../stores/createStore";
import type { ReadRpcApi } from "./readRpc";

export interface UsageState {
  readonly hostId: RemoteId | null;
  readonly summary: UsageSummary | null;
  readonly loading: boolean;
  readonly unsupported: boolean;
  readonly failed: boolean;
}

export interface UsageFlow {
  /** State for the currently selected host; another host's cache is never returned. */
  getState(): UsageState;
  subscribe(listener: () => void): () => void;
  refresh(options?: { readonly force?: boolean }): Promise<void>;
  reset(): void;
}

export interface UsageFlowOptions {
  readonly reads: Pick<ReadRpcApi, "getUsageSummary">;
  readonly getHostId: () => RemoteId | null;
  readonly isOnline: () => boolean;
  readonly nowMs?: () => number;
  readonly reuseMs?: number;
}

const EMPTY: UsageState = { hostId: null, summary: null, loading: false, unsupported: false, failed: false };
const DEFAULT_REUSE_MS = 30_000;
const TRANSIENT_REUSE_MS = 10_000;

function mergeCachedExpiredSummary(previous: UsageSummary | null, incoming: UsageSummary): UsageSummary {
  if (!previous) return incoming;
  let changed = false;
  const providers: UsageProvider[] = incoming.providers.map((provider) => {
    if (provider.status !== "expired" || provider.windows.length > 0) return provider;
    const prev = previous.providers.find((item) => item.provider === provider.provider);
    if (!prev || prev.windows.length === 0) return provider;
    changed = true;
    const planType = provider.planType ?? prev.planType;
    const resetCredits = provider.resetCredits ?? prev.resetCredits;
    return {
      ...provider,
      ...(planType ? { planType } : {}),
      windows: prev.windows,
      ...(resetCredits ? { resetCredits } : {})
    };
  });
  return changed ? { ...incoming, providers } : incoming;
}

export function createUsageFlow(options: UsageFlowOptions): UsageFlow {
  const nowMs = options.nowMs ?? Date.now;
  const reuseMs = options.reuseMs ?? DEFAULT_REUSE_MS;
  const store = createStore<UsageState>(EMPTY);
  let receivedAtMs = 0;
  let inFlight: { hostId: RemoteId; promise: Promise<void> } | null = null;

  function scoped(hostId: RemoteId): UsageState {
    const state = store.getState();
    return state.hostId === hostId ? state : { ...EMPTY, hostId };
  }

  async function load(hostId: RemoteId): Promise<void> {
    store.setState(() => ({ ...scoped(hostId), loading: true }));
    const result = await options.reads.getUsageSummary();
    if (store.getState().hostId !== hostId) return;
    if (options.getHostId() !== hostId) {
      store.setState((previous) => ({ ...previous, loading: false }));
      return;
    }
    if (result.ok) {
      receivedAtMs = nowMs();
      store.setState((previous) => ({
        hostId,
        summary: mergeCachedExpiredSummary(previous.hostId === hostId ? previous.summary : null, result.value),
        loading: false,
        unsupported: false,
        failed: false
      }));
    } else if (result.error.code === "method_not_allowed") {
      store.setState(() => ({ ...EMPTY, hostId, unsupported: true }));
    } else {
      store.setState((previous) => ({ ...previous, loading: false, failed: true }));
    }
  }

  return {
    getState() {
      const hostId = options.getHostId();
      return hostId === null ? EMPTY : scoped(hostId);
    },

    subscribe(listener) {
      return store.subscribe(() => listener());
    },

    refresh(refreshOptions) {
      const hostId = options.getHostId();
      if (hostId === null || !options.isOnline()) return Promise.resolve();
      if (inFlight?.hostId === hostId) return inFlight.promise;
      const state = scoped(hostId);
      if (state.unsupported) return Promise.resolve();
      const hasTransientStatus =
        state.summary?.providers.some((p) => p.status === "expired" || p.status === "unavailable") ?? false;
      const effectiveReuseMs = hasTransientStatus ? Math.min(reuseMs, TRANSIENT_REUSE_MS) : reuseMs;
      if (!refreshOptions?.force && state.summary && nowMs() - receivedAtMs < effectiveReuseMs) return Promise.resolve();
      const promise = load(hostId).finally(() => {
        if (inFlight?.promise === promise) inFlight = null;
      });
      inFlight = { hostId, promise };
      return promise;
    },

    reset() {
      inFlight = null;
      receivedAtMs = 0;
      store.setState(() => EMPTY);
    }
  };
}
