import { randomBytes } from "node:crypto";
import { REMOTE_PROTOCOL_VERSION, type AttachmentTransferParams, type AttachmentTransferResult, type RemoteErrorCode, type RemoteFrame, type RpcRequestFrame, type RpcResponseFrame } from "@freebuddy/protocol/remote";
import { getCallerUserId } from "../cli/callerContext.js";
import { subscribeEventBroadcaster } from "../eventBus.js";
import type { RelayClient } from "./relayClient.js";
import { AdminDispatcher } from "./adminDispatcher.js";
import { remoteAttachmentService, type RemoteAttachmentService } from "./attachmentService.js";
import { EventRingBuffer, type RemoteEventInput } from "./eventRingBuffer.js";
import { SnapshotService, type HostStatusSource, type SnapshotRuntimeState } from "./snapshotService.js";
import { truncateUtf8Bytes } from "./streamProjection.js";
import type { DevConversationSendHandler } from "./devConversationSend.js";
import type { TurnWriteDispatcher } from "./turnWriteDispatcher.js";
import { isTurnWriteMethod } from "./turnWriteParams.js";
import { projectRemoteButlerUpdatedEvent } from "./butlerService.js";
import { projectRemoteScheduledSendUpdatedEvent } from "./scheduledSendService.js";

const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const eventNames: Record<string, RemoteEventInput["name"]> = {
  "conversations://changed": "conversation.updated", "messages://changed": "message.updated",
  "tasks://changed": "task.updated", "workflows://changed": "workflow.updated",
  "delegation://finished": "delegation.updated",
  "butler://changed": "butler.updated",
  "scheduledTasks://changed": "scheduledSend.updated",
  "remote-run://started": "run.started",
  "remote-run://stream": "run.stream",
  "remote-run://finished": "run.finished",
  "remote-run://failed": "run.failed",
  "remote-run://stopped": "run.stopped"
};
function mapEvent(channel: string, payload: unknown, snapshots: SnapshotService): RemoteEventInput | undefined {
  const name = eventNames[channel];
  if (!name) return undefined;
  // Do not forward arbitrary internal payloads. Only stable IDs are allowed.
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  if (name === "conversation.updated" && typeof record.conversationId === "string" && REMOTE_ID_RE.test(record.conversationId)) { const item = snapshots.conversation(record.conversationId); return item && REMOTE_ID_RE.test(item.conversationId) ? { name, data: { ...item } } : undefined; }
  if (name === "message.updated" && typeof record.conversationId === "string" && REMOTE_ID_RE.test(record.conversationId)) { const item = snapshots.messages(record.conversationId).at(-1); return item && REMOTE_ID_RE.test(item.messageId) && REMOTE_ID_RE.test(item.conversationId) ? { name, data: { ...item } } : undefined; }
  if (name === "task.updated" && typeof record.taskId === "string" && REMOTE_ID_RE.test(record.taskId)) { const item = snapshots.task(record.taskId); return item && REMOTE_ID_RE.test(item.taskId) ? { name, data: item } : undefined; }
  if (name === "workflow.updated" && typeof record.workflowId === "string" && REMOTE_ID_RE.test(record.workflowId)) { const item = snapshots.workflows().find(x => x.workflowId === record.workflowId); return item && REMOTE_ID_RE.test(item.workflowId) ? { name, data: item } : undefined; }
  if (name === "delegation.updated" && typeof record.delegationId === "string" && REMOTE_ID_RE.test(record.delegationId)) { const item = snapshots.delegation(record.delegationId); return item && REMOTE_ID_RE.test(item.delegationId) ? { name, data: item } : undefined; }
  if (name === "butler.updated") {
    const scope =
      record.scope === "inbox" ||
      record.scope === "dispatch" ||
      record.scope === "memory" ||
      record.scope === "settings"
        ? record.scope
        : "inbox";
    return { name, data: projectRemoteButlerUpdatedEvent(scope) };
  }
  if (
    name === "scheduledSend.updated" &&
    typeof record.conversationId === "string" &&
    REMOTE_ID_RE.test(record.conversationId)
  ) {
    return {
      name,
      data: projectRemoteScheduledSendUpdatedEvent(record.conversationId) as unknown as Record<string, unknown>
    };
  }
  if (
    name === "run.started" ||
    name === "run.stream" ||
    name === "run.finished" ||
    name === "run.failed" ||
    name === "run.stopped"
  ) {
    const callerId = getCallerUserId();
    if (callerId !== undefined && typeof record.ownerId === "string" && record.ownerId !== callerId) {
      return undefined;
    }
    if (
      typeof record.runId !== "string" || !REMOTE_ID_RE.test(record.runId) ||
      typeof record.conversationId !== "string" || !REMOTE_ID_RE.test(record.conversationId)
    ) {
      return undefined;
    }
    if (name === "run.started") {
      return {
        name,
        data: {
          runId: record.runId,
          conversationId: record.conversationId,
          ...(typeof record.agentId === "string" && REMOTE_ID_RE.test(record.agentId) ? { agentId: record.agentId } : {})
        }
      };
    }
    if (name === "run.stream") {
      if (typeof record.index !== "number" || !Number.isInteger(record.index) || record.index < 0 || !record.item || typeof record.item !== "object") {
        return undefined;
      }
      return {
        name,
        data: {
          runId: record.runId,
          conversationId: record.conversationId,
          item: record.item,
          index: record.index
        }
      };
    }
    if (name === "run.failed") {
      const err = record.error && typeof record.error === "object" && !Array.isArray(record.error)
        ? record.error as Record<string, unknown>
        : undefined;
      return {
        name,
        data: {
          runId: record.runId,
          conversationId: record.conversationId,
          error: {
            code: typeof err?.code === "string" ? err.code : "internal_error",
            message: (typeof err?.message === "string" ? truncateUtf8Bytes(err.message, 512).trim() : "") || "Agent run failed.",
            retryable: typeof err?.retryable === "boolean" ? err.retryable : true
          }
        }
      };
    }
    return {
      name,
      data: {
        runId: record.runId,
        conversationId: record.conversationId
      }
    };
  }
  return undefined;
}

