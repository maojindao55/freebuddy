/**
 * Per-conversation message cache.
 *
 * Bounded in two dimensions: messages per thread (the newest window is kept, older ones are
 * reported as `truncated` rather than silently disappearing) and threads per session (least
 * recently used first), so browsing many conversations cannot grow memory forever.
 *
 * Message pages are prepended or replaced according to how they were requested, and duplicates
 * never double-render. `message.created` / `message.updated` events merge by `messageId`, which
 * also means a late page cannot resurrect deleted styling of an already known message.
 *
 * A live event is always newer than a read: `message.updated` replaces unconditionally, while a
 * page only replaces a message it already holds when `createdAt` proves it is strictly newer
 * (which, for an existing message, it never is). So a slow page cannot roll back content a stream
 * already delivered.
 */

import type { AgentPresentation, MessageSummary, RemoteId, MessagePageResult } from "../protocol/remote.generated";
import { createStore, type Store } from "./createStore";
import { compareMessagesByCreation, isNewerTimestamp } from "../utils/order";

export const MAX_MESSAGES_PER_THREAD = 200;
export const MAX_THREADS = 12;

export interface MessageThreadState {
  readonly conversationId: RemoteId;
  readonly items: readonly MessageSummary[];
  readonly conversationAgent?: AgentPresentation;
  readonly messageAgents?: ReadonlyMap<RemoteId, AgentPresentation>;
  readonly cursor: string | null;
  readonly hasMore: boolean;
  readonly fetchSeq: number;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly loadedOlder: boolean;
  readonly error: string | null;
  readonly truncated: boolean;
}

export interface MessageStoreState {
  readonly threads: Readonly<Record<string, MessageThreadState>>;
  /** Most recently used first. Drives thread eviction. */
  readonly order: readonly RemoteId[];
}

export interface MessageStore extends Store<MessageStoreState> {
  thread(conversationId: RemoteId): MessageThreadState;
  beginFetch(conversationId: RemoteId, refresh: boolean): number;
  applyPage(
    conversationId: RemoteId,
    fetchSeq: number,
    page: MessagePageResult,
    refresh: boolean
  ): void;
  fail(conversationId: RemoteId, fetchSeq: number, message: string): void;
  cancelFetch(conversationId: RemoteId, fetchSeq: number): void;
  upsert(message: MessageSummary): void;
  clearThread(conversationId: RemoteId): void;
  /** Drops every thread that is not in `conversationIds`; a snapshot owns the full list. */
  retainOnly(conversationIds: readonly RemoteId[]): void;
  reset(): void;
}

function createThread(conversationId: RemoteId): MessageThreadState {
  return {
    conversationId,
    items: [],
    cursor: null,
    hasMore: false,
    fetchSeq: 0,
    loading: false,
    loaded: false,
    loadedOlder: false,
    error: null,
    truncated: false
  };
}

function initialState(): MessageStoreState {
  return { threads: {}, order: [] };
}

