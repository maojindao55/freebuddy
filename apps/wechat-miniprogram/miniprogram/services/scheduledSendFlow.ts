/**
 * App-owned state and RPC flow for single-conversation delayed/scheduled message sending.
 *
 * Host-scoped, version-gated (flips `unsupported = true` on `method_not_allowed` and rechecks
 * if `hostStore` reports a newer `appVersion`), and kept in sync with the desktop through
 * `scheduledSend.updated` events plus explicit refresh on chat open/reconnect.
 */

import type {
  RemoteId,
  RemoteScheduledSendItem,
  RemoteScheduledSendTriggerKind,
  RemoteScheduledSendUpdatedEvent
} from "../protocol/remote.generated";
import { createStore } from "../stores/createStore";
import type { HostStore } from "../stores/hostStore";
import type { ReadRpcApi } from "./readRpc";
import type { WriteRpcApi } from "./writeRpc";

export interface ScheduledSendFlowState {
  readonly hostId: RemoteId | null;
  readonly entries: Readonly<Record<RemoteId, RemoteScheduledSendItem>>;
  readonly busyByConversation: Readonly<Record<RemoteId, boolean>>;
  readonly loadingByConversation: Readonly<Record<RemoteId, boolean>>;
  readonly clockOffsetMs: number;
  readonly unsupported: boolean;
  readonly error: string | null;
}

export type ScheduledSendActionOutcome =
  | { readonly ok: true; readonly item: RemoteScheduledSendItem | null; readonly message?: string }
  | { readonly ok: false; readonly message: string; readonly unsupported?: boolean };

export interface ScheduledSendSetInput {
  readonly conversationId: RemoteId;
  readonly content: string;
  readonly attachmentIds?: readonly RemoteId[];
  readonly triggerKind: RemoteScheduledSendTriggerKind;
  readonly fireAt?: string;
  readonly delayMs?: number;
}

export interface ScheduledSendFlow {
  getState(): ScheduledSendFlowState;
  entry(conversationId: RemoteId): RemoteScheduledSendItem | null;
  nowHostMs(): number;
  subscribe(listener: () => void): () => void;
  refresh(conversationId?: RemoteId): Promise<void>;
  set(input: ScheduledSendSetInput): Promise<ScheduledSendActionOutcome>;
  cancel(conversationId: RemoteId): Promise<ScheduledSendActionOutcome>;
  sendNow(conversationId: RemoteId): Promise<ScheduledSendActionOutcome>;
  onUpdated(event: RemoteScheduledSendUpdatedEvent): void;
  onHostChanged(nextHostId: RemoteId | null): void;
  clearAll(): void;
}

export interface ScheduledSendFlowOptions {
  readonly reads: ReadRpcApi;
  readonly writes: WriteRpcApi;
  readonly getHostId: () => RemoteId | null;
  readonly hostStore: HostStore;
  readonly isOnline: () => boolean;
  readonly nowMs?: () => number;
}

function emptyState(hostId: RemoteId | null): ScheduledSendFlowState {
  return {
    hostId,
    entries: {},
    busyByConversation: {},
    loadingByConversation: {},
    clockOffsetMs: 0,
    unsupported: false,
    error: null
  };
}

