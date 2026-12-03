/**
 * App-scoped store for live runs, bounded stream items, and pending/resolved decisions.
 *
 * Lives on the App rather than a chat page so navigating away from chat never loses an active
 * run's streaming progress or pending permission/authentication decisions.
 */

import type {
  DecisionSummary,
  RemoteId,
  RemoteStreamItem,
  RunSummary,
  SnapshotPayload
} from "../protocol/remote.generated";
import { createStore, type Store } from "./createStore";

export const MAX_TRACKED_RUNS = 24;
export const MAX_STREAM_ITEMS_PER_RUN = 80;
export const MAX_STREAM_ITEM_CHARS = 16_000;
export const MAX_TRACKED_DECISIONS = 32;

export type TrackedRunStatus = "running" | "finished" | "failed" | "stopped";

export interface TrackedRun {
  readonly runId: RemoteId;
  readonly conversationId: RemoteId;
  readonly agentId?: RemoteId;
  readonly status: TrackedRunStatus;
  readonly startedAt?: string;
  readonly items: readonly RemoteStreamItem[];
  readonly lastIndex: number | null;
  readonly errorMessage: string | null;
  readonly revision: number;
}

export interface TrackedDecision {
  readonly decisionId: RemoteId;
  readonly kind: "permission" | "authentication";
  readonly runId: RemoteId;
  readonly conversationId: RemoteId;
  readonly summary: string;
  readonly tool?: string;
  readonly status: "pending" | "resolved";
  readonly allow?: boolean;
}

export interface RunStoreState {
  readonly runsById: Readonly<Record<string, TrackedRun>>;
  readonly runOrder: readonly RemoteId[];
  readonly decisionsById: Readonly<Record<string, TrackedDecision>>;
  readonly decisionOrder: readonly RemoteId[];
  readonly revision: number;
}

export interface RunStore extends Store<RunStoreState> {
  replaceFromSnapshot(payload: SnapshotPayload): void;
  onRunStarted(input: { readonly runId: RemoteId; readonly conversationId: RemoteId; readonly agentId?: RemoteId }): void;
  onRunStream(input: {
    readonly runId: RemoteId;
    readonly conversationId?: RemoteId;
    readonly item: RemoteStreamItem;
    readonly index?: number;
  }): void;
  onRunFinished(input: { readonly runId: RemoteId; readonly conversationId: RemoteId }): void;
  onRunFailed(input: { readonly runId: RemoteId; readonly conversationId: RemoteId; readonly message: string }): void;
  onRunStopped(input: { readonly runId: RemoteId; readonly conversationId: RemoteId }): void;
  onDecisionRequested(decision: DecisionSummary): void;
  onDecisionResolved(decisionId: RemoteId, allow: boolean): void;
  markDecisionExternallyResolved(decisionId: RemoteId): void;
  latestRunForConversation(conversationId: RemoteId): TrackedRun | null;
  decisionsForConversation(conversationId: RemoteId): readonly TrackedDecision[];
  reset(): void;
}

function initialState(): RunStoreState {
  return {
    runsById: {},
    runOrder: [],
    decisionsById: {},
    decisionOrder: [],
    revision: 0
  };
}

function boundChars(text: string): string {
  return text.length > MAX_STREAM_ITEM_CHARS ? text.slice(-MAX_STREAM_ITEM_CHARS) : text;
}

