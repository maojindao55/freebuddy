import type { Database } from "better-sqlite3";
import type { RemoteErrorCode, RpcRequestFrame } from "@freebuddy/protocol/remote";
import { getDb } from "../cli/db.js";
import { broadcastEvent } from "../eventBus.js";
import { createRemoteWriteGuard, type RemoteWriteGuardError, type RemoteWriteGuardResult } from "./writeRequestGuard.js";
import type { RemoteTurnCoordinator, RemoteTurnEventMeta, RemoteTurnResult } from "./turnCoordinator.js";
import type { RemoteEventInput } from "./eventRingBuffer.js";
import { projectRemoteStreamItems } from "./streamProjection.js";
import type { CliEvent } from "../cli/runtimeShared.js";

const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TRACKED_KEYS = 64;

export type TurnWriteDispatcher = (
  request: RpcRequestFrame,
  publish: (event: RemoteEventInput) => void
) => Promise<RemoteWriteGuardResult<unknown>>;

type DispatchOutcome =
  | { ok: true; value: unknown }
  | { ok: false; error: RemoteWriteGuardError };

function trackBoundedSet(set: Set<string>, value: string): void {
  set.delete(value);
  set.add(value);
  while (set.size > MAX_TRACKED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function safePublish(publish: (event: RemoteEventInput) => void, event: RemoteEventInput): void {
  try {
    publish(event);
  } catch {
    // A disconnected remote client cannot stop a host-owned run or resolution.
  }
}

function mappedStartError(error: unknown): RemoteWriteGuardError {
  const code = error instanceof Error ? error.message : "";
  let mapped: RemoteErrorCode;
  let message: string;
  switch (code) {
    case "invalid_request": mapped = "invalid_request"; message = "Message request is invalid"; break;
    case "owner_unavailable": mapped = "forbidden"; message = "Local owner administrator is unavailable"; break;
    case "conversation_not_found":
    case "project_not_found": mapped = "not_found"; message = "Conversation was not found"; break;
    case "conversation_busy": mapped = "conflict"; message = "Conversation already has an active run"; break;
    case "conversation_type_unsupported":
    case "agent_unavailable": mapped = "conflict"; message = "Conversation cannot be run with its current local configuration"; break;
    default: mapped = "internal_error"; message = "Message could not be started";
  }
  return { code: mapped, message, retryable: false };
}

/**
 * Main-process dispatcher for all M5 turn write methods (`conversation.send`,
 * `run.stop`, `permission.respond`, `authentication.respond`). Enforces protocol
 * validation, expiry checks, and durable SQLite at-most-once reservation before
 * mutating local host state.
 */
export function createTurnWriteDispatcher(input: {
  database?: Database | (() => Database);
  hostId: string;
  authenticatedAdminId: string;
  coordinator: RemoteTurnCoordinator;
  now?: () => number;
  notifyMessagesChanged?: (conversationId: string) => void;
  notifyConversationsChanged?: (conversationId: string) => void;
}): TurnWriteDispatcher {
  const guard = createRemoteWriteGuard({
    database: input.database ?? (() => getDb()),
    hostId: input.hostId,
    authenticatedAdminId: input.authenticatedAdminId,
    now: input.now
  });
  const notifyMessagesChanged = input.notifyMessagesChanged ?? ((conversationId: string) => {
    try { broadcastEvent("messages://changed", { conversationId }); } catch { /* event fan-out isolated */ }
  });
  const notifyConversationsChanged = input.notifyConversationsChanged ?? ((conversationId: string) => {
    try { broadcastEvent("conversations://changed", { conversationId }); } catch { /* event fan-out isolated */ }
  });

  const publishedTerminalRuns = new Set<string>();
  const pendingRemoteStopRuns = new Set<string>();
  const publishedResolvedDecisions = new Set<string>();
  const pendingRemoteDecisionAllow = new Map<string, boolean>();

  return async (request, publish) => {
    const guarded = await guard.execute<DispatchOutcome>(request, async validated => {
      const method = validated.payload.method;

      if (method === "conversation.send") {
        const { conversationId, content } = validated.payload.params as { conversationId: string; content: string };
        let result: RemoteTurnResult | undefined;
        let startedPublished = false;
        let sawError = false;
        let streamIndex = 0;
        const requestToDecision = new Map<string, string>();

        const ensureStarted = (runId: string, convId: string, agentId?: string) => {
          if (startedPublished) return;
          startedPublished = true;
          safePublish(publish, {
            name: "run.started",
            data: {
              runId,
              conversationId: convId,
              ...(agentId && REMOTE_ID_RE.test(agentId) ? { agentId } : {})
            }
          });
        };

        const sink = (event: CliEvent, meta?: RemoteTurnEventMeta) => {
          const runId = meta?.runId ?? result?.runId;
          const convId = meta?.conversationId ?? result?.conversationId ?? conversationId;
          const runCtx = runId ? input.coordinator.getRunContext(runId) : undefined;
          const agentId = meta?.agentId ?? runCtx?.agentId;
          if (runId) ensureStarted(runId, convId, agentId);

          if (event.type === "error") {
            sawError = true;
          }

          if (event.type === "permission" || event.type === "authentication") {
            const summary = meta?.decision ?? (runId ? input.coordinator.getDecisionSummary(runId, event.request.requestId) : undefined);
            if (summary) {
              requestToDecision.set(event.request.requestId, summary.decisionId);
              safePublish(publish, {
                name: event.type === "permission" ? "permission.requested" : "authentication.requested",
                data: summary as unknown as Record<string, unknown>
              });
            }
            return;
          }

          if (event.type === "permission-resolved" || event.type === "authentication-resolved") {
            const kind = event.type === "permission-resolved" ? "permission" : "authentication";
            const decisionId = meta?.decision?.decisionId ?? requestToDecision.get(event.requestId) ?? event.requestId;
            if (!publishedResolvedDecisions.has(decisionId)) {
              const allow = pendingRemoteDecisionAllow.get(decisionId) ?? false;
              trackBoundedSet(publishedResolvedDecisions, decisionId);
              safePublish(publish, {
                name: kind === "permission" ? "permission.resolved" : "authentication.resolved",
                data: { decisionId, allow }
              });
            }
            return;
          }

          if (event.type === "done") {
            if (!runId) return;
            if (!publishedTerminalRuns.has(runId)) {
              trackBoundedSet(publishedTerminalRuns, runId);
              const stopped = pendingRemoteStopRuns.has(runId) || input.coordinator.wasStopped(runId);
              if (stopped) {
                safePublish(publish, {
                  name: "run.stopped",
                  data: { runId, conversationId: convId }
                });
              } else if (event.exitCode === 0 && !sawError) {
                safePublish(publish, {
                  name: "run.finished",
                  data: { runId, conversationId: convId }
                });
              } else {
                safePublish(publish, {
                  name: "run.failed",
                  data: {
                    runId,
                    conversationId: convId,
                    error: { code: "internal_error", message: "Agent run failed.", retryable: true }
                  }
                });
              }
            }
            try { notifyMessagesChanged(convId); } catch { /* isolated */ }
            return;
          }

          const rawItems = meta?.parsedItems ?? [];
          if (rawItems.length > 0 && runId) {
            const projected = projectRemoteStreamItems(rawItems, {
              cwd: meta?.cwd ?? runCtx?.cwd,
              workspaceRoots: meta?.workspaceRoots ?? runCtx?.workspaceRoots
            });
            for (const item of projected) {
              safePublish(publish, {
                name: "run.stream",
                data: {
                  runId,
                  conversationId: convId,
                  item,
                  index: streamIndex++
                }
              });
            }
          }
          try { notifyMessagesChanged(convId); } catch { /* event fan-out must not affect the running turn */ }
        };

        try {
          result = input.coordinator.start(conversationId, content, sink);
          const ctx = input.coordinator.getRunContext(result.runId);
          ensureStarted(result.runId, result.conversationId, ctx?.agentId);
          try { notifyConversationsChanged(result.conversationId); } catch { /* isolated */ }
          try { notifyMessagesChanged(result.conversationId); } catch { /* isolated */ }
          return { ok: true, value: result };
        } catch (error) {
          return { ok: false, error: mappedStartError(error) };
        }
      }

      if (method === "run.stop") {
        const { runId } = validated.payload.params as { runId: string };
        const conversationId = input.coordinator.getRunConversationId(runId);
        pendingRemoteStopRuns.add(runId);
        try {
          const stopped = await input.coordinator.stop(runId);
          if (!stopped) {
            return { ok: false, error: { code: "not_found", message: "Active run was not found", retryable: false } };
          }
          if (!publishedTerminalRuns.has(runId) && conversationId && REMOTE_ID_RE.test(conversationId)) {
            trackBoundedSet(publishedTerminalRuns, runId);
            safePublish(publish, {
              name: "run.stopped",
              data: { runId, conversationId }
            });
          }
          return { ok: true, value: { runId, status: "stopped" } };
        } finally {
          pendingRemoteStopRuns.delete(runId);
        }
      }

      if (method === "permission.respond" || method === "authentication.respond") {
        const { decisionId, allow } = validated.payload.params as { decisionId: string; allow: boolean };
        const kind = method === "permission.respond" ? "permission" : "authentication";
        const eventName = kind === "permission" ? "permission.resolved" : "authentication.resolved";
        pendingRemoteDecisionAllow.set(decisionId, allow);
        try {
          const outcome = input.coordinator.resolveRemoteDecision(kind, decisionId, allow);
          if (!outcome.ok) {
            return { ok: false, error: { code: outcome.code, message: outcome.message, retryable: false } };
          }
          if (!publishedResolvedDecisions.has(decisionId)) {
            trackBoundedSet(publishedResolvedDecisions, decisionId);
            safePublish(publish, {
              name: eventName,
              data: { decisionId, allow }
            });
          }
          return { ok: true, value: { decisionId, resolved: true } };
        } finally {
          pendingRemoteDecisionAllow.delete(decisionId);
        }
      }

      return { ok: false, error: { code: "method_not_allowed", message: "Method is not enabled on this host", retryable: false } };
    });

    if (!guarded.ok) return guarded;
    return guarded.value;
  };
}
