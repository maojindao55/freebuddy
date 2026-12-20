/**
 * Applies authoritative host state to the App-scoped stores.
 *
 * Two very different operations live here, and the difference is the point:
 *
 * - **Snapshot → replace.** A snapshot is the whole truth at `baseSeq`, so every entity set it
 *   owns is swapped in one go. Each store publishes exactly one complete replacement, so a
 *   subscriber can never observe a half-applied snapshot (new host with the old conversations,
 *   say). Message threads that no longer exist in the snapshot are pruned, because keeping them
 *   would resurrect conversations the host just deleted.
 * - **Event → merge one entity.** Incremental events touch a single entity and are merged by
 *   `updatedAt` (`createdAt` for messages), so an older arrival — a slow page, a late event — can
 *   never roll the cache back.
 *
 * Everything is whitelisted first (`entityFields.ts`) and bounded second: arrays are capped,
 * message threads are capped and evicted least-recently-used, and entities that do not carry a
 * versioning channel are still capped by the store. Nothing here writes to the wire, and nothing
 * here invents a protocol field.
 *
 * Not applied yet (later stages own them): `task.*`, `workflow.*`, `delegation.*`, `run.*` and
 * `terminal.*` entities. Their snapshots are accepted, their incremental events are reported as
 * ignored so the caller can count them, and no store claims to hold them.
 */

import type { AdminStores } from "./adminStores";
import {
  pickButlerUpdatedEvent,
  pickConversation,
  pickConversationId,
  pickDecision,
  pickDecisionResolved,
  pickHostStatus,
  pickMessage,
  pickRunFailed,
  pickRunStarted,
  pickRunStream,
  pickRunTerminal,
  pickScheduledSendUpdatedEvent,
  pickSnapshotPayload,
  pickTask
} from "./entityFields";
import type {
  EventFrame,
  RemoteButlerUpdatedEvent,
  RemoteId,
  RemoteScheduledSendUpdatedEvent,
  SnapshotPayload
} from "../protocol/remote.generated";

export const BUTLER_SILENT_RUN_PREFIX = "butler-bg-";

export function isSilentButlerRunId(runId: string): boolean {
  return runId.startsWith(BUTLER_SILENT_RUN_PREFIX);
}

export interface RemoteStateApplierOptions {
  readonly stores: AdminStores;
  readonly nowMs: () => number;
  readonly onButlerUpdated?: (event: RemoteButlerUpdatedEvent) => void;
  readonly onScheduledSendUpdated?: (event: RemoteScheduledSendUpdatedEvent) => void;
  readonly shouldSuppressRunUnread?: (runId: RemoteId, conversationId: RemoteId) => boolean;
}

export interface RemoteStateApplier {
  /** False when the payload is not a usable snapshot; no store is touched in that case. */
  applySnapshot(payload: SnapshotPayload): boolean;
  /** True when the event changed a store; false when it was unknown, malformed or ignorable. */
  applyEvent(frame: EventFrame): boolean;
  clearAll(): void;
}