function mergeStreamItems(
  existing: readonly RemoteStreamItem[],
  incoming: RemoteStreamItem
): readonly RemoteStreamItem[] {
  const next = [...existing];
  const last = next[next.length - 1];

  if (
    incoming.kind === "text" &&
    incoming.append === true &&
    last?.kind === "text" &&
    last.role === incoming.role &&
    (incoming.messageId === undefined || incoming.messageId === last.messageId)
  ) {
    next[next.length - 1] = {
      ...last,
      content: boundChars(last.content + incoming.content)
    };
    return next;
  }

  if (
    incoming.kind === "thinking" &&
    incoming.append === true &&
    last?.kind === "thinking" &&
    (incoming.messageId === undefined || incoming.messageId === last.messageId)
  ) {
    next[next.length - 1] = {
      ...last,
      content: boundChars(last.content + incoming.content)
    };
    return next;
  }

  if (incoming.kind === "tool-call" && incoming.id !== undefined) {
    const existingIndex = next.findIndex(
      (candidate) => candidate.kind === "tool-call" && candidate.id === incoming.id
    );
    if (existingIndex >= 0) {
      const prev = next[existingIndex] as Extract<RemoteStreamItem, { kind: "tool-call" }>;
      next[existingIndex] = {
        ...prev,
        ...incoming,
        ...(incoming.inputPreview === undefined && prev.inputPreview !== undefined
          ? { inputPreview: prev.inputPreview }
          : {})
      };
      return next;
    }
  }

  if (
    incoming.kind === "command-output" &&
    last?.kind === "command-output" &&
    last.stream === incoming.stream
  ) {
    next[next.length - 1] = {
      ...last,
      content: boundChars(`${last.content}\n${incoming.content}`)
    };
    return next;
  }

  next.push(incoming);
  if (next.length > MAX_STREAM_ITEMS_PER_RUN) {
    // Tool activity should not evict the reply the reader is following.
    const oldestDetail = next.findIndex(item => item.kind !== "text" || item.role !== "assistant");
    next.splice(oldestDetail < 0 ? 0 : oldestDetail, 1);
  }
  return next;
}

function touchOrder(order: readonly RemoteId[], id: RemoteId, max: number): readonly RemoteId[] {
  const updated = [id, ...order.filter((item) => item !== id)];
  return updated.slice(0, max);
}

function pruneMap<T>(record: Record<string, T>, order: readonly RemoteId[]): Record<string, T> {
  const allowed = new Set(order);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      delete record[key];
    }
  }
  return record;
}

function toTrackedStatus(status: RunSummary["status"]): TrackedRunStatus {
  switch (status) {
    case "running":
    case "finished":
    case "failed":
    case "stopped":
      return status;
    default:
      return "finished";
  }
}

