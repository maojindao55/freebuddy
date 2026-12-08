/**
 * App-owned per-conversation `conversation.digest` cache.
 *
 * Keeps at most 24 conversations (LRU), deduplicates concurrent reads per `(hostId, conversationId)`,
 * drops stale results when the selected host changes, and marks older desktop hosts returning
 * `method_not_allowed` as unsupported so the chat page stays completely silent.
 */

import type { ConversationDigestSummary, RemoteId } from "../protocol/remote.generated";
import { createStore } from "../stores/createStore";
import type { ReadRpcApi } from "./readRpc";

export const MAX_CACHED_DIGESTS = 24;
const DEFAULT_REUSE_MS = 15_000;

export interface DigestEntry {
  readonly hostId: RemoteId | null;
  readonly conversationId: RemoteId;
  readonly digest: ConversationDigestSummary | null;
  readonly loading: boolean;
  readonly unsupported: boolean;
  readonly failed: boolean;
}

interface CachedDigestRecord {
  readonly digest: ConversationDigestSummary | null;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly receivedAtMs: number;
}

interface DigestStoreState {
  readonly hostId: RemoteId | null;
  readonly unsupported: boolean;
  readonly entries: Readonly<Record<RemoteId, CachedDigestRecord>>;
  readonly order: readonly RemoteId[];
}

export interface DigestFlow {
  getState(conversationId: RemoteId): DigestEntry;
  subscribe(listener: () => void): () => void;
  refresh(conversationId: RemoteId, options?: { readonly force?: boolean }): Promise<void>;
  reset(): void;
}

export interface DigestFlowOptions {
  readonly reads: Pick<ReadRpcApi, "getConversationDigest">;
  readonly getHostId: () => RemoteId | null;
  readonly isOnline: () => boolean;
  readonly nowMs?: () => number;
  readonly reuseMs?: number;
}

const EMPTY_STORE: DigestStoreState = {
  hostId: null,
  unsupported: false,
  entries: {},
  order: []
};

function emptyEntry(hostId: RemoteId | null, conversationId: RemoteId, unsupported = false): DigestEntry {
  return {
    hostId,
    conversationId,
    digest: null,
    loading: false,
    unsupported,
    failed: false
  };
}

export function createDigestFlow(options: DigestFlowOptions): DigestFlow {
  const nowMs = options.nowMs ?? Date.now;
  const reuseMs = options.reuseMs ?? DEFAULT_REUSE_MS;
  const store = createStore<DigestStoreState>(EMPTY_STORE);
  const inFlight = new Map<RemoteId, { hostId: RemoteId; promise: Promise<void> }>();
  let epoch = 0;

  function scopedStore(hostId: RemoteId): DigestStoreState {
    const state = store.getState();
    return state.hostId === hostId ? state : { ...EMPTY_STORE, hostId };
  }

  function touchOrder(order: readonly RemoteId[], conversationId: RemoteId): readonly RemoteId[] {
    return [conversationId, ...order.filter((id) => id !== conversationId)].slice(0, MAX_CACHED_DIGESTS);
  }

  function upsertEntry(
    hostId: RemoteId,
    conversationId: RemoteId,
    updater: (prev: CachedDigestRecord | undefined) => CachedDigestRecord
  ): void {
    store.setState((raw) => {
      const base = raw.hostId === hostId ? raw : { ...EMPTY_STORE, hostId };
      if (base.unsupported) return base;
      const entries: Record<RemoteId, CachedDigestRecord> = {
        ...base.entries,
        [conversationId]: updater(base.entries[conversationId])
      };
      const order = touchOrder(base.order, conversationId);
      for (const existingId of Object.keys(entries)) {
        if (!order.includes(existingId)) {
          delete entries[existingId];
        }
      }
      return { ...base, entries, order };
    });
  }

  async function load(hostId: RemoteId, conversationId: RemoteId, startEpoch: number): Promise<void> {
    upsertEntry(hostId, conversationId, (prev) => ({
      digest: prev?.digest ?? null,
      loading: true,
      failed: prev?.failed ?? false,
      receivedAtMs: prev?.receivedAtMs ?? 0
    }));

    const result = await options.reads.getConversationDigest(conversationId);
    if (startEpoch !== epoch) return;
    if (options.getHostId() !== hostId) {
      if (store.getState().hostId === hostId) {
        upsertEntry(hostId, conversationId, (prev) => ({
          digest: prev?.digest ?? null,
          loading: false,
          failed: prev?.failed ?? false,
          receivedAtMs: prev?.receivedAtMs ?? 0
        }));
      }
      return;
    }

    if (result.ok) {
      const receivedAtMs = nowMs();
      upsertEntry(hostId, conversationId, () => ({
        digest: result.value,
        loading: false,
        failed: false,
        receivedAtMs
      }));
    } else if (result.error.code === "method_not_allowed") {
      store.setState(() => ({
        hostId,
        unsupported: true,
        entries: {},
        order: []
      }));
    } else {
      upsertEntry(hostId, conversationId, (prev) => ({
        digest: prev?.digest ?? null,
        loading: false,
        failed: true,
        receivedAtMs: prev?.receivedAtMs ?? 0
      }));
    }
  }

  return {
    getState(conversationId) {
      const hostId = options.getHostId();
      if (hostId === null || !conversationId) {
        return emptyEntry(hostId, conversationId);
      }
      const state = scopedStore(hostId);
      if (state.unsupported) {
        return emptyEntry(hostId, conversationId, true);
      }
      const record = state.entries[conversationId];
      if (!record) {
        return emptyEntry(hostId, conversationId, false);
      }
      return {
        hostId,
        conversationId,
        digest: record.digest,
        loading: record.loading,
        unsupported: false,
        failed: record.failed
      };
    },

    subscribe(listener) {
      return store.subscribe(() => listener());
    },

    refresh(conversationId, refreshOptions) {
      const hostId = options.getHostId();
      if (hostId === null || !conversationId || !options.isOnline()) {
        return Promise.resolve();
      }
      const state = scopedStore(hostId);
      if (state.unsupported) {
        return Promise.resolve();
      }
      const existingFlight = inFlight.get(conversationId);
      if (existingFlight?.hostId === hostId) {
        return existingFlight.promise;
      }
      const existingRecord = state.entries[conversationId];
      if (
        !refreshOptions?.force &&
        existingRecord?.digest &&
        nowMs() - existingRecord.receivedAtMs < reuseMs
      ) {
        return Promise.resolve();
      }
      const startEpoch = epoch;
      const promise = load(hostId, conversationId, startEpoch).finally(() => {
        if (inFlight.get(conversationId)?.promise === promise) {
          inFlight.delete(conversationId);
        }
      });
      inFlight.set(conversationId, { hostId, promise });
      return promise;
    },

    reset() {
      epoch += 1;
      inFlight.clear();
      store.setState(() => EMPTY_STORE);
    }
  };
}
