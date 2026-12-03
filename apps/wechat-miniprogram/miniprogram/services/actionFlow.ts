/**
 * App-owned state for the M5 run controls: stopping a run and answering a permission or
 * authentication decision.
 *
 * Like `sendFlow`, this lives on the App so leaving a page never forgets an in-flight action, and a
 * second tap (from the same page, another chat page, or home) cannot mint a second key:
 *
 * - `submitting`: one RPC is in flight with one minted idempotency key;
 * - `done`: the host ACKed, or the store shows the run ended / decision resolved;
 * - `error`: a definite refusal; `not_found`/`conflict` on a decision means another surface
 *   already handled it, so the decision is marked resolved locally;
 * - `unknown`: timeout, disconnect or unverifiable ACK. The receipt is kept, repeat taps are
 *   refused, and the only way forward is an explicit confirm: refresh the snapshot first, then —
 *   only if still unresolved — replay the *same* key so the host's at-most-once guard answers.
 *
 * A host switch or sign-out drops every entry so nothing can bind to another host.
 */

import type { RemoteErrorCode, RemoteId } from "../protocol/remote.generated";
import type { AdminStores } from "../stores/adminStores";
import type { WriteActionReceipt, WriteRpcApi } from "./writeRpc";

export type ActionPhase = "submitting" | "done" | "error" | "unknown";
export type DecisionKind = "permission" | "authentication";

export interface StopActionState {
  readonly runId: RemoteId;
  readonly phase: ActionPhase;
  readonly hostId: RemoteId;
  readonly receipt: WriteActionReceipt | null;
  readonly errorCode: RemoteErrorCode | null;
  readonly message: string;
}

export interface DecisionActionState {
  readonly decisionId: RemoteId;
  readonly kind: DecisionKind;
  readonly allow: boolean;
  readonly phase: ActionPhase;
  readonly hostId: RemoteId;
  readonly receipt: WriteActionReceipt | null;
  readonly errorCode: RemoteErrorCode | null;
  readonly message: string;
}

export interface ActionStartOutcome {
  readonly started: boolean;
  readonly reason?: string;
}

export interface ActionConfirmOutcome {
  readonly ok: boolean;
  readonly message: string;
}

export interface ActionFlow {
  stopState(runId: RemoteId): StopActionState | null;
  decisionState(decisionId: RemoteId): DecisionActionState | null;
  subscribe(listener: () => void): () => void;
  stopRun(runId: RemoteId): Promise<ActionStartOutcome>;
  respondDecision(decisionId: RemoteId, kind: DecisionKind, allow: boolean): Promise<ActionStartOutcome>;
  confirmStop(runId: RemoteId): Promise<ActionConfirmOutcome>;
  confirmDecision(decisionId: RemoteId): Promise<ActionConfirmOutcome>;
  reconcileFromStores(): void;
  onTransportLost(): void;
  onHostChanged(previousHostId: RemoteId | null, nextHostId: RemoteId | null): void;
  onSessionEnded(): void;
}

export interface ActionFlowOptions {
  readonly writes: WriteRpcApi;
  readonly getHostId: () => RemoteId | null;
  readonly stores: Pick<AdminStores, "runs" | "host">;
  /** Existing `AdminState.requestSnapshot` path; resolves true when a snapshot was applied. */
  readonly refreshSnapshot: () => Promise<boolean>;
  readonly maxEntries?: number;
}

export const DEFAULT_MAX_ACTION_ENTRIES = 32;

const STOP_LOCKED = "停止操作处理中或结果待确认，请勿重复提交";
const DECISION_LOCKED = "该决策正在提交或结果待确认，请勿重复操作";
const NO_HOST = "尚未选定主机：服务端没有主机发现接口";
const STOP_UNKNOWN = "连接中断或超时，停止结果未确认，请刷新或确认重试";
const DECISION_UNKNOWN = "连接中断或超时，决策结果未确认，请同步确认";
const DECISION_EXTERNAL = "该决策已在其他端处理或已结束";

function isLocked(phase: ActionPhase | undefined): boolean {
  return phase === "submitting" || phase === "unknown";
}

function bounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