export function createScheduledSendFlow(options: ScheduledSendFlowOptions): ScheduledSendFlow {
  const nowMs = options.nowMs ?? (() => Date.now());
  const store = createStore<ScheduledSendFlowState>(emptyState(options.getHostId()));
  let sessionGen = 0;
  let lastUnsupportedAppVersion: string | null = null;

  function patch(next: Partial<ScheduledSendFlowState>): void {
    store.setState((previous) => ({ ...previous, ...next }));
  }

  function updateOffset(serverTime: string | undefined): number {
    if (!serverTime) return store.getState().clockOffsetMs;
    const parsed = Date.parse(serverTime);
    return Number.isFinite(parsed) ? parsed - nowMs() : store.getState().clockOffsetMs;
  }

  function setEntry(conversationId: RemoteId, item: RemoteScheduledSendItem | null, offsetMs?: number): void {
    store.setState((state) => {
      const nextEntries = { ...state.entries };
      if (item) {
        nextEntries[conversationId] = item;
      } else {
        delete nextEntries[conversationId];
      }
      return {
        ...state,
        entries: nextEntries,
        ...(offsetMs !== undefined ? { clockOffsetMs: offsetMs } : {}),
        error: null
      };
    });
  }

  function setBusy(conversationId: RemoteId, busy: boolean): void {
    store.setState((state) => {
      const next = { ...state.busyByConversation };
      if (busy) {
        next[conversationId] = true;
      } else {
        delete next[conversationId];
      }
      return { ...state, busyByConversation: next };
    });
  }

  function setLoading(conversationId: RemoteId, loading: boolean): void {
    store.setState((state) => {
      const next = { ...state.loadingByConversation };
      if (loading) {
        next[conversationId] = true;
      } else {
        delete next[conversationId];
      }
      return { ...state, loadingByConversation: next };
    });
  }

  function markUnsupported(): void {
    lastUnsupportedAppVersion = options.hostStore.getState().host?.appVersion ?? null;
    patch({ unsupported: true, error: null });
  }

  options.hostStore.subscribe(() => {
    const state = store.getState();
    if (!state.unsupported) return;
    const currentVersion = options.hostStore.getState().host?.appVersion ?? null;
    if (currentVersion && currentVersion !== lastUnsupportedAppVersion) {
      lastUnsupportedAppVersion = null;
      patch({ unsupported: false });
    }
  });

  function mapErrorMessage(code: string, fallback: string): string {
    switch (code) {
      case "method_not_allowed":
        return "当前桌面端版本暂不支持定时发送，请升级桌面端";
      case "host_offline":
        return "电脑主机当前离线，无法操作定时发送";
      case "conflict":
        return "当前定时消息正在发送或会话暂不可用";
      case "not_found":
        return "未找到对应的定时消息或会话";
      case "invalid_request":
        return fallback || "定时发送参数无效";
      default:
        return fallback || "操作失败，请稍后重试";
    }
  }

  return {
    getState() {
      return store.getState();
    },

    entry(conversationId) {
      return store.getState().entries[conversationId] ?? null;
    },

    nowHostMs() {
      return nowMs() + store.getState().clockOffsetMs;
    },

    subscribe(listener) {
      return store.subscribe(() => listener());
    },

    async refresh(conversationId) {
      const hostId = options.getHostId();
      if (!hostId || !options.isOnline()) return;
      const state = store.getState();
      if (state.unsupported && state.hostId === hostId) return;
      const startGen = sessionGen;
      if (conversationId !== undefined) {
        setLoading(conversationId, true);
      }
      try {
        const result = await options.reads.listScheduledSends(conversationId);
        if (startGen !== sessionGen || options.getHostId() !== hostId) return;
        if (!result.ok) {
          if (result.error.code === "method_not_allowed") {
            markUnsupported();
            return;
          }
          patch({ error: mapErrorMessage(result.error.code, result.error.message) });
          return;
        }
        const offsetMs = updateOffset(result.value.serverTime);
        store.setState((latestState) => {
          const nextEntries = conversationId !== undefined ? { ...latestState.entries } : {};
          if (conversationId !== undefined) {
            delete nextEntries[conversationId];
          }
          for (const item of result.value.items) {
            nextEntries[item.conversationId] = item;
          }
          return {
            ...latestState,
            hostId,
            entries: nextEntries,
            clockOffsetMs: offsetMs,
            unsupported: false,
            error: null
          };
        });
      } finally {
        if (conversationId !== undefined && startGen === sessionGen && options.getHostId() === hostId) {
          setLoading(conversationId, false);
        }
      }
    },

    async set(input) {
      const hostId = options.getHostId();
      if (!hostId || !options.isOnline()) {
        return { ok: false, message: "当前未连接电脑主机" };
      }
      if (store.getState().unsupported) {
        return { ok: false, message: "当前桌面端版本暂不支持定时发送", unsupported: true };
      }
      if (store.getState().busyByConversation[input.conversationId]) {
        return { ok: false, message: "正在提交定时操作，请稍候" };
      }
      const startGen = sessionGen;
      setBusy(input.conversationId, true);
      try {
        const outcome = await options.writes.setScheduledSend(input);
        if (startGen !== sessionGen || options.getHostId() !== hostId) {
          return { ok: false, message: "连接或主机已变更" };
        }
        if (!outcome.ok) {
          if (outcome.error.code === "method_not_allowed") {
            markUnsupported();
            return {
              ok: false,
              message: mapErrorMessage(outcome.error.code, outcome.error.message),
              unsupported: true
            };
          }
          return {
            ok: false,
            message: outcome.error.unknownOutcome
              ? "结果未知，请下拉刷新核对"
              : mapErrorMessage(outcome.error.code, outcome.error.message)
          };
        }
        const offsetMs = updateOffset(outcome.ack.serverTime);
        setEntry(input.conversationId, outcome.ack.item, offsetMs);
        return { ok: true, item: outcome.ack.item, message: "已设置定时发送" };
      } finally {
        if (startGen === sessionGen && options.getHostId() === hostId) {
          setBusy(input.conversationId, false);
        }
      }
    },

    async cancel(conversationId) {
      const hostId = options.getHostId();
      if (!hostId || !options.isOnline()) {
        return { ok: false, message: "当前未连接电脑主机" };
      }
      if (store.getState().busyByConversation[conversationId]) {
        return { ok: false, message: "正在提交定时操作，请稍候" };
      }
      const existing = store.getState().entries[conversationId];
      const startGen = sessionGen;
      setBusy(conversationId, true);
      try {
        const outcome = await options.writes.cancelScheduledSend({
          conversationId,
          ...(existing ? { taskId: existing.taskId } : {})
        });
        if (startGen !== sessionGen || options.getHostId() !== hostId) {
          return { ok: false, message: "连接或主机已变更" };
        }
        if (!outcome.ok) {
          if (outcome.error.code === "method_not_allowed") {
            markUnsupported();
            return {
              ok: false,
              message: mapErrorMessage(outcome.error.code, outcome.error.message),
              unsupported: true
            };
          }
          return {
            ok: false,
            message: outcome.error.unknownOutcome
              ? "结果未知，请下拉刷新核对"
              : mapErrorMessage(outcome.error.code, outcome.error.message)
          };
        }
        setEntry(conversationId, null);
        return { ok: true, item: null, message: outcome.ack.cancelled ? "已取消定时发送" : "当前无待发送任务" };
      } finally {
        if (startGen === sessionGen && options.getHostId() === hostId) {
          setBusy(conversationId, false);
        }
      }
    },

    async sendNow(conversationId) {
      const hostId = options.getHostId();
      if (!hostId || !options.isOnline()) {
        return { ok: false, message: "当前未连接电脑主机" };
      }
      if (store.getState().busyByConversation[conversationId]) {
        return { ok: false, message: "正在提交定时操作，请稍候" };
      }
      const existing = store.getState().entries[conversationId];
      const startGen = sessionGen;
      setBusy(conversationId, true);
      try {
        const outcome = await options.writes.sendScheduledNow({
          conversationId,
          ...(existing ? { taskId: existing.taskId } : {})
        });
        if (startGen !== sessionGen || options.getHostId() !== hostId) {
          return { ok: false, message: "连接或主机已变更" };
        }
        if (!outcome.ok) {
          if (outcome.error.code === "method_not_allowed") {
            markUnsupported();
            return {
              ok: false,
              message: mapErrorMessage(outcome.error.code, outcome.error.message),
              unsupported: true
            };
          }
          return {
            ok: false,
            message: outcome.error.unknownOutcome
              ? "结果未知，请下拉刷新核对"
              : mapErrorMessage(outcome.error.code, outcome.error.message)
          };
        }
        setEntry(conversationId, outcome.ack.item);
        return {
          ok: true,
          item: outcome.ack.item,
          message: outcome.ack.triggered ? "已触发立即发送" : "当前暂无法发送"
        };
      } finally {
        if (startGen === sessionGen && options.getHostId() === hostId) {
          setBusy(conversationId, false);
        }
      }
    },

    onUpdated(event) {
      if (!event || !event.conversationId) return;
      setEntry(event.conversationId, event.item ?? null);
    },

    onHostChanged(nextHostId) {
      sessionGen += 1;
      lastUnsupportedAppVersion = null;
      store.setState(() => emptyState(nextHostId));
    },

    clearAll() {
      sessionGen += 1;
      lastUnsupportedAppVersion = null;
      store.setState(() => emptyState(null));
    }
  };
}