export function createRunStore(): RunStore {
  const store = createStore<RunStoreState>(initialState());

  return {
    getState: store.getState,
    setState: store.setState,
    subscribe: store.subscribe,

    replaceFromSnapshot(payload) {
      store.setState((previous) => {
        const runsById: Record<string, TrackedRun> = { ...previous.runsById };
        let runOrder = [...previous.runOrder];
        const activeIds = new Set<string>();

        for (const summary of payload.activeRuns ?? []) {
          activeIds.add(summary.runId);
          const existing = runsById[summary.runId];
          runsById[summary.runId] = {
            runId: summary.runId,
            conversationId: summary.conversationId,
            ...(summary.agentId !== undefined
              ? { agentId: summary.agentId }
              : existing?.agentId !== undefined
                ? { agentId: existing.agentId }
                : {}),
            status: toTrackedStatus(summary.status),
            ...(summary.startedAt !== undefined
              ? { startedAt: summary.startedAt }
              : existing?.startedAt !== undefined
                ? { startedAt: existing.startedAt }
                : {}),
            items: existing?.items ?? [],
            lastIndex: existing?.lastIndex ?? null,
            errorMessage: existing?.errorMessage ?? null,
            revision: (existing?.revision ?? 0) + 1
          };
          runOrder = [...touchOrder(runOrder, summary.runId, MAX_TRACKED_RUNS)];
        }

        for (const [runId, existing] of Object.entries(runsById)) {
          if (existing.status === "running" && !activeIds.has(runId)) {
            runsById[runId] = {
              ...existing,
              status: "finished",
              revision: existing.revision + 1
            };
          }
        }
        pruneMap(runsById, runOrder);

        const decisionsById: Record<string, TrackedDecision> = { ...previous.decisionsById };
        let decisionOrder = [...previous.decisionOrder];
        const pendingIds = new Set<string>();

        for (const summary of payload.pendingDecisions ?? []) {
          pendingIds.add(summary.decisionId);
          decisionsById[summary.decisionId] = {
            decisionId: summary.decisionId,
            kind: summary.kind,
            runId: summary.runId,
            conversationId: summary.conversationId,
            summary: summary.summary,
            ...(summary.tool !== undefined ? { tool: summary.tool } : {}),
            status: "pending"
          };
          decisionOrder = [...touchOrder(decisionOrder, summary.decisionId, MAX_TRACKED_DECISIONS)];
        }

        for (const [decisionId, existing] of Object.entries(decisionsById)) {
          if (existing.status === "pending" && !pendingIds.has(decisionId)) {
            decisionsById[decisionId] = {
              ...existing,
              status: "resolved"
            };
          }
        }
        pruneMap(decisionsById, decisionOrder);

        return {
          runsById,
          runOrder,
          decisionsById,
          decisionOrder,
          revision: previous.revision + 1
        };
      });
    },

    onRunStarted(input) {
      store.setState((previous) => {
        const existing = previous.runsById[input.runId];
        const runOrder = touchOrder(previous.runOrder, input.runId, MAX_TRACKED_RUNS);
        const runsById = pruneMap(
          {
            ...previous.runsById,
            [input.runId]: {
              runId: input.runId,
              conversationId: input.conversationId,
              ...(input.agentId !== undefined
                ? { agentId: input.agentId }
                : existing?.agentId !== undefined
                  ? { agentId: existing.agentId }
                  : {}),
              status: "running" as const,
              items: existing?.items ?? [],
              lastIndex: existing?.lastIndex ?? null,
              errorMessage: null,
              revision: (existing?.revision ?? 0) + 1
            }
          },
          runOrder
        );
        return { ...previous, runsById, runOrder, revision: previous.revision + 1 };
      });
    },

    onRunStream(input) {
      store.setState((previous) => {
        const existing = previous.runsById[input.runId];
        if (
          existing !== undefined &&
          input.index !== undefined &&
          existing.lastIndex !== null &&
          input.index <= existing.lastIndex
        ) {
          return previous;
        }
        const conversationId = input.conversationId ?? existing?.conversationId;
        if (conversationId === undefined) {
          return previous;
        }
        const runOrder = touchOrder(previous.runOrder, input.runId, MAX_TRACKED_RUNS);
        const items = mergeStreamItems(existing?.items ?? [], input.item);
        const runsById = pruneMap(
          {
            ...previous.runsById,
            [input.runId]: {
              runId: input.runId,
              conversationId,
              ...(existing?.agentId !== undefined ? { agentId: existing.agentId } : {}),
              status: existing?.status ?? ("running" as const),
              ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
              items,
              lastIndex: input.index !== undefined ? input.index : existing?.lastIndex ?? null,
              errorMessage: existing?.errorMessage ?? null,
              revision: (existing?.revision ?? 0) + 1
            }
          },
          runOrder
        );
        return { ...previous, runsById, runOrder, revision: previous.revision + 1 };
      });
    },

    onRunFinished(input) {
      store.setState((previous) => {
        const existing = previous.runsById[input.runId];
        const runOrder = touchOrder(previous.runOrder, input.runId, MAX_TRACKED_RUNS);
        const runsById = pruneMap(
          {
            ...previous.runsById,
            [input.runId]: {
              runId: input.runId,
              conversationId: input.conversationId,
              ...(existing?.agentId !== undefined ? { agentId: existing.agentId } : {}),
              status: "finished" as const,
              ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
              items: existing?.items ?? [],
              lastIndex: existing?.lastIndex ?? null,
              errorMessage: null,
              revision: (existing?.revision ?? 0) + 1
            }
          },
          runOrder
        );
        return { ...previous, runsById, runOrder, revision: previous.revision + 1 };
      });
    },

    onRunFailed(input) {
      store.setState((previous) => {
        const existing = previous.runsById[input.runId];
        const runOrder = touchOrder(previous.runOrder, input.runId, MAX_TRACKED_RUNS);
        const runsById = pruneMap(
          {
            ...previous.runsById,
            [input.runId]: {
              runId: input.runId,
              conversationId: input.conversationId,
              ...(existing?.agentId !== undefined ? { agentId: existing.agentId } : {}),
              status: "failed" as const,
              ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
              items: existing?.items ?? [],
              lastIndex: existing?.lastIndex ?? null,
              errorMessage: input.message,
              revision: (existing?.revision ?? 0) + 1
            }
          },
          runOrder
        );
        return { ...previous, runsById, runOrder, revision: previous.revision + 1 };
      });
    },

    onRunStopped(input) {
      store.setState((previous) => {
        const existing = previous.runsById[input.runId];
        const runOrder = touchOrder(previous.runOrder, input.runId, MAX_TRACKED_RUNS);
        const runsById = pruneMap(
          {
            ...previous.runsById,
            [input.runId]: {
              runId: input.runId,
              conversationId: input.conversationId,
              ...(existing?.agentId !== undefined ? { agentId: existing.agentId } : {}),
              status: "stopped" as const,
              ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
              items: existing?.items ?? [],
              lastIndex: existing?.lastIndex ?? null,
              errorMessage: null,
              revision: (existing?.revision ?? 0) + 1
            }
          },
          runOrder
        );
        return { ...previous, runsById, runOrder, revision: previous.revision + 1 };
      });
    },

    onDecisionRequested(decision) {
      store.setState((previous) => {
        const decisionOrder = touchOrder(previous.decisionOrder, decision.decisionId, MAX_TRACKED_DECISIONS);
        const decisionsById = pruneMap(
          {
            ...previous.decisionsById,
            [decision.decisionId]: {
              decisionId: decision.decisionId,
              kind: decision.kind,
              runId: decision.runId,
              conversationId: decision.conversationId,
              summary: decision.summary,
              ...(decision.tool !== undefined ? { tool: decision.tool } : {}),
              status: "pending" as const
            }
          },
          decisionOrder
        );
        return { ...previous, decisionsById, decisionOrder, revision: previous.revision + 1 };
      });
    },

    onDecisionResolved(decisionId, allow) {
      store.setState((previous) => {
        const existing = previous.decisionsById[decisionId];
        if (!existing) return previous;
        return {
          ...previous,
          decisionsById: {
            ...previous.decisionsById,
            [decisionId]: { ...existing, status: "resolved", allow }
          },
          revision: previous.revision + 1
        };
      });
    },

    markDecisionExternallyResolved(decisionId) {
      store.setState((previous) => {
        const existing = previous.decisionsById[decisionId];
        if (!existing || existing.status === "resolved") return previous;
        return {
          ...previous,
          decisionsById: {
            ...previous.decisionsById,
            [decisionId]: { ...existing, status: "resolved" }
          },
          revision: previous.revision + 1
        };
      });
    },

    latestRunForConversation(conversationId) {
      const state = store.getState();
      for (const runId of state.runOrder) {
        const run = state.runsById[runId];
        if (run?.conversationId === conversationId && run.status === "running") {
          return run;
        }
      }
      for (const runId of state.runOrder) {
        const run = state.runsById[runId];
        if (run?.conversationId === conversationId) {
          return run;
        }
      }
      return null;
    },

    decisionsForConversation(conversationId) {
      const state = store.getState();
      const result: TrackedDecision[] = [];
      for (const decisionId of state.decisionOrder) {
        const decision = state.decisionsById[decisionId];
        if (decision?.conversationId === conversationId) {
          result.push(decision);
        }
      }
      return result;
    },

    reset() {
      store.setState(() => initialState());
    }
  };
}
