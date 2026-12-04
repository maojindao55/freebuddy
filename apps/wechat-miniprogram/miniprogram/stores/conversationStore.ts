/**
 * Conversation list cache with bounded cursor pagination.
 *
 * Rules that matter:
 * - items are capped (`MAX_CONVERSATION_ITEMS`); the list cannot grow without bound during a
 *   long session, and exceeding the cap is visible through `truncated`;
 * - every fetch carries a monotonically increasing `fetchSeq`; a page that arrives after a newer
 *   fetch started is **dropped**, so tapping "load more" twice cannot interleave pages;
 * - individual entities merge through `updatedAt`, so an old page can never overwrite a newer
 *   `conversation.updated` event that arrived while the request was in flight.
 */

import type {
  AgentPresentation,
  ConversationPageResult,
  ConversationSummary,
  ConversationUnreadInfo,
  ConversationUnreadKind,
  RemoteId,
  RemoteTimestamp
} from "../protocol/remote.generated";
import { capTail, createStore, type Store } from "./createStore";
import { compareConversationsByActivity, isNewerTimestamp } from "../utils/order";

export const MAX_CONVERSATION_ITEMS = 200;

export interface ConversationListState {
  readonly items: readonly ConversationSummary[];
  readonly conversationAgents?: Readonly<Record<RemoteId, AgentPresentation>>;
  readonly unreadConversations?: Readonly<Record<RemoteId, ConversationUnreadInfo>>;
  readonly cursor: string | null;
  readonly hasMore: boolean;
  readonly fetchSeq: number;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly loaded: boolean;
  /** Redacted, user-facing error text for the last failed fetch. */
  readonly error: string | null;
  readonly truncated: boolean;
}

export interface ConversationStore extends Store<ConversationListState> {
  beginFetch(refresh: boolean): number;
  applyPage(fetchSeq: number, page: ConversationPageResult, refresh: boolean): void;
  fail(fetchSeq: number, message: string): void;
  cancelFetch(fetchSeq: number): void;
  upsert(summary: ConversationSummary): void;
  mergeItems(
    items: readonly ConversationSummary[],
    conversationAgents?: Readonly<Record<RemoteId, AgentPresentation>>,
    unreadConversations?: Readonly<Record<RemoteId, ConversationUnreadInfo>>
  ): void;
  markUnread(conversationId: RemoteId, kind: ConversationUnreadKind, at: RemoteTimestamp): void;
  markRead(conversationId: RemoteId, readAt?: RemoteTimestamp): void;
  markManyRead(conversationIds: readonly RemoteId[]): void;
  setViewingConversation(conversationId: RemoteId, viewing: boolean): void;
  remove(conversationId: RemoteId): void;
  replaceFromSnapshot(items: readonly ConversationSummary[]): void;
  reset(): void;
}

function retainConversationAgents(
  items: readonly ConversationSummary[],
  existing?: Readonly<Record<RemoteId, AgentPresentation>>,
  incoming?: Readonly<Record<RemoteId, AgentPresentation>>
): Readonly<Record<RemoteId, AgentPresentation>> {
  const merged = { ...(existing ?? {}), ...(incoming ?? {}) };
  const result: Record<RemoteId, AgentPresentation> = {};
  for (const item of items) {
    if (Object.prototype.hasOwnProperty.call(merged, item.conversationId)) {
      result[item.conversationId] = merged[item.conversationId];
    }
  }
  return result;
}