/** Explicit opt-in D4 bridge. Call only after the user enables Remote in settings. */
export function attachReadonlyRemoteHost(input: { relay: RelayClient; hostId: string; status: () => HostStatusSource; allowEmptyDatabaseReadOnly?: boolean }): () => void {
  const ring = new EventRingBuffer(input.hostId);
  const snapshots = new SnapshotService(input.status, () => ring.baseSeq());
  const dispatcher = new AdminDispatcher(input.hostId, snapshots, Date.now, { allowEmptyDatabaseReadOnly: input.allowEmptyDatabaseReadOnly });
  const original = (input.relay as any).options?.onFrame;
  // RelayClient options are intentionally private; the public attachment below
  // is installed by constructing RelayClient with this callback in main wiring.
  void original;
  const unsubscribe = subscribeEventBroadcaster((channel, payload) => {
    try {
      dispatcher.runAsLocalOwner(() => {
        const mapped = mapEvent(channel, payload, snapshots); if (!mapped) return;
        for (const frame of ring.publish(mapped)) input.relay.send(frame);
      });
    } catch { /* No enabled local owner means no event data leaves the host. */ }
  });
  return () => unsubscribe();
}

/** Build this before RelayClient and pass `onFrame` to its constructor. */
export function createReadonlyRemoteHost(input: {
  hostId: string;
  status: () => HostStatusSource;
  allowEmptyDatabaseReadOnly?: boolean;
  devConversationSend?: DevConversationSendHandler;
  writeDispatcher?: TurnWriteDispatcher;
  runtimeState?: SnapshotRuntimeState;
  attachmentService?: RemoteAttachmentService;
  attachmentTransfer?: (params: AttachmentTransferParams) => Promise<AttachmentTransferResult>;
}) {
  const ring = new EventRingBuffer(input.hostId);
  const snapshots = new SnapshotService(
    input.status,
    () => ring.baseSeq(),
    Date.now,
    input.runtimeState,
    input.attachmentService ?? remoteAttachmentService
  );
  const dispatcher = new AdminDispatcher(input.hostId, snapshots, Date.now, {
    allowEmptyDatabaseReadOnly: input.allowEmptyDatabaseReadOnly,
    attachmentTransfer: input.attachmentTransfer
  });
  return {
    onFrame: (frame: RemoteFrame, relay: RelayClient) => handleReadonlyRemoteFrame(frame, relay, dispatcher, ring, snapshots, input.devConversationSend, input.writeDispatcher),
    attachEvents: (relay: RelayClient) => {
      const unsubscribe = subscribeEventBroadcaster((channel, payload) => {
        try {
          dispatcher.runAsLocalOwner(() => {
            const mapped = mapEvent(channel, payload, snapshots); if (!mapped) return;
            for (const event of ring.publish(mapped)) relay.send(event);
          });
        } catch { /* No enabled local owner means no event data leaves the host. */ }
      });
      return unsubscribe;
    },
    dispatcher, ring, snapshots
  };
}