export function createActionFlow(options: ActionFlowOptions): ActionFlow {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ACTION_ENTRIES;
  const stops = new Map<RemoteId, StopActionState>();
  const decisions = new Map<RemoteId, DecisionActionState>();
  /**
   * One token per attempt. A transport loss flips the visible phase to `unknown` but keeps the
   * token, so the late `unknownOutcome` result can still attach its receipt for recovery.
   */
  const stopTokens = new Map<RemoteId, object>();
  const decisionTokens = new Map<RemoteId, object>();
  const listeners = new Set<() => void>();
  const { stores } = options;

  function publish(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function putStop(state: StopActionState): void {
    bounded(stops, state.runId, state, maxEntries);
    publish();
  }

  function putDecision(state: DecisionActionState): void {
    bounded(decisions, state.decisionId, state, maxEntries);
    publish();
  }

  function clearAll(): void {
    stops.clear();
    decisions.clear();
    stopTokens.clear();
    decisionTokens.clear();
    publish();
  }

  function markDecisionResolved(decisionId: RemoteId, allow: boolean | null): void {
    if (allow === null) {
      stores.runs.markDecisionExternallyResolved(decisionId);
    } else {
      stores.runs.onDecisionResolved(decisionId, allow);
    }
    stores.host.removePendingDecision(decisionId);
  }

  /** True when the authoritative store already shows the run is no longer running. */
  function runEnded(runId: RemoteId): boolean {
    const run = stores.runs.getState().runsById[runId];
    return run !== undefined && run.status !== "running";
  }

  function decisionResolved(decisionId: RemoteId): boolean {
    return stores.runs.getState().decisionsById[decisionId]?.status === "resolved";
  }

  function reconcile(): boolean {
    let changed = false;
    for (const [runId, state] of [...stops]) {
      if (isLocked(state.phase) && runEnded(runId)) {
        stops.set(runId, { ...state, phase: "done", errorCode: null, message: "运行已结束" });
        changed = true;
      }
    }
    for (const [decisionId, state] of [...decisions]) {
      if (isLocked(state.phase) && decisionResolved(decisionId)) {
        decisions.set(decisionId, { ...state, phase: "done", errorCode: null, message: "决策已生效" });
        changed = true;
      }
    }
    return changed;
  }

  function reconcileAndPublish(): void {
    if (reconcile()) {
      publish();
    }
  }

  // Store-driven: a `run.stopped` / `*.resolved` event (or snapshot) settles a pending action.
  stores.runs.subscribe(reconcileAndPublish);

  async function executeStop(runId: RemoteId, retryReceipt?: WriteActionReceipt): Promise<ActionStartOutcome> {
    const hostId = options.getHostId();
    if (hostId === null) {
      return { started: false, reason: NO_HOST };
    }
    const inFlight: StopActionState = {
      runId,
      phase: "submitting",
      hostId,
      receipt: retryReceipt ?? null,
      errorCode: null,
      message: "正在停止…"
    };
    const token = {};
    stopTokens.set(runId, token);
    putStop(inFlight);

    const outcome = await options.writes.stopRun(
      retryReceipt === undefined ? { runId } : { runId, retryReceipt }
    );
    if (stopTokens.get(runId) !== token || options.getHostId() !== hostId) {
      return { started: true, reason: "操作期间主机或状态已变化，结果已丢弃" };
    }
    if (outcome.ok) {
      putStop({ ...inFlight, phase: "done", receipt: outcome.receipt, message: "服务端已确认停止请求" });
    } else if (outcome.error.unknownOutcome === true) {
      putStop({
        ...inFlight,
        phase: "unknown",
        receipt: outcome.receipt ?? inFlight.receipt,
        message: STOP_UNKNOWN
      });
    } else if (outcome.error.code === "duplicate_request" && inFlight.receipt !== null) {
      // The host already saw this key; only the store/snapshot can say what happened.
      putStop({ ...inFlight, phase: "unknown", message: STOP_UNKNOWN });
    } else {
      putStop({
        ...inFlight,
        phase: "error",
        receipt: outcome.receipt ?? inFlight.receipt,
        errorCode: outcome.error.code,
        message: outcome.error.message
      });
    }
    reconcileAndPublish();
    return { started: true };
  }

  async function executeDecision(
    decisionId: RemoteId,
    kind: DecisionKind,
    allow: boolean,
    retryReceipt?: WriteActionReceipt
  ): Promise<ActionStartOutcome> {
    const hostId = options.getHostId();
    if (hostId === null) {
      return { started: false, reason: NO_HOST };
    }
    const inFlight: DecisionActionState = {
      decisionId,
      kind,
      allow,
      phase: "submitting",
      hostId,
      receipt: retryReceipt ?? null,
      errorCode: null,
      message: "正在提交…"
    };
    const token = {};
    decisionTokens.set(decisionId, token);
    putDecision(inFlight);

    const request = retryReceipt === undefined ? { decisionId, allow } : { decisionId, allow, retryReceipt };
    const outcome =
      kind === "permission"
        ? await options.writes.respondPermission(request)
        : await options.writes.respondAuthentication(request);
    if (decisionTokens.get(decisionId) !== token || options.getHostId() !== hostId) {
      return { started: true, reason: "操作期间主机或状态已变化，结果已丢弃" };
    }
    if (outcome.ok) {
      putDecision({ ...inFlight, phase: "done", receipt: outcome.receipt, message: allow ? "已允许" : "已拒绝" });
      markDecisionResolved(decisionId, allow);
    } else if (outcome.error.unknownOutcome === true) {
      putDecision({
        ...inFlight,
        phase: "unknown",
        receipt: outcome.receipt ?? inFlight.receipt,
        message: DECISION_UNKNOWN
      });
    } else if (outcome.error.code === "duplicate_request" && inFlight.receipt !== null) {
      putDecision({ ...inFlight, phase: "unknown", message: DECISION_UNKNOWN });
    } else if (outcome.error.code === "not_found" || outcome.error.code === "conflict") {
      putDecision({
        ...inFlight,
        phase: "error",
        receipt: outcome.receipt ?? inFlight.receipt,
        errorCode: outcome.error.code,
        message: DECISION_EXTERNAL
      });
      markDecisionResolved(decisionId, null);
    } else {
      putDecision({
        ...inFlight,
        phase: "error",
        receipt: outcome.receipt ?? inFlight.receipt,
        errorCode: outcome.error.code,
        message: outcome.error.message
      });
    }
    reconcileAndPublish();
    return { started: true };
  }

  return {
    stopState(runId) {
      return stops.get(runId) ?? null;
    },

    decisionState(decisionId) {
      return decisions.get(decisionId) ?? null;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    stopRun(runId) {
      if (isLocked(stops.get(runId)?.phase)) {
        return Promise.resolve({ started: false, reason: STOP_LOCKED });
      }
      return executeStop(runId);
    },

    respondDecision(decisionId, kind, allow) {
      if (isLocked(decisions.get(decisionId)?.phase)) {
        return Promise.resolve({ started: false, reason: DECISION_LOCKED });
      }
      return executeDecision(decisionId, kind, allow);
    },

    async confirmStop(runId) {
      const before = stops.get(runId);
      if (before === undefined || before.phase !== "unknown") {
        return { ok: true, message: "没有待确认的停止操作" };
      }
      await options.refreshSnapshot();
      reconcileAndPublish();
      const after = stops.get(runId);
      if (after === undefined || after.phase !== "unknown") {
        return { ok: true, message: "已通过快照确认状态" };
      }
      if (after.receipt === null) {
        return { ok: false, message: "缺少原请求凭据，无法安全重试；请刷新后核对" };
      }
      // Same key, explicit operator action: the host's at-most-once guard decides.
      await executeStop(runId, after.receipt);
      const final = stops.get(runId);
      return {
        ok: final?.phase === "done",
        message: final?.message ?? "状态已变化"
      };
    },

    async confirmDecision(decisionId) {
      const before = decisions.get(decisionId);
      if (before === undefined || before.phase !== "unknown") {
        return { ok: true, message: "没有待确认的决策" };
      }
      await options.refreshSnapshot();
      reconcileAndPublish();
      const after = decisions.get(decisionId);
      if (after === undefined || after.phase !== "unknown") {
        return { ok: true, message: "已通过快照确认状态" };
      }
      if (after.receipt === null) {
        return { ok: false, message: "缺少原请求凭据，无法安全重试；请刷新后核对" };
      }
      await executeDecision(decisionId, after.kind, after.allow, after.receipt);
      const final = decisions.get(decisionId);
      return {
        ok: final?.phase === "done" || final?.errorCode === "not_found" || final?.errorCode === "conflict",
        message: final?.message ?? "状态已变化"
      };
    },

    reconcileFromStores() {
      reconcileAndPublish();
    },

    onTransportLost() {
      let changed = false;
      for (const [runId, state] of [...stops]) {
        if (state.phase === "submitting") {
          stops.set(runId, { ...state, phase: "unknown", message: STOP_UNKNOWN });
          changed = true;
        }
      }
      for (const [decisionId, state] of [...decisions]) {
        if (state.phase === "submitting") {
          decisions.set(decisionId, { ...state, phase: "unknown", message: DECISION_UNKNOWN });
          changed = true;
        }
      }
      if (changed) publish();
    },

    onHostChanged(previousHostId, nextHostId) {
      void previousHostId;
      void nextHostId;
      if (stops.size === 0 && decisions.size === 0) return;
      clearAll();
    },

    onSessionEnded() {
      if (stops.size === 0 && decisions.size === 0) return;
      clearAll();
    }
  };
}