export function createRemoteStateApplier(options: RemoteStateApplierOptions): RemoteStateApplier {
  const { stores } = options;
  const suppressRunUnread = (runId: RemoteId, conversationId: RemoteId): boolean =>
    isSilentButlerRunId(runId) || options.shouldSuppressRunUnread?.(runId, conversationId) === true;

  return {
    applySnapshot(payload) {
      const clean = pickSnapshotPayload(payload);
      if (clean === null) {
        return false;
      }
      const nowMs = options.nowMs();
      // Order matters: the host mirror first (it carries `baseSeq`), then the lists it owns, then
      // the pruning that depends on those lists.
      stores.host.replaceFromSnapshot(clean, nowMs);
      stores.conversations.replaceFromSnapshot(clean.conversations ?? []);
      stores.messages.retainOnly((clean.conversations ?? []).map((item) => item.conversationId));
      stores.runs.replaceFromSnapshot(clean);
      return true;
    },

    applyEvent(frame) {
      const name = frame.payload?.name;
      const data: unknown = frame.payload?.data;

      switch (name) {
        case "host.status.changed": {
          const status = pickHostStatus(data);
          if (status === null) {
            return false;
          }
          return stores.host.setHostStatus(status, options.nowMs());
        }
        case "conversation.created":
        case "conversation.updated": {
          const conversation = pickConversation(data);
          if (conversation === null) {
            return false;
          }
          stores.conversations.upsert(conversation);
          return true;
        }
        case "conversation.deleted": {
          const conversationId = pickConversationId(data);
          if (conversationId === null) {
            return false;
          }
          stores.conversations.remove(conversationId as RemoteId);
          stores.messages.clearThread(conversationId as RemoteId);
          return true;
        }
        case "message.created":
        case "message.updated": {
          const message = pickMessage(data);
          if (message === null) {
            return false;
          }
          stores.messages.upsert(message);
          if (
            name === "message.created" &&
            message.role === "assistant" &&
            !(message.runId !== undefined && suppressRunUnread(message.runId, message.conversationId))
          ) {
            stores.conversations.markUnread(message.conversationId, "message", message.createdAt);
          }
          return true;
        }
        case "run.started": {
          const started = pickRunStarted(data);
          if (started === null) {
            return false;
          }
          stores.runs.onRunStarted(started);
          stores.host.upsertActiveRun({
            runId: started.runId,
            conversationId: started.conversationId,
            ...(started.agentId === undefined ? {} : { agentId: started.agentId }),
            status: "running",
            startedAt: frame.sentAt
          });
          return true;
        }
        case "run.stream": {
          const streamed = pickRunStream(data);
          if (streamed === null) {
            return false;
          }
          stores.runs.onRunStream(streamed);
          return true;
        }
        case "run.finished": {
          const finished = pickRunTerminal(data);
          if (finished === null) {
            return false;
          }
          stores.runs.onRunFinished(finished);
          stores.host.removeActiveRun(finished.runId);
          if (!suppressRunUnread(finished.runId, finished.conversationId)) {
            stores.conversations.markUnread(finished.conversationId, "success", frame.sentAt);
          }
          return true;
        }
        case "run.failed": {
          const failed = pickRunFailed(data);
          if (failed === null) {
            return false;
          }
          stores.runs.onRunFailed(failed);
          stores.host.removeActiveRun(failed.runId);
          if (!suppressRunUnread(failed.runId, failed.conversationId)) {
            stores.conversations.markUnread(failed.conversationId, "failure", frame.sentAt);
          }
          return true;
        }
        case "run.stopped": {
          const stopped = pickRunTerminal(data);
          if (stopped === null) {
            return false;
          }
          stores.runs.onRunStopped(stopped);
          stores.host.removeActiveRun(stopped.runId);
          return true;
        }
        case "permission.requested":
        case "authentication.requested": {
          const decision = pickDecision(data);
          if (decision === null) {
            return false;
          }
          stores.runs.onDecisionRequested(decision);
          stores.host.upsertPendingDecision(decision);
          return true;
        }
        case "permission.resolved":
        case "authentication.resolved": {
          const resolved = pickDecisionResolved(data);
          if (resolved === null) {
            return false;
          }
          stores.runs.onDecisionResolved(resolved.decisionId, resolved.allow);
          stores.host.removePendingDecision(resolved.decisionId);
          return true;
        }
        case "task.updated": {
          const task = pickTask(data);
          if (task === null) {
            return false;
          }
          stores.host.upsertActiveTask(task);
          return true;
        }
        case "butler.updated": {
          const event = pickButlerUpdatedEvent(data);
          if (event === null) {
            return false;
          }
          options.onButlerUpdated?.(event);
          return true;
        }
        case "scheduledSend.updated": {
          const event = pickScheduledSendUpdatedEvent(data);
          if (event === null) {
            return false;
          }
          options.onScheduledSendUpdated?.(event);
          return true;
        }
        default:
          // Known to the protocol but not owned by this stage: never fabricated, never cached.
          return false;
      }
    },

    clearAll() {
      stores.host.clear();
      stores.conversations.reset();
      stores.messages.reset();
      stores.runs.reset();
    }
  };
}