export function handleReadonlyRemoteFrame(
  frame: RemoteFrame,
  relay: RelayClient,
  dispatcher: AdminDispatcher,
  ring: EventRingBuffer,
  snapshots: SnapshotService,
  devConversationSend?: DevConversationSendHandler,
  writeDispatcher?: TurnWriteDispatcher
): void {
  if (frame.type === "rpc.request") {
    const request = frame as RpcRequestFrame;
    const publish = (event: RemoteEventInput) => {
      for (const published of ring.publish(event)) relay.send(published);
    };
    if (writeDispatcher && isTurnWriteMethod(request.payload.method)) {
      void writeDispatcher(request, publish)
        .then(result => relay.send(writeResponse(request, result.ok
          ? { ok: true, result: result.value }
          : { ok: false, error: result.error })))
        .catch(() => relay.send(writeResponse(request, {
          ok: false,
          error: { code: "internal_error", message: "Write action did not complete", retryable: false }
        })));
      return;
    }
    if (request.payload.method === "conversation.send" && devConversationSend) {
      void devConversationSend(request, publish)
        .then(result => relay.send(writeResponse(request, result.ok
          ? { ok: true, result: result.value }
          : { ok: false, error: result.error })))
        .catch(() => relay.send(writeResponse(request, {
          ok: false,
          error: { code: "internal_error", message: "Write action did not complete", retryable: false }
        })));
      return;
    }
    void dispatcher.dispatch(frame).then(response => { if (response) relay.send(response); });
    return;
  }
  if (frame.type === "resume") {
    try {
      dispatcher.runAsLocalOwner(() => {
        const events = ring.resume(frame.payload.resumeFrom);
        if (events) { for (const event of events) relay.send(event); return; }
        relay.send({ v: 1, type: "snapshot", id: `msg_snapshot_${Date.now()}`, hostId: frame.hostId, sentAt: new Date().toISOString(), seq: ring.baseSeq(), payload: snapshots.snapshot() });
      });
    } catch { /* Resume is one-way; suppress data when local owner access is unavailable. */ }
  }
}

function writeResponse(
  request: RpcRequestFrame,
  result:
    | { ok: true; result: unknown }
    | { ok: false; error: { code: RemoteErrorCode; message: string; retryable: boolean } }
): RpcResponseFrame {
  return {
    v: REMOTE_PROTOCOL_VERSION,
    type: "rpc.response",
    id: `msg_${randomBytes(12).toString("base64url")}`,
    hostId: request.hostId,
    sentAt: new Date().toISOString(),
    payload: { requestId: request.id, ...result }
  } as RpcResponseFrame;
}