export function createMessageStore(): MessageStore {
  const store = createStore<MessageStoreState>(initialState());

  function touch(conversationId: RemoteId): readonly RemoteId[] {
    const order = [conversationId, ...store.getState().order.filter((id) => id !== conversationId)];
    return order.slice(0, MAX_THREADS);
  }

  function writeThread(conversationId: RemoteId, patch: Partial<MessageThreadState>): void {
    store.setState((previous) => {
      const current = previous.threads[conversationId] ?? createThread(conversationId);
      const threads = { ...previous.threads, [conversationId]: { ...current, ...patch } };
      const order = touch(conversationId);

      const overflow = Object.keys(threads).filter((id) => !order.includes(id));
      for (const id of overflow) {
        delete threads[id];
      }
      return { threads, order };
    });
  }

  return {
    getState: store.getState,
    setState: store.setState,
    subscribe: store.subscribe,

    thread(conversationId) {
      return store.getState().threads[conversationId] ?? createThread(conversationId);
    },

    beginFetch(conversationId, _refresh) {
      const current = store.getState().threads[conversationId] ?? createThread(conversationId);
      const fetchSeq = current.fetchSeq + 1;
      // Preserve existing pagination metadata (`hasMore`/`cursor`) until `applyPage` settles so
      // background refreshes (e.g. on run start/finish) do not flash header controls off and on.
      writeThread(conversationId, {
        fetchSeq,
        loading: true,
        error: null
      });
      return fetchSeq;
    },

    applyPage(conversationId, fetchSeq, page, refresh) {
      const current = store.getState().threads[conversationId] ?? createThread(conversationId);
      if (fetchSeq !== current.fetchSeq) {
        return;
      }
      const incoming = Array.isArray(page.items) ? page.items : [];
      // The host returns each page in (created_at, rowid) order. Take positions from the
      // page even when a live update already supplied a newer copy of the reply.
      const base = refresh ? [] : current.items;
      const cached = new Map(base.map(item => [item.messageId, item]));
      const pageItems = new Map<RemoteId, MessageSummary>();
      for (const candidate of incoming) {
        const id = candidate.messageId;
        const existing = pageItems.get(id) ?? cached.get(id);
        const usePage = !existing || isNewerTimestamp(candidate.createdAt, existing.createdAt) ||
          (existing.content.length === 0 && candidate.content.length > 0) ||
          ((existing.attachments?.length ?? 0) === 0 && (candidate.attachments?.length ?? 0) > 0);
        pageItems.set(id, usePage ? candidate : existing);
      }
      // Prepend older history. When a refresh races with events, insert the page at the
      // first shared message so a cached prompt before the page stays before its reply.
      const firstShared = base.findIndex(item => pageItems.has(item.messageId));
      const merged = base.filter(item => !pageItems.has(item.messageId));
      merged.splice(Math.max(0, firstShared), 0, ...pageItems.values());
      const sorted = merged.sort(compareMessagesByCreation);
      // Keep the newest window: the host pages older history through cursors.
      const windowed = sorted.length > MAX_MESSAGES_PER_THREAD ? sorted.slice(sorted.length - MAX_MESSAGES_PER_THREAD) : sorted;
      const nextCursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
      const incomingAgents = new Map(Object.entries(page.messageAgents ?? {}));
      const messageAgents = new Map<RemoteId, AgentPresentation>();
      for (const message of windowed) {
        const agent = incomingAgents.get(message.messageId) ?? current.messageAgents?.get(message.messageId);
        if (agent) messageAgents.set(message.messageId, agent);
      }

      const truncated = windowed.length < sorted.length;
      writeThread(conversationId, {
        items: windowed,
        ...(page.conversationAgent ? { conversationAgent: page.conversationAgent } : {}),
        ...(messageAgents.size > 0 || current.messageAgents ? { messageAgents } : {}),
        cursor: truncated ? null : nextCursor,
        hasMore: nextCursor !== null && !truncated,
        loading: false,
        loaded: true,
        loadedOlder: !refresh,
        error: null,
        truncated
      });
    },

    fail(conversationId, fetchSeq, message) {
      const current = store.getState().threads[conversationId] ?? createThread(conversationId);
      if (fetchSeq !== current.fetchSeq) {
        return;
      }
      writeThread(conversationId, { loading: false, error: message });
    },

    cancelFetch(conversationId, fetchSeq) {
      const current = store.getState().threads[conversationId];
      if (!current || current.fetchSeq !== fetchSeq || !current.loading) {
        return;
      }
      writeThread(conversationId, { loading: false });
    },

    upsert(message) {
      const current = store.getState().threads[message.conversationId] ?? createThread(message.conversationId);
      const index = current.items.findIndex((item) => item.messageId === message.messageId);
      const merged = index === -1 ? [...current.items, message] : current.items.map((item, i) => (i === index ? message : item));
      const sorted = merged.sort(compareMessagesByCreation);
      const windowed = sorted.length > MAX_MESSAGES_PER_THREAD ? sorted.slice(sorted.length - MAX_MESSAGES_PER_THREAD) : sorted;
      const messageAgents = windowed.length < sorted.length && current.messageAgents
        ? new Map(windowed.flatMap(message => {
            const agent = current.messageAgents?.get(message.messageId);
            return agent ? [[message.messageId, agent] as const] : [];
          }))
        : current.messageAgents;
      writeThread(message.conversationId, {
        items: windowed,
        ...(messageAgents ? { messageAgents } : {}),
        truncated: windowed.length < merged.length
      });
    },

    clearThread(conversationId) {
      store.setState((previous) => {
        if (!previous.threads[conversationId]) {
          return previous;
        }
        const threads = { ...previous.threads };
        delete threads[conversationId];
        return { threads, order: previous.order.filter((id) => id !== conversationId) };
      });
    },

    retainOnly(conversationIds) {
      const keep = new Set(conversationIds);
      store.setState((previous) => {
        const threads: Record<string, MessageThreadState> = {};
        for (const [id, thread] of Object.entries(previous.threads)) {
          if (keep.has(id)) {
            threads[id] = thread;
          }
        }
        if (Object.keys(threads).length === Object.keys(previous.threads).length) {
          return previous;
        }
        return { threads, order: previous.order.filter((id) => keep.has(id)) };
      });
    },

    reset() {
      store.setState(() => initialState());
    }
  };
}

let singleton: MessageStore | null = null;

export function getMessageStore(): MessageStore {
  if (!singleton) {
    singleton = createMessageStore();
  }
  return singleton;
}

export function resetMessageStore(): void {
  singleton = null;
}
