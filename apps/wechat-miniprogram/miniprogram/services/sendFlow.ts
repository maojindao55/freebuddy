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

import {
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type RemoteErrorCode,
  type RemoteId
} from "../protocol/remote.generated";
import type { PickedLocalFile } from "../platform/wechatApi";
import type { AttachmentClient } from "./attachmentClient";
import type { ConversationSendReceipt, WriteRpcApi } from "./writeRpc";

export type SendPhase = "draft" | "sending" | "submitted" | "error" | "unknown";

export interface DraftAttachmentItem {
  readonly localId: string;
  readonly name: string;
  readonly size: number;
  readonly mimeType?: string;
  readonly localPath: string;
  readonly status: "uploading" | "ready" | "error";
  readonly attachment?: MessageAttachment;
  readonly errorMessage?: string;
}

export interface SendState {
  readonly conversationId: RemoteId;
  readonly phase: SendPhase;
  /** Kept on error/unknown so the operator can retry explicitly; cleared on success. */
  readonly draft: string;
  readonly attachments: readonly DraftAttachmentItem[];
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
  attachments(conversationId: RemoteId): readonly DraftAttachmentItem[];
  /** Typing a draft never overwrites an in-flight or unknown send. */
  setDraft(conversationId: RemoteId, text: string): void;
  /** Clears draft text and staged attachments after scheduling a message (no-op when locked). */
  clearDraft(conversationId: RemoteId): void;
  addAttachments(conversationId: RemoteId, files: readonly PickedLocalFile[]): Promise<void>;
  removeAttachment(conversationId: RemoteId, localId: string): void;
  retryAttachment(conversationId: RemoteId, localId: string): Promise<void>;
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
  readonly attachments?: AttachmentClient;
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
  let localAttSeq = 1;
  let sessionGen = 0;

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
      attachments: [],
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

  function updateAttachmentItem(
    conversationId: RemoteId,
    localId: string,
    startGen: number,
    hostId: RemoteId,
    patch: Partial<DraftAttachmentItem>
  ): void {
    if (startGen !== sessionGen || options.getHostId() !== hostId) return;
    const latest = entries.get(conversationId);
    if (!latest || isLocked(latest)) return;
    const idx = latest.attachments.findIndex((item) => item.localId === localId);
    if (idx === -1) return;
    const updated = latest.attachments.map((item, i) => (i === idx ? { ...item, ...patch } : item));
    put(conversationId, { ...latest, attachments: updated });
  }

  async function performUpload(
    conversationId: RemoteId,
    localId: string,
    file: PickedLocalFile,
    hostId: RemoteId,
    startGen: number
  ): Promise<void> {
    if (!options.attachments) {
      updateAttachmentItem(conversationId, localId, startGen, hostId, {
        status: "error",
        errorMessage: "当前会话未配置附件上传"
      });
      return;
    }
    const outcome = await options.attachments.upload({ hostId, file });
    if (outcome.ok) {
      updateAttachmentItem(conversationId, localId, startGen, hostId, {
        status: "ready",
        attachment: outcome.attachment,
        errorMessage: undefined
      });
    } else {
      updateAttachmentItem(conversationId, localId, startGen, hostId, {
        status: "error",
        errorMessage: outcome.message
      });
    }
  }

  return {
    state(conversationId) {
      return entries.get(conversationId) ?? null;
    },

    draft(conversationId) {
      return entries.get(conversationId)?.draft ?? "";
    },

    attachments(conversationId) {
      return entries.get(conversationId)?.attachments ?? [];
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

    clearDraft(conversationId) {
      const current = entries.get(conversationId);
      if (!current || isLocked(current)) {
        return;
      }
      put(conversationId, null);
    },

    async addAttachments(conversationId, files) {
      const current = entries.get(conversationId);
      if (isLocked(current) || files.length === 0) return;
      const hostId = options.getHostId();
      if (hostId === null) return;

      const existing = current?.attachments ?? [];
      const remaining = Math.max(0, MAX_MESSAGE_ATTACHMENTS - existing.length);
      const selected = files.slice(0, remaining);
      if (selected.length === 0) return;

      const startGen = sessionGen;
      const newItems: DraftAttachmentItem[] = selected.map((file) => ({
        localId: `draft_att_${localAttSeq++}`,
        name: file.name,
        size: file.size,
        ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        localPath: file.path,
        status: "uploading"
      }));
      put(conversationId, {
        ...(current ?? blank(conversationId, "", "draft")),
        phase: "draft",
        attachments: [...existing, ...newItems]
      });

      await Promise.all(
        selected.map((file, idx) => performUpload(conversationId, newItems[idx].localId, file, hostId, startGen))
      );
    },

    removeAttachment(conversationId, localId) {
      const current = entries.get(conversationId);
      if (!current || isLocked(current)) return;
      const filtered = current.attachments.filter((item) => item.localId !== localId);
      if (filtered.length === current.attachments.length) return;
      put(conversationId, { ...current, phase: "draft", attachments: filtered });
    },

    async retryAttachment(conversationId, localId) {
      const current = entries.get(conversationId);
      if (!current || isLocked(current)) return;
      const target = current.attachments.find((item) => item.localId === localId);
      if (!target || target.status !== "error") return;
      const hostId = options.getHostId();
      if (hostId === null) return;
      const startGen = sessionGen;
      put(conversationId, {
        ...current,
        phase: "draft",
        attachments: current.attachments.map((item) =>
          item.localId === localId ? { ...item, status: "uploading", errorMessage: undefined } : item
        )
      });
      await performUpload(
        conversationId,
        localId,
        {
          path: target.localPath,
          name: target.name,
          size: target.size,
          ...(target.mimeType ? { mimeType: target.mimeType } : {})
        },
        hostId,
        startGen
      );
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
      const draftAttachments = current?.attachments ?? [];
      if (draftAttachments.some((item) => item.status === "uploading")) {
        return { started: false, reason: "附件正在上传，请稍候" };
      }
      if (draftAttachments.some((item) => item.status === "error")) {
        return { started: false, reason: "有附件上传失败，请重试或移除后再发送" };
      }
      const readyAttachmentIds = draftAttachments
        .map((item) => item.attachment?.attachmentId)
        .filter((id): id is RemoteId => typeof id === "string" && id.length > 0);
      if (typeof text !== "string" || (text.trim().length === 0 && readyAttachmentIds.length === 0)) {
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
        attachments: draftAttachments,
        hostId,
        previousRunId: options.getLatestRunId(conversationId)
      };
      put(conversationId, inFlight);

      const outcome = await options.writes.sendText({
        conversationId,
        content: text,
        ...(readyAttachmentIds.length > 0 ? { attachmentIds: readyAttachmentIds } : {})
      });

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
          attachments: [],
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
      sessionGen += 1;
      if (entries.size === 0) {
        return;
      }
      entries.clear();
      publish();
    },

    onSessionEnded() {
      sessionGen += 1;
      if (entries.size === 0) {
        return;
      }
      entries.clear();
      publish();
    }
  };
}
