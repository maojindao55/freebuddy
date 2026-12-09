import type { Database } from "better-sqlite3";
import type { RemoteErrorCode, RpcRequestFrame } from "@freebuddy/protocol/remote";
import { getDb } from "../cli/db.js";
import { broadcastEvent } from "../eventBus.js";
import { createRemoteWriteGuard, type RemoteWriteGuardError, type RemoteWriteGuardResult } from "./writeRequestGuard.js";
import type { RemoteTurnCoordinator, RemoteTurnEventSink, RemoteTurnResult } from "./turnCoordinator.js";
import type { RemoteEventInput } from "./eventRingBuffer.js";

/** Stable local identity for the single administrator in the isolated DEV Relay profile. */
export const DEV_REMOTE_ADMIN_ID = "remote-dev-single-admin-v1";

export type DevConversationSendHandler = (
  request: RpcRequestFrame,
  publish: (event: RemoteEventInput) => void
) => Promise<RemoteWriteGuardResult<RemoteTurnResult>>;

type StartOutcome =
  | { ok: true; value: RemoteTurnResult }
  | { ok: false; error: RemoteWriteGuardError };

function mappedStartError(error: unknown): RemoteWriteGuardError {
  const code = error instanceof Error ? error.message : "";
  let mapped: RemoteErrorCode;
  let message: string;
  switch (code) {
    case "invalid_request": mapped = "invalid_request"; message = "Message request is invalid"; break;
    case "owner_unavailable": mapped = "forbidden"; message = "Local owner administrator is unavailable"; break;
    case "conversation_not_found":
    case "project_not_found": mapped = "not_found"; message = "Conversation was not found"; break;
    case "attachment_not_found": mapped = "not_found"; message = "Attachment was not found"; break;
    case "conversation_busy": mapped = "conflict"; message = "Conversation already has an active run"; break;
    case "conversation_type_unsupported":
    case "agent_unavailable": mapped = "conflict"; message = "Conversation cannot be run with its current local configuration"; break;
    default: mapped = "internal_error"; message = "Message could not be started";
  }
  return { code: mapped, message, retryable: false };
}

/**
 * Creates the only remote write handler used by the isolated local DEV path.
 * Authenticated identity is fixed by that one-admin Relay profile and never
 * taken from frame fields. The durable guard reserves before the turn starts.
 */
export function createDevConversationSendHandler(input: {
  database?: Database;
  hostId: string;
  coordinator: RemoteTurnCoordinator;
  notifyMessagesChanged?: (conversationId: string) => void;
}): DevConversationSendHandler {
  const guard = createRemoteWriteGuard({
    database: input.database ?? getDb(),
    hostId: input.hostId,
    authenticatedAdminId: DEV_REMOTE_ADMIN_ID
  });
  const notifyMessagesChanged = input.notifyMessagesChanged ?? ((conversationId: string) => {
    broadcastEvent("messages://changed", { conversationId });
  });

  return async (request, publish) => {
    const guarded = await guard.execute<StartOutcome>(request, validated => {
      // The guard currently serves more than one v1 write method. This DEV
      // vertical slice deliberately narrows its only handler to conversation.send.
      if (validated.payload.method !== "conversation.send") {
        return { ok: false, error: { code: "method_not_allowed", message: "This DEV host permits conversation.send only", retryable: false } };
      }
      const { conversationId, content, attachmentIds } = validated.payload.params as {
        conversationId: string;
        content: string;
        attachmentIds?: string[];
      };
      let result: RemoteTurnResult | undefined;
      let terminal: "run.finished" | "run.failed" | undefined;
      let sawError = false;
      let terminalPublished = false;
      const publishTerminal = () => {
        if (!result || !terminal || terminalPublished) return;
        terminalPublished = true;
        try {
          publish(terminal === "run.finished"
            ? { name: "run.finished", data: { runId: result.runId, conversationId: result.conversationId } }
            : { name: "run.failed", data: {
                runId: result.runId,
                conversationId: result.conversationId,
                error: { code: "internal_error", message: "Agent run failed.", retryable: true }
              } });
        } catch { /* A disconnected remote client cannot stop a host-owned run. */ }
      };

      try {
        const onEvent: RemoteTurnEventSink = event => {
          if (event.type === "done") {
            terminal = event.exitCode === 0 && !sawError ? "run.finished" : "run.failed";
            publishTerminal();
            return;
          }
          if (event.type === "error") sawError = true;
          // Coordinator persists stream items before invoking its event sink.
          // SnapshotService then emits only its bounded, redacted MessageSummary.
          try { notifyMessagesChanged(conversationId); }
          catch { /* Event fan-out must not affect the running turn. */ }
        };
        result = attachmentIds !== undefined
          ? input.coordinator.start(conversationId, content, onEvent, attachmentIds)
          : input.coordinator.start(conversationId, content, onEvent);
        publishTerminal();
        return { ok: true, value: result };
      } catch (error) {
        return { ok: false, error: mappedStartError(error) };
      }
    });

    if (!guarded.ok) return guarded;
    return guarded.value;
  };
}
