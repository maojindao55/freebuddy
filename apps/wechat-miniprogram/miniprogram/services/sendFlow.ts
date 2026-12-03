/**
 * App-owned state for the one supported write: a plain-text message to an existing conversation.
 *
 * The state lives on the App, not in a page controller, so leaving and re-opening a chat (or two
 * chat pages for the same conversation) cannot start a second send. One entry per conversation,
 * keyed by `conversationId`, with an explicit phase for every outcome the operator can see:
 *
 * - `draft`: text typed but not yet sent;
 * - `sending`: the RPC is in flight with one minted idempotency key;
 * - `submitted`: the v1 ACK was checked (conversationId/messageId/runId) and read back;
 * - `error`: a definite refusal — the key and draft are kept, the text may be edited and resent;
 * - `unknown`: timeout, disconnect or an unverifiable ACK — the key and draft are kept, no new key
 *   is minted and no resend is allowed until the operator refreshes and checks the message list.
 *
 * Nothing here matches message text to claim a confirmation: only the authoritative ACK and the
 * existing `message.list` readback are used, and both are bound to the host that was selected when
 * the send started. A host switch or sign-out drops this state instead of carrying it over.
 */

import type { RemoteErrorCode, RemoteId } from "../protocol/remote.generated";
import type { ConversationSendReceipt, WriteRpcApi } from "./writeRpc";

export type SendPhase = "draft" | "sending" | "submitted" | "error" | "unknown";

export interface SendState {
  readonly conversationId: RemoteId;
  readonly phase: SendPhase;
  /** Kept on error/unknown so the operator can retry explicitly; cleared on success. */
  readonly draft: string;
  readonly idempotencyKey: string;
  readonly expiresAt: string;
  readonly hostId: RemoteId;
  readonly messageId: RemoteId | null;
  readonly runId: RemoteId | null;
  readonly previousRunId: RemoteId | null;
  readonly errorCode: RemoteErrorCode | null;
  readonly errorMessage: string;
  readonly unknownOutcome: boolean;
}

export interface SendStartOutcome {
  readonly started: boolean;
  readonly reason?: string;
}

export interface SendConfirmOutcome {
  readonly ok: boolean;
  readonly message: string;
}

export interface SendFlow {
  state(conversationId: RemoteId): SendState | null;
  draft(conversationId: RemoteId): string;
  /** Typing a draft never overwrites an in-flight or unknown send. */
  setDraft(conversationId: RemoteId, text: string): void;
  subscribe(listener: () => void): () => void;
  send(conversationId: RemoteId): Promise<SendStartOutcome>;
  /** Refreshes the existing message list; never turns an unknown outcome into a fake success. */
  confirm(conversationId: RemoteId): Promise<SendConfirmOutcome>;
  onTransportLost(): void;
  onHostChanged(previousHostId: RemoteId | null, nextHostId: RemoteId | null): void;
  onSessionEnded(): void;
}

export interface SendFlowOptions {
  readonly writes: WriteRpcApi;
  readonly getHostId: () => RemoteId | null;
  readonly getLatestRunId: (conversationId: RemoteId) => RemoteId | null;
  /** Existing `AdminState.loadMessages` — the readback path, not a new protocol call. */
  readonly loadMessages: (conversationId: RemoteId) => Promise<{ readonly ok: boolean }>;
  /** Bounds drafts/entries so browsing many conversations cannot grow state forever. */
  readonly maxEntries?: number;
}

export const DEFAULT_MAX_SEND_ENTRIES = 16;

