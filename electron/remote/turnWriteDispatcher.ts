import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import type { ConversationSummary, RemoteErrorCode, RemoteMethodParamsMap, RpcRequestFrame } from "@freebuddy/protocol/remote";
import { getAdapterDefinition } from "../cli/adapters.js";
import { runAsCaller } from "../cli/callerContext.js";
import { createConversation, getConversation, setConversationConfigOptionOverrides, notifyConversationsChanged as notifyDesktopConversationsChanged, notifyConversationRead as notifyDesktopConversationRead } from "../cli/conversations.js";
import { getDb } from "../cli/db.js";
import { listCliMembers } from "../cli/members.js";
import { getProject } from "../cli/projects.js";
import { getMessageQueue } from "../cli/messageQueue.js";
import { getOwnerUser } from "../cli/users.js";
import { broadcastEvent } from "../eventBus.js";
import { createRemoteWriteGuard, type RemoteWriteGuardError, type RemoteWriteGuardResult } from "./writeRequestGuard.js";
import type { RemoteTurnCoordinator, RemoteTurnEventMeta, RemoteTurnResult } from "./turnCoordinator.js";
import type { RemoteEventInput } from "./eventRingBuffer.js";
import { projectRemoteStreamItems } from "./streamProjection.js";
import { projectRemoteConversation } from "./snapshotService.js";
import { modelContext } from "./conversationModels.js";
import { triggerRemoteDailyBriefGenerate } from "./dailyWorkBrief.js";
import {
  applyRemoteButlerWorktree,
  cancelRemoteButlerDispatch,
  cleanupRemoteButlerWorktree,
  deleteRemoteButlerMemory,
  ensureRemoteButlerSession,
  projectRemoteButlerUpdatedEvent,
  resolveRemoteButlerInbox,
  setRemoteButlerProactiveSettings,
  upsertRemoteButlerMemory
} from "./butlerService.js";
import {
  cancelRemoteScheduledSend,
  projectRemoteScheduledSendUpdatedEvent,
  sendNowRemoteScheduledSend,
  setRemoteScheduledSend
} from "./scheduledSendService.js";
import type { CliEvent } from "../cli/runtimeShared.js";

const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TRACKED_KEYS = 64;
const REPLY_CHECKPOINT_INTERVAL_MS = 1_000;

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
    case "attachment_not_found": mapped = "not_found"; message = "Attachment was not found"; break;
    case "conversation_busy": mapped = "conflict"; message = "Conversation already has an active run"; break;
    case "conversation_type_unsupported":
    case "agent_unavailable": mapped = "conflict"; message = "Conversation cannot be run with its current local configuration"; break;
    default: mapped = "internal_error"; message = "Message could not be started";
  }
  return { code: mapped, message, retryable: false };
}

/**
 * Main-process dispatcher for conversation creation and turn control. Enforces
 * protocol validation, expiry checks and SQLite idempotency for each write.
 */