function parseTimestampMs(value?: string): number {
  if (typeof value !== "string" || value.length === 0) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function retainUnreadConversations(
  items: readonly ConversationSummary[],
  existing: Readonly<Record<RemoteId, ConversationUnreadInfo>> | undefined,
  incoming: Readonly<Record<RemoteId, ConversationUnreadInfo>> | undefined,
  viewingConversationId: RemoteId | null,
  readUpToMsById: ReadonlyMap<RemoteId, number>,
  authoritativeIds?: ReadonlySet<RemoteId>
): Readonly<Record<RemoteId, ConversationUnreadInfo>> {
  const merged: Record<RemoteId, ConversationUnreadInfo> = { ...(existing ?? {}) };
  if (incoming !== undefined) {
    if (authoritativeIds !== undefined) {
      for (const id of authoritativeIds) {
        if (!Object.prototype.hasOwnProperty.call(incoming, id)) {
          delete merged[id];
        }
      }
    }
    for (const [conversationId, info] of Object.entries(incoming)) {
      if (conversationId === viewingConversationId) {
        continue;
      }
      const incomingMs = parseTimestampMs(info.at);
      const readWatermark = readUpToMsById.get(conversationId);
      if (readWatermark !== undefined && incomingMs > 0 && incomingMs <= readWatermark) {
        continue;
      }
      const prev = merged[conversationId];
      if (!prev || parseTimestampMs(info.at) >= parseTimestampMs(prev.at) || info.kind !== "message") {
        merged[conversationId] = info;
      }
    }
  }
  const result: Record<RemoteId, ConversationUnreadInfo> = {};
  for (const item of items) {
    if (item.conversationId === viewingConversationId) continue;
    if (Object.prototype.hasOwnProperty.call(merged, item.conversationId)) {
      result[item.conversationId] = merged[item.conversationId];
    }
  }
  return result;
}

function initialState(): ConversationListState {
  return {
    items: [],
    conversationAgents: {},
    unreadConversations: {},
    cursor: null,
    hasMore: false,
    fetchSeq: 0,
    loading: false,
    refreshing: false,
    loaded: false,
    error: null,
    truncated: false
  };
}

export function createConversationStore(): ConversationStore {
  const store = createStore<ConversationListState>(initialState());
  let viewingConversationId: RemoteId | null = null;
  const readUpToMsById = new Map<RemoteId, number>();

  function recordReadWatermark(conversationId: RemoteId, readAt?: RemoteTimestamp): void {
    const state = store.getState();
    const conv = state.items.find((item) => item.conversationId === conversationId);
    const currentUnread = state.unreadConversations?.[conversationId];
    const watermark = Math.max(
      Date.now(),
      readUpToMsById.get(conversationId) ?? 0,
      parseTimestampMs(readAt),
      parseTimestampMs(currentUnread?.at),
      parseTimestampMs(conv?.lastMessageAt),
      parseTimestampMs(conv?.updatedAt)
    );
    readUpToMsById.set(conversationId, watermark);
  }

  function markRead(conversationIds: readonly RemoteId[], readAt?: RemoteTimestamp): void {
    for (const id of conversationIds) {
      recordReadWatermark(id, readAt);
    }
    store.setState((previous) => {
      const unread = previous.unreadConversations;
      if (!unread || !conversationIds.some((id) => Object.prototype.hasOwnProperty.call(unread, id))) {
        return previous;
      }
      const nextUnread = { ...unread };
      for (const id of conversationIds) {
        delete nextUnread[id];
      }
      return { ...previous, unreadConversations: nextUnread };
    });
  }

  return {
    getState: store.getState,
    setState: store.setState,
    subscribe: store.subscribe,

    beginFetch(refresh) {
      const fetchSeq = store.getState().fetchSeq + 1;
      store.setState((previous) => ({
        ...previous,
        fetchSeq,
        loading: true,
        refreshing: refresh,
        error: null
      }));
      return fetchSeq;
    },

    applyPage(fetchSeq, page, refresh) {
      const state = store.getState();
      if (fetchSeq !== state.fetchSeq) {
        // A newer fetch already started: this page is stale by definition.
        return;
      }
      const baseItems = refresh ? [] : state.items;
      const incoming = Array.isArray(page.items) ? page.items : [];
      const merged = [...baseItems];

      for (const candidate of incoming) {
        const index = merged.findIndex((item) => item.conversationId === candidate.conversationId);
        if (index === -1) {
          merged.push(candidate);
          continue;
        }
        if (isNewerTimestamp(candidate.updatedAt, merged[index].updatedAt)) {
          merged[index] = candidate;
        }
      }

      merged.sort(compareConversationsByActivity);
      const nextCursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
      const capped = capTail(merged, MAX_CONVERSATION_ITEMS);

      const incomingIds = new Set(incoming.map((item) => item.conversationId));

      store.setState((previous) => ({
        ...previous,
        items: capped,
        conversationAgents: retainConversationAgents(
          capped,
          previous.conversationAgents,
          page.conversationAgents
        ),
        unreadConversations: retainUnreadConversations(
          capped,
          previous.unreadConversations,
          page.unreadConversations,
          viewingConversationId,
          readUpToMsById,
          incomingIds
        ),
        cursor: nextCursor,
        hasMore: nextCursor !== null,
        loading: false,
        refreshing: false,
        loaded: true,
        error: null,
        truncated: capped.length < merged.length
      }));
    },

    fail(fetchSeq, message) {
      if (fetchSeq !== store.getState().fetchSeq) {
        return;
      }
      store.setState((previous) => ({
        ...previous,
        loading: false,
        refreshing: false,
        error: message
      }));
    },

    cancelFetch(fetchSeq) {
      const state = store.getState();
      if (state.fetchSeq !== fetchSeq || !state.loading) {
        return;
      }
      store.setState((previous) => ({
        ...previous,
        loading: false,
        refreshing: false
      }));
    },

    upsert(summary) {
      store.setState((previous) => {
        const index = previous.items.findIndex((item) => item.conversationId === summary.conversationId);
        let merged: ConversationSummary[];
        if (index === -1) {
          merged = [summary, ...previous.items];
        } else {
          if (!isNewerTimestamp(summary.updatedAt, previous.items[index].updatedAt)) {
            return previous;
          }
          merged = [...previous.items];
          merged[index] = summary;
        }
        merged.sort(compareConversationsByActivity);
        const capped = capTail(merged, MAX_CONVERSATION_ITEMS);
        return {
          ...previous,
          items: capped,
          conversationAgents: retainConversationAgents(capped, previous.conversationAgents),
          unreadConversations: retainUnreadConversations(
            capped,
            previous.unreadConversations,
            undefined,
            viewingConversationId,
            readUpToMsById
          ),
          truncated: previous.truncated || capped.length < merged.length
        };
      });
    },

    mergeItems(incoming, incomingAgents, incomingUnread) {
      const hasItems = Array.isArray(incoming) && incoming.length > 0;
      const hasAgents = incomingAgents !== undefined && Object.keys(incomingAgents).length > 0;
      const hasUnread = incomingUnread !== undefined;
      if (!hasItems && !hasAgents && !hasUnread) {
        return;
      }
      const incomingIds = hasItems ? new Set(incoming.map((item) => item.conversationId)) : undefined;
      store.setState((previous) => {
        const merged = [...previous.items];
        let itemsChanged = false;
        if (hasItems) {
          for (const candidate of incoming) {
            const index = merged.findIndex((item) => item.conversationId === candidate.conversationId);
            if (index === -1) {
              merged.push(candidate);
              itemsChanged = true;
              continue;
            }
            if (isNewerTimestamp(candidate.updatedAt, merged[index].updatedAt)) {
              merged[index] = candidate;
              itemsChanged = true;
            }
          }
        }
        if (!itemsChanged && !hasAgents && !hasUnread) {
          return previous;
        }
        if (itemsChanged) {
          merged.sort(compareConversationsByActivity);
        }
        const capped = capTail(merged, MAX_CONVERSATION_ITEMS);
        return {
          ...previous,
          items: capped,
          conversationAgents: retainConversationAgents(
            capped,
            previous.conversationAgents,
            incomingAgents
          ),
          unreadConversations: retainUnreadConversations(
            capped,
            previous.unreadConversations,
            incomingUnread,
            viewingConversationId,
            readUpToMsById,
            incomingIds
          ),
          truncated: previous.truncated || capped.length < merged.length
        };
      });
    },

    markUnread(conversationId, kind, at) {
      if (viewingConversationId === conversationId) {
        recordReadWatermark(conversationId, at);
        return;
      }
      store.setState((previous) => {
        const existing = previous.unreadConversations?.[conversationId];
        if (
          existing !== undefined &&
          kind === "message" &&
          (existing.kind === "success" || existing.kind === "failure") &&
          parseTimestampMs(at) <= parseTimestampMs(existing.at)
        ) {
          return previous;
        }
        return {
          ...previous,
          unreadConversations: {
            ...(previous.unreadConversations ?? {}),
            [conversationId]: { kind, at }
          }
        };
      });
    },

    markRead(conversationId, readAt) {
      markRead([conversationId], readAt);
    },

    markManyRead: markRead,

    setViewingConversation(conversationId, viewing) {
      if (viewing) {
        viewingConversationId = conversationId;
        recordReadWatermark(conversationId);
        store.setState((previous) => {
          if (!previous.unreadConversations || !Object.prototype.hasOwnProperty.call(previous.unreadConversations, conversationId)) {
            return previous;
          }
          const nextUnread = { ...previous.unreadConversations };
          delete nextUnread[conversationId];
          return {
            ...previous,
            unreadConversations: nextUnread
          };
        });
      } else if (viewingConversationId === conversationId) {
        recordReadWatermark(conversationId);
        viewingConversationId = null;
      }
    },

    remove(conversationId) {
      readUpToMsById.delete(conversationId);
      store.setState((previous) => {
        const items = previous.items.filter((item) => item.conversationId !== conversationId);
        return {
          ...previous,
          items,
          conversationAgents: retainConversationAgents(items, previous.conversationAgents),
          unreadConversations: retainUnreadConversations(
            items,
            previous.unreadConversations,
            undefined,
            viewingConversationId,
            readUpToMsById
          )
        };
      });
    },

    replaceFromSnapshot(items) {
      const sorted = [...items].sort(compareConversationsByActivity);
      const capped = capTail(sorted, MAX_CONVERSATION_ITEMS);
      store.setState((previous) => ({
        ...previous,
        items: capped,
        conversationAgents: retainConversationAgents(capped, previous.conversationAgents),
        unreadConversations: retainUnreadConversations(
          capped,
          previous.unreadConversations,
          undefined,
          viewingConversationId,
          readUpToMsById
        ),
        cursor: null,
        hasMore: false,
        loading: false,
        refreshing: false,
        loaded: true,
        error: null,
        truncated: capped.length < sorted.length
      }));
    },

    reset() {
      viewingConversationId = null;
      readUpToMsById.clear();
      store.setState(() => initialState());
    }
  };
}

let singleton: ConversationStore | null = null;

export function getConversationStore(): ConversationStore {
  if (!singleton) {
    singleton = createConversationStore();
  }
  return singleton;
}

export function resetConversationStore(): void {
  singleton = null;
}