export function createSendFlow(options: SendFlowOptions): SendFlow {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_SEND_ENTRIES;
  const entries = new Map<RemoteId, SendState>();
  const listeners = new Set<() => void>();

  function publish(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function put(conversationId: RemoteId, state: SendState | null): void {
    if (state === null) {
      entries.delete(conversationId);
    } else {
      entries.delete(conversationId);
      entries.set(conversationId, state);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) {
          break;
        }
        entries.delete(oldest.value);
      }
    }
    publish();
  }

  function blank(conversationId: RemoteId, draft: string, phase: SendPhase): SendState {
    return {
      conversationId,
      phase,
      draft,
      idempotencyKey: "",
      expiresAt: "",
      hostId: "",
      messageId: null,
      runId: null,
      previousRunId: null,
      errorCode: null,
      errorMessage: "",
      unknownOutcome: false
    };
  }

  function isLocked(state: SendState | undefined): boolean {
    return state !== undefined && (state.phase === "sending" || state.phase === "unknown");
  }

  return {
    state(conversationId) {
      return entries.get(conversationId) ?? null;
    },

    draft(conversationId) {
      return entries.get(conversationId)?.draft ?? "";
    },

    setDraft(conversationId, text) {
      const current = entries.get(conversationId);
      if (isLocked(current)) {
        // The composer is disabled while sending or while the outcome is unknown. Refusing here
        // too means a stray edit cannot turn a pending send into a second key.
        return;
      }
      const value = typeof text === "string" ? text : "";
      put(conversationId, { ...(current ?? blank(conversationId, value, "draft")), draft: value, phase: "draft" });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async send(conversationId) {
      const current = entries.get(conversationId);
      if (isLocked(current)) {
        return { started: false, reason: "上一条发送结果尚未确认，不会重复发送" };
      }
      const text = current?.draft ?? "";
      if (typeof text !== "string" || text.trim().length === 0) {
        return { started: false, reason: "请输入要发送的文本" };
      }
      const hostId = options.getHostId();
      if (hostId === null) {
        return { started: false, reason: "尚未选定主机：服务端没有主机发现接口" };
      }

      // Publish `sending` synchronously: a second tap in the same tick sees a locked entry and
      // cannot mint a second key.
      const inFlight: SendState = {
        ...blank(conversationId, text, "sending"),
        hostId,
        previousRunId: options.getLatestRunId(conversationId)
      };
      put(conversationId, inFlight);

      const outcome = await options.writes.sendText({ conversationId, content: text });

      // A host switch, sign-out or a fresh draft may have superseded this send while it was in
      // flight. Its result must never be applied to a different state/host.
      if (entries.get(conversationId) !== inFlight || options.getHostId() !== hostId) {
        return { started: true, reason: "发送期间主机或会话状态已变化，结果已丢弃" };
      }
      if (outcome.ok) {
        put(conversationId, {
          ...inFlight,
          phase: "submitted",
          draft: "",
          idempotencyKey: outcome.receipt.idempotencyKey,
          expiresAt: outcome.receipt.expiresAt,
          hostId: outcome.receipt.hostId,
          messageId: outcome.ack.messageId,
          runId: outcome.ack.runId
        });
        // Authoritative readback through the existing store; never a text match.
        await options.loadMessages(conversationId);
      } else {
        const unknown = outcome.error.unknownOutcome === true;
        const receipt: ConversationSendReceipt | null = outcome.receipt;
        put(conversationId, {
          ...inFlight,
          phase: unknown ? "unknown" : "error",
          idempotencyKey: receipt?.idempotencyKey ?? "",
          expiresAt: receipt?.expiresAt ?? "",
          hostId: receipt?.hostId ?? inFlight.hostId,
          errorCode: outcome.error.code,
          errorMessage: outcome.error.message,
          unknownOutcome: unknown
        });
      }
      return { started: true };
    },

    async confirm(conversationId) {
      const result = await options.loadMessages(conversationId);
      const current = entries.get(conversationId);
      if (result.ok) {
        return {
          ok: true,
          message:
            current?.phase === "unknown"
              ? "已刷新消息列表，请按服务端 ID 核对；不会自动重发。"
              : "消息列表已刷新。"
        };
      }
      return { ok: false, message: "刷新失败，请稍后重试；原发送请求不会自动重发。" };
    },

    onTransportLost() {
      for (const [conversationId, state] of [...entries]) {
        if (state.phase === "sending") {
          put(conversationId, {
            ...state,
            phase: "unknown",
            errorCode: null,
            errorMessage: "连接已断开，发送结果未知",
            unknownOutcome: true
          });
        }
      }
    },

    onHostChanged(previousHostId, nextHostId) {
      // Caches are host-scoped; a draft or a pending key from another host must not follow the
      // switch. Dropping the whole map is also why a late response cannot bind to the new host.
      void previousHostId;
      void nextHostId;
      if (entries.size === 0) {
        return;
      }
      entries.clear();
      publish();
    },

    onSessionEnded() {
      if (entries.size === 0) {
        return;
      }
      entries.clear();
      publish();
    }
  };
}