export function createTurnWriteDispatcher(input: {
  database?: Database | (() => Database);
  hostId: string;
  authenticatedAdminId: string;
  coordinator: RemoteTurnCoordinator;
  now?: () => number;
  notifyMessagesChanged?: (conversationId: string) => void;
  notifyConversationsChanged?: (conversationId?: string) => void;
  notifyConversationRead?: (conversationId: string) => void;
  triggerDailyBriefGenerate?: typeof triggerRemoteDailyBriefGenerate;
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
  const checkpointClock = input.now ?? (() => performance.now());
  const notifyConversationsChanged = input.notifyConversationsChanged ?? ((conversationId?: string) => {
    try { broadcastEvent("conversations://changed", { conversationId }); } catch { /* event fan-out isolated */ }
  });
  const notifyConversationRead = input.notifyConversationRead ?? ((conversationId: string) => {
    try { notifyDesktopConversationRead(conversationId); } catch { /* event fan-out isolated */ }
  });

  const publishedTerminalRuns = new Set<string>();
  const pendingRemoteStopRuns = new Set<string>();
  const publishedResolvedDecisions = new Set<string>();
  const pendingRemoteDecisionAllow = new Map<string, boolean>();

  return async (request, publish) => {
    if (request.payload.method === "conversation.setModel") {
      let changedConversationId: string | undefined;
      const guarded = await guard.executeWithReceipt<DispatchOutcome>(request, (validated, database) => {
        if (database !== getDb()) throw new Error("Conversation storage differs from receipt storage");
        const { conversationId, modelId } = validated.payload.params as RemoteMethodParamsMap["conversation.setModel"];
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        return runAsCaller(owner.id, () => {
          const context = modelContext(conversationId);
          if (!context) {
            return { ok: false, error: { code: "not_found", message: "Conversation was not found", retryable: false } };
          }
          const choice = context.choices?.get(modelId);
          if (!choice || !context.optionId) {
            return { ok: false, error: { code: "conflict", message: "Model is no longer available", retryable: false } };
          }
          if (getMessageQueue(conversationId).busy) {
            return { ok: false, error: { code: "conflict", message: "Conversation already has an active run", retryable: false } };
          }
          setConversationConfigOptionOverrides(conversationId, {
            ...context.conversation.configOptionOverrides,
            [context.optionId]: choice.value
          });
          changedConversationId = conversationId;
          return { ok: true, value: { conversationId, current: choice.model } };
        });
      });
      if (guarded.ok && guarded.value.ok && changedConversationId) {
        try { notifyDesktopConversationsChanged(changedConversationId); } catch { /* event fan-out isolated */ }
      }
      return guarded.ok ? guarded.value : guarded;
    }

    if (request.payload.method === "conversation.markRead") {
      let readConversationId: string | undefined;
      const guarded = await guard.executeWithReceipt<DispatchOutcome>(request, (validated, database) => {
        if (database !== getDb()) throw new Error("Conversation storage differs from receipt storage");
        const { conversationId } = validated.payload.params as RemoteMethodParamsMap["conversation.markRead"];
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        return runAsCaller(owner.id, () => {
          const conversation = getConversation(conversationId);
          if (!conversation) {
            return { ok: false, error: { code: "not_found", message: "Conversation was not found", retryable: false } };
          }
          readConversationId = conversationId;
          const readAt = new Date((input.now ?? Date.now)()).toISOString();
          return { ok: true, value: { conversationId, readAt } };
        }, true);
      });
      if (guarded.ok && guarded.value.ok && readConversationId) {
        try { notifyConversationRead(readConversationId); } catch { /* event fan-out isolated */ }
      }
      return guarded.ok ? guarded.value : guarded;
    }

    if (request.payload.method === "conversation.create") {
      let created: ConversationSummary | undefined;
      const guarded = await guard.executeWithReceipt<DispatchOutcome>(request, (validated, database) => {
        if (database !== getDb()) throw new Error("Conversation storage differs from receipt storage");
        const { projectId, agentId, title } = validated.payload.params as RemoteMethodParamsMap["conversation.create"];
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        return runAsCaller(owner.id, () => {
          const project = getProject(projectId);
          if (!project) {
            return { ok: false, error: { code: "not_found", message: "Project was not found", retryable: false } };
          }
          const member = listCliMembers().find(candidate =>
            (agentId === undefined || candidate.id === agentId) && candidate.enabled === true && getAdapterDefinition(candidate.cli.adapter));
          if (!member) {
            return { ok: false, error: { code: "conflict", message: "Agent is unavailable", retryable: false } };
          }
          const chosenTitle = title?.trim();
          const conversation = createConversation({
            id: randomUUID(),
            title: chosenTitle || "新会话",
            titleSource: chosenTitle ? "user" : "default",
            agentId: member.id,
            agentName: member.name,
            adapter: member.cli.adapter,
            cwd: project.primaryPath,
            projectId: project.id,
            approvalMode: member.cli.approvalMode,
            skillIds: member.cli.skillIds
          });
          created = projectRemoteConversation(conversation);
          return { ok: true, value: {
            conversationId: conversation.id,
            projectId: project.id,
            title: created.title,
            createdAt: conversation.createdAt
          } };
        }, true);
      });
      if (!guarded.ok) return guarded;
      if (guarded.value.ok && created) {
        safePublish(publish, { name: "conversation.created", data: { ...created } });
        try { notifyDesktopConversationsChanged(); } catch { /* event fan-out isolated */ }
      }
      return guarded.value;
    }

    if (request.payload.method === "butler.session.ensure") {
      let ensuredCreated: ConversationSummary | undefined;
      let ensuredId: string | undefined;
      const guarded = await guard.executeWithReceipt<DispatchOutcome>(request, (validated, database) => {
        if (database !== getDb()) throw new Error("Butler storage differs from receipt storage");
        const params = validated.payload.params as RemoteMethodParamsMap["butler.session.ensure"];
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        return runAsCaller(owner.id, () => {
          const outcome = ensureRemoteButlerSession(params);
          if (!outcome.ok) return outcome;
          ensuredCreated = outcome.value.projectedConversation;
          ensuredId = outcome.value.response.conversationId;
          return { ok: true, value: outcome.value.response };
        }, true);
      });
      if (!guarded.ok) return guarded;
      if (guarded.value.ok && ensuredCreated && ensuredId) {
        safePublish(publish, { name: "conversation.created", data: { ...ensuredCreated } });
        try { notifyDesktopConversationsChanged(ensuredId); } catch { /* event fan-out isolated */ }
      }
      return guarded.value;
    }

    if (
      request.payload.method === "butler.memory.upsert" ||
      request.payload.method === "butler.memory.delete" ||
      request.payload.method === "butler.settings.set"
    ) {
      let updatedScope: "memory" | "settings" | undefined;
      const guarded = await guard.executeWithReceipt<DispatchOutcome>(request, (validated, database) => {
        if (database !== getDb()) throw new Error("Butler storage differs from receipt storage");
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        return runAsCaller(owner.id, () => {
          if (validated.payload.method === "butler.memory.upsert") {
            const outcome = upsertRemoteButlerMemory(validated.payload.params as RemoteMethodParamsMap["butler.memory.upsert"]);
            if (outcome.ok) updatedScope = "memory";
            return outcome;
          }
          if (validated.payload.method === "butler.memory.delete") {
            const params = validated.payload.params as RemoteMethodParamsMap["butler.memory.delete"];
            const outcome = deleteRemoteButlerMemory(params.id);
            if (outcome.ok && outcome.value.deleted) updatedScope = "memory";
            return outcome;
          }
          const outcome = setRemoteButlerProactiveSettings(validated.payload.params as RemoteMethodParamsMap["butler.settings.set"]);
          if (outcome.ok) updatedScope = "settings";
          return outcome;
        }, true);
      });
      if (!guarded.ok) return guarded;
      if (guarded.value.ok && updatedScope) {
        safePublish(publish, { name: "butler.updated", data: projectRemoteButlerUpdatedEvent(updatedScope) });
      }
      return guarded.value;
    }

    if (
      request.payload.method === "scheduledSend.set" ||
      request.payload.method === "scheduledSend.cancel"
    ) {
      let updatedConversationId: string | undefined;
      const guarded = await guard.executeWithReceipt<DispatchOutcome>(request, (validated, database) => {
        if (database !== getDb()) throw new Error("Scheduled send storage differs from receipt storage");
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        return runAsCaller(owner.id, () => {
          if (validated.payload.method === "scheduledSend.set") {
            const params = validated.payload.params as RemoteMethodParamsMap["scheduledSend.set"];
            const outcome = setRemoteScheduledSend(params, { now: input.now });
            if (outcome.ok) updatedConversationId = params.conversationId;
            return outcome;
          }
          const params = validated.payload.params as RemoteMethodParamsMap["scheduledSend.cancel"];
          const outcome = cancelRemoteScheduledSend(params);
          if (outcome.ok && outcome.value.cancelled) updatedConversationId = params.conversationId;
          return outcome;
        }, true);
      });
      if (!guarded.ok) return guarded;
      if (guarded.value.ok && updatedConversationId) {
        const owner = getOwnerUser();
        if (owner?.isOwner && !owner.disabled) {
          const eventData = runAsCaller(
            owner.id,
            () => projectRemoteScheduledSendUpdatedEvent(updatedConversationId!, { now: input.now }),
            true
          );
          safePublish(publish, { name: "scheduledSend.updated", data: eventData as unknown as Record<string, unknown> });
        }
      }
      return guarded.value;
    }

    const guarded = await guard.execute<DispatchOutcome>(request, async validated => {
      const method = validated.payload.method;

      if (method === "conversation.send") {
        const { conversationId, content, attachmentIds } = validated.payload.params as {
          conversationId: string;
          content: string;
          attachmentIds?: string[];
        };
        let result: RemoteTurnResult | undefined;
        let startedPublished = false;
        let sawError = false;
        let streamIndex = 0;
        let replyCheckpointAt: number | undefined;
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
            // A client that only received the suffix after a reconnect needs occasional
            // stored text. The stream already carries every new chunk to caught-up clients.
            if (projected.some(item => item.kind === "text" && item.role === "assistant" && item.content.length > 0)) {
              const now = checkpointClock();
              if (replyCheckpointAt === undefined) {
                replyCheckpointAt = now;
              } else if (now - replyCheckpointAt >= REPLY_CHECKPOINT_INTERVAL_MS) {
                replyCheckpointAt = now;
                try { notifyMessagesChanged(convId); } catch { /* isolated */ }
              }
            }
          }
        };

        try {
          result = attachmentIds !== undefined
            ? input.coordinator.start(conversationId, content, sink, attachmentIds)
            : input.coordinator.start(conversationId, content, sink);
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

      if (method === "brief.generate") {
        const params = validated.payload.params as RemoteMethodParamsMap["brief.generate"];
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        const trigger = input.triggerDailyBriefGenerate ?? triggerRemoteDailyBriefGenerate;
        return runAsCaller(owner.id, () => trigger(params, { nowMs: input.now }), true);
      }

      if (
        method === "butler.inbox.resolve" ||
        method === "butler.dispatch.cancel" ||
        method === "butler.worktree.apply" ||
        method === "butler.worktree.cleanup"
      ) {
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        return runAsCaller(owner.id, async () => {
          if (method === "butler.inbox.resolve") {
            const outcome = await resolveRemoteButlerInbox(validated.payload.params as RemoteMethodParamsMap["butler.inbox.resolve"]);
            if (outcome.ok) {
              safePublish(publish, { name: "butler.updated", data: projectRemoteButlerUpdatedEvent("inbox") });
            }
            return outcome;
          }
          if (method === "butler.dispatch.cancel") {
            const params = validated.payload.params as RemoteMethodParamsMap["butler.dispatch.cancel"];
            const outcome = await cancelRemoteButlerDispatch(params.dispatchId);
            if (outcome.ok) {
              safePublish(publish, { name: "butler.updated", data: projectRemoteButlerUpdatedEvent("dispatch") });
            }
            return outcome;
          }
          if (method === "butler.worktree.apply") {
            const params = validated.payload.params as RemoteMethodParamsMap["butler.worktree.apply"];
            const outcome = await applyRemoteButlerWorktree(params.dispatchId, params.cleanup);
            if (outcome.ok) {
              safePublish(publish, { name: "butler.updated", data: projectRemoteButlerUpdatedEvent("dispatch") });
            }
            return outcome;
          }
          const params = validated.payload.params as RemoteMethodParamsMap["butler.worktree.cleanup"];
          const outcome = await cleanupRemoteButlerWorktree(params.dispatchId);
          if (outcome.ok) {
            safePublish(publish, { name: "butler.updated", data: projectRemoteButlerUpdatedEvent("dispatch") });
          }
          return outcome;
        }, true);
      }

      if (method === "scheduledSend.sendNow") {
        const params = validated.payload.params as RemoteMethodParamsMap["scheduledSend.sendNow"];
        const owner = getOwnerUser();
        if (!owner?.isOwner || owner.disabled) {
          return { ok: false, error: { code: "forbidden", message: "Local owner administrator is unavailable", retryable: false } };
        }
        return runAsCaller(owner.id, async () => {
          const outcome = await sendNowRemoteScheduledSend(params, { now: input.now });
          if (outcome.ok) {
            safePublish(publish, {
              name: "scheduledSend.updated",
              data: projectRemoteScheduledSendUpdatedEvent(params.conversationId, { now: input.now }) as unknown as Record<string, unknown>
            });
          }
          return outcome;
        }, true);
      }

      return { ok: false, error: { code: "method_not_allowed", message: "Method is not enabled on this host", retryable: false } };
    });

    if (!guarded.ok) return guarded;
    return guarded.value;
  };
}
