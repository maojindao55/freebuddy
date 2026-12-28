/**
 * W5 (M5 mini program): typed run controls, stream rendering and decision cards.
 *
 * Three layers:
 * - unit: `writeRpc` (gate, entropy, ACK validation, same-key recovery), `actionFlow` (single
 *   flight, unknown-outcome lock, snapshot-first confirmation) and `runStore` (bounded streaming);
 * - composition: the production `createAdminConnection` on the fake socket, so frames, the write
 *   allowlist, disconnect handling and the store-driven settlement are the shipped ones;
 * - page: the chat controller only ever reaches the wire through the App-owned flows.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createHostTargetRegistry } from "../miniprogram/config/hostTarget";
import { createChatController, type ChatPageData } from "../miniprogram/pages/chat/controller";
import { createHomeController, type HomePageData } from "../miniprogram/pages/home/controller";
import { createActionFlow } from "../miniprogram/services/actionFlow";
import { createAdminConnection } from "../miniprogram/services/adminConnection";
import { createOperatorTokenSession } from "../miniprogram/services/adminSession";
import type { AuthSession } from "../miniprogram/services/authSession";
import type { DevConnectController } from "../miniprogram/services/devConnect";
import { buildConversationListView } from "../miniprogram/services/pageViews";
import { createMemoryResumeCursorStorage } from "../miniprogram/services/resumeCursorStorage";
import { createConversationCreateFlow } from "../miniprogram/services/conversationCreateFlow";
import type { RpcClient, RpcResult } from "../miniprogram/services/rpcClient";
import {
  CONVERSATION_WRITE_ALLOWLIST,
  createWriteRpcApi,
  isValidRemoteId,
  type DecisionRespondAck,
  type RunStopAck,
  type SecureEntropy,
  type WriteActionOutcome,
  type WriteActionReceipt,
  type WriteRpcApi
} from "../miniprogram/services/writeRpc";
import { createAdminStores } from "../miniprogram/stores/adminStores";
import { MAX_STREAM_ITEMS_PER_RUN, createRunStore } from "../miniprogram/stores/runStore";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import {
  ISOTIME,
  adminAuthOkFrame,
  conversationSummary,
  createManualScheduler,
  createSocketHub,
  createTestIdFactory,
  eventFrame,
  rpcFailureFrame,
  rpcResponseFrame,
  sentFrames,
  snapshotPayload
} from "./helpers/fakeTransport";

const HOST = "host-1";
const TOKEN = "local-dev-token";
const URL = "ws://127.0.0.1:8080/v1/ws/admin";
const RUN = "run-1";
const CONVERSATION = "c1";
const DECISION = "dec-1";

async function tick(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function countingEntropy(): SecureEntropy & { readonly calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    async randomBytes(length) {
      calls += 1;
      const bytes = new Uint8Array(length);
      bytes.fill(calls);
      return bytes;
    }
  };
}

// ---------------------------------------------------------------------------------------------
// writeRpc
// ---------------------------------------------------------------------------------------------

interface RecordedRequest {
  readonly method: string;
  readonly hostId: string;
  readonly params: unknown;
  readonly options: { readonly idempotencyKey?: string; readonly expiresAt?: string } | undefined;
}

function fakeClient(answer: (method: string) => RpcResult<unknown>): RpcClient & { readonly calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const client = {
    calls,
    async request(method: string, hostId: string, params: unknown, options?: RecordedRequest["options"]) {
      calls.push({ method, hostId, params, options });
      return answer(method);
    },
    settle: () => false,
    settleError: () => false,
    rejectAll: () => undefined,
    rejectAllForHost: () => undefined,
    pendingCount: () => 0,
    dispose: () => undefined
  };
  return client as unknown as RpcClient & { readonly calls: RecordedRequest[] };
}

function writesWith(
  answer: (method: string) => RpcResult<unknown>,
  overrides: { canWrite?: () => boolean; entropy?: SecureEntropy; hostId?: string | null; isoNow?: () => string } = {}
) {
  const client = fakeClient(answer);
  const entropy = overrides.entropy ?? countingEntropy();
  const writes = createWriteRpcApi({
    client,
    getHostId: () => (overrides.hostId === undefined ? HOST : overrides.hostId),
    entropy,
    canWrite: overrides.canWrite ?? (() => true),
    isoNow: overrides.isoNow ?? (() => ISOTIME)
  });
  return { client, writes, entropy };
}

describe("W5 typed write seam", () => {
  test("allowlists conversation writes and turn controls", () => {
    assert.deepEqual([...CONVERSATION_WRITE_ALLOWLIST].sort(), [
      "authentication.respond",
      "brief.generate",
      "butler.dispatch.cancel",
      "butler.inbox.resolve",
      "butler.memory.delete",
      "butler.memory.upsert",
      "butler.session.ensure",
      "butler.settings.set",
      "butler.worktree.apply",
      "butler.worktree.cleanup",
      "conversation.create",
      "conversation.markRead",
      "conversation.send",
      "conversation.setModel",
      "permission.respond",
      "run.stop",
      "scheduledSend.cancel",
      "scheduledSend.sendNow",
      "scheduledSend.set"
    ]);
  });

  test("a closed gate mints no key and frames nothing for every write", async () => {
    const entropy = countingEntropy();
    const { client, writes } = writesWith(() => ({ ok: true, value: {} }), { canWrite: () => false, entropy });
    const outcomes = [
      await writes.createConversation({ projectId: "project_1", agentId: "agent_1" }),
      await writes.setConversationModel({ conversationId: CONVERSATION, modelId: "a".repeat(64) }),
      await writes.markConversationRead({ conversationId: CONVERSATION }),
      await writes.stopRun({ runId: RUN }),
      await writes.respondPermission({ decisionId: DECISION, allow: true }),
      await writes.respondAuthentication({ decisionId: DECISION, allow: false }),
      await writes.generateDailyBrief({ localDate: "2026-12-10" }),
      await writes.ensureButlerSession({}),
      await writes.resolveButlerInbox({ id: "inb_1", action: "approve" }),
      await writes.cancelButlerDispatch({ dispatchId: "disp_1" }),
      await writes.applyButlerWorktree({ dispatchId: "disp_1" }),
      await writes.cleanupButlerWorktree({ dispatchId: "disp_1" }),
      await writes.upsertButlerMemory({ title: "Rule", content: "Details" }),
      await writes.deleteButlerMemory({ id: "mem_1" }),
      await writes.setButlerSettings({ replyMode: "attention_only" }),
      await writes.setScheduledSend({ conversationId: CONVERSATION, content: "later", triggerKind: "delay", delayMs: 900_000 }),
      await writes.cancelScheduledSend({ conversationId: CONVERSATION }),
      await writes.sendScheduledNow({ conversationId: CONVERSATION })
    ];
    for (const outcome of outcomes) {
      assert.equal(outcome.ok, false);
      assert.equal(outcome.ok === false && outcome.error.code, "method_not_allowed");
      assert.equal(outcome.receipt, null);
    }
    assert.equal(client.calls.length, 0);
    assert.equal(entropy.calls(), 0);
  });

  test("accepts leading dash/underscore RemoteIds while rejecting leading dot/colon/whitespace IDs", async () => {
    const dashId = "-Qn4-xb6KuiQ4-_PdGucd";
    const underscoreId = "_iJg-n6c_QrfEH6P2Zouy";
    assert.equal(isValidRemoteId(dashId), true);
    assert.equal(isValidRemoteId(underscoreId), true);
    for (const bad of [".hidden", "..", ":colon", "bad id", ""]) {
      assert.equal(isValidRemoteId(bad), false, `expected ${bad} to be rejected`);
    }

    const { client, writes } = writesWith((method) => {
      if (method === "conversation.send") {
        return { ok: true, value: { conversationId: dashId, messageId: "_msg_1", runId: "-run_1" } };
      }
      return { ok: true, value: { conversationId: dashId, readAt: ISOTIME } };
    });

    const sent = await writes.sendText({ conversationId: dashId, content: "ping" });
    assert.equal(sent.ok, true);
    const marked = await writes.markConversationRead({ conversationId: dashId });
    assert.equal(marked.ok, true);
    assert.deepEqual(
      client.calls.map((call) => call.method),
      ["conversation.send", "conversation.markRead"]
    );
  });

  test("a timed-out create is confirmed with the original request and key", async () => {
    const created = { conversationId: "conv_new", projectId: "project_1", title: "New", createdAt: new Date().toISOString() };
    let attempts = 0;
    const { client, writes } = writesWith(() => {
      if (++attempts === 1) return { ok: false, error: { code: "rpc_timeout", message: "timeout", retryable: false } };
      return { ok: true, value: created };
    }, { isoNow: () => new Date().toISOString() });
    const store = createAdminStores().conversations;
    const flow = createConversationCreateFlow(writes, store);
    flow.create({ projectId: "project_1", agentId: "agent_1", title: "New" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(flow.getState().phase, "unknown");
    flow.create({ projectId: "project_2", agentId: "agent_2" });
    assert.equal(client.calls.length, 1);
    flow.confirm();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(flow.getState(), { phase: "created", ack: created });
    assert.equal(client.calls.length, 2);
    assert.equal(client.calls[1].options?.idempotencyKey, client.calls[0].options?.idempotencyKey);
    assert.deepEqual(client.calls[1].params, client.calls[0].params);
    assert.equal(store.getState().items[0]?.conversationId, created.conversationId);
  });

  test("missing secure entropy refuses the write locally", async () => {
    const { client, writes } = writesWith(() => ({ ok: true, value: {} }), {
      entropy: { randomBytes: async () => null }
    });
    const outcome = await writes.stopRun({ runId: RUN });
    assert.equal(outcome.ok, false);
    assert.equal(client.calls.length, 0);
  });

  test("run.stop sends one fresh 128-bit key with an expiry and validates the ACK", async () => {
    const { client, writes } = writesWith(() => ({ ok: true, value: { runId: RUN, status: "stopped" } }));
    const outcome = await writes.stopRun({ runId: RUN });
    assert.equal(outcome.ok, true);
    assert.equal(client.calls.length, 1);
    const [call] = client.calls;
    assert.equal(call.method, "run.stop");
    assert.equal(call.hostId, HOST);
    assert.deepEqual(call.params, { runId: RUN });
    assert.match(call.options?.idempotencyKey ?? "", /^[A-Za-z0-9_-]{22}$/);
    assert.ok(Date.parse(call.options?.expiresAt ?? "") > Date.parse(ISOTIME));
    assert.equal(outcome.receipt?.idempotencyKey, call.options?.idempotencyKey);
    assert.equal(outcome.receipt?.hostId, HOST);
  });

  test("a mismatched ACK keeps the receipt and reports an unknown outcome", async () => {
    const { writes } = writesWith(() => ({ ok: true, value: { runId: "other-run", status: "stopped" } }));
    const outcome = await writes.stopRun({ runId: RUN });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.error.unknownOutcome, true);
    assert.notEqual(outcome.receipt, null);
  });

  test("decisions route to their own method and reject malformed input before the wire", async () => {
    const { client, writes } = writesWith(() => ({ ok: true, value: { decisionId: DECISION, resolved: true } }));
    assert.equal((await writes.respondPermission({ decisionId: DECISION, allow: true })).ok, true);
    assert.equal((await writes.respondAuthentication({ decisionId: DECISION, allow: false })).ok, true);
    assert.deepEqual(
      client.calls.map((call) => [call.method, call.params]),
      [
        ["permission.respond", { decisionId: DECISION, allow: true }],
        ["authentication.respond", { decisionId: DECISION, allow: false }]
      ]
    );
    const keys = new Set(client.calls.map((call) => call.options?.idempotencyKey));
    assert.equal(keys.size, 2, "each confirmed action gets its own key");

    const bad = await writes.respondPermission({ decisionId: DECISION, allow: "yes" as unknown as boolean });
    assert.equal(bad.ok, false);
    const badId = await writes.stopRun({ runId: "../etc" });
    assert.equal(badId.ok, false);
    assert.equal(client.calls.length, 2);
  });

  test("an explicit recovery replays the original key and never mints a new one", async () => {
    const entropy = countingEntropy();
    const { client, writes } = writesWith(() => ({ ok: true, value: { runId: RUN, status: "stopped" } }), { entropy });
    const first = await writes.stopRun({ runId: RUN });
    assert.ok(first.receipt);
    const minted = entropy.calls();

    const retry = await writes.stopRun({ runId: RUN, retryReceipt: first.receipt });
    assert.equal(retry.ok, true);
    assert.equal(entropy.calls(), minted, "no new entropy for a recovery");
    assert.equal(client.calls[1].options?.idempotencyKey, first.receipt.idempotencyKey);

    const foreign: WriteActionReceipt = { ...first.receipt, hostId: "host-2" };
    const refused = await writes.stopRun({ runId: RUN, retryReceipt: foreign });
    assert.equal(refused.ok, false);
    const malformed: WriteActionReceipt = { ...first.receipt, idempotencyKey: "short" };
    assert.equal((await writes.stopRun({ runId: RUN, retryReceipt: malformed })).ok, false);
    assert.equal(client.calls.length, 2, "a foreign or malformed receipt never reaches the wire");
  });
});

// ---------------------------------------------------------------------------------------------
// runStore
// ---------------------------------------------------------------------------------------------

describe("W5 run store streaming", () => {
  test("appends text, upgrades a tool call in place and ignores replayed indexes", () => {
    const runs = createRunStore();
    runs.onRunStarted({ runId: RUN, conversationId: CONVERSATION });
    runs.onRunStream({ runId: RUN, index: 0, item: { kind: "text", role: "assistant", content: "Hel", append: true } });
    runs.onRunStream({ runId: RUN, index: 1, item: { kind: "text", role: "assistant", content: "lo", append: true } });
    runs.onRunStream({ runId: RUN, index: 1, item: { kind: "text", role: "assistant", content: "lo", append: true } });
    runs.onRunStream({ runId: RUN, index: 2, item: { kind: "tool-call", id: "t1", tool: "edit", status: "pending", inputPreview: "a.ts" } });
    runs.onRunStream({ runId: RUN, index: 3, item: { kind: "tool-call", id: "t1", tool: "edit", status: "completed" } });

    const run = runs.latestRunForConversation(CONVERSATION);
    assert.ok(run);
    assert.equal(run.items.length, 2);
    assert.deepEqual(run.items[0], { kind: "text", role: "assistant", content: "Hello", append: true });
    const tool = run.items[1];
    assert.equal(tool.kind, "tool-call");
    assert.equal(tool.kind === "tool-call" && tool.status, "completed");
    assert.equal(tool.kind === "tool-call" && tool.inputPreview, "a.ts", "an update without a preview keeps it");
    assert.equal(run.lastIndex, 3);
  });

  test("keeps a bounded window and terminal events end the run", () => {
    const runs = createRunStore();
    runs.onRunStarted({ runId: RUN, conversationId: CONVERSATION });
    runs.onRunStream({ runId: RUN, index: 0, item: { kind: "text", role: "assistant", content: "Reply" } });
    for (let i = 1; i < MAX_STREAM_ITEMS_PER_RUN + 20; i += 1) {
      runs.onRunStream({ runId: RUN, index: i, item: { kind: "command", command: `cmd-${i}` } });
    }
    const retained = runs.latestRunForConversation(CONVERSATION)?.items;
    assert.equal(retained?.length, MAX_STREAM_ITEMS_PER_RUN);
    assert.equal(retained?.[0]?.kind, "text", "tool activity must preserve the streamed reply");
    runs.onRunFailed({ runId: RUN, conversationId: CONVERSATION, message: "boom" });
    assert.equal(runs.latestRunForConversation(CONVERSATION)?.status, "failed");
    assert.equal(runs.latestRunForConversation(CONVERSATION)?.errorMessage, "boom");
  });

  test("a snapshot ends runs and resolves decisions that are no longer reported", () => {
    const runs = createRunStore();
    runs.onRunStarted({ runId: RUN, conversationId: CONVERSATION });
    runs.onDecisionRequested({ decisionId: DECISION, kind: "permission", runId: RUN, conversationId: CONVERSATION, summary: "ok?" });
    runs.replaceFromSnapshot({ baseSeq: 9 } as never);
    assert.equal(runs.getState().runsById[RUN]?.status, "finished");
    assert.equal(runs.getState().decisionsById[DECISION]?.status, "resolved");
  });
});

// ---------------------------------------------------------------------------------------------
// actionFlow
// ---------------------------------------------------------------------------------------------

type StopOutcome = WriteActionOutcome<RunStopAck>;
type DecisionOutcome = WriteActionOutcome<DecisionRespondAck>;

function receipt(key = "AAAAAAAAAAAAAAAAAAAAAA"): WriteActionReceipt {
  return { idempotencyKey: key, expiresAt: "2026-09-14T10:00:30.000Z", hostId: HOST };
}

function unknownStop(): StopOutcome {
  return {
    ok: false,
    error: { code: "internal_error", message: "gone", retryable: false, unknownOutcome: true },
    receipt: receipt()
  };
}

function actionFixture() {
  const stores = createAdminStores();
  stores.runs.onRunStarted({ runId: RUN, conversationId: CONVERSATION });
  stores.runs.onDecisionRequested({ decisionId: DECISION, kind: "permission", runId: RUN, conversationId: CONVERSATION, summary: "Allow?" });
  const stopCalls: Array<{ runId: string; retryReceipt?: WriteActionReceipt }> = [];
  const decisionCalls: Array<{ method: string; decisionId: string; allow: boolean; retryReceipt?: WriteActionReceipt }> = [];
  let pendingStop = deferred<StopOutcome>();
  let pendingDecision = deferred<DecisionOutcome>();
  let hostId: string | null = HOST;
  let snapshots = 0;
  let onSnapshot: () => void = () => undefined;
  const writes: WriteRpcApi = {
    createConversation: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    setConversationModel: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    sendText: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    markConversationRead: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    generateDailyBrief: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    ensureButlerSession: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    resolveButlerInbox: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    cancelButlerDispatch: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    applyButlerWorktree: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    cleanupButlerWorktree: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    upsertButlerMemory: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    deleteButlerMemory: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    setButlerSettings: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    setScheduledSend: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    cancelScheduledSend: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    sendScheduledNow: async () => ({ ok: false, error: { code: "method_not_allowed", message: "", retryable: false }, receipt: null }),
    stopRun(request) {
      stopCalls.push(request);
      return pendingStop.promise;
    },
    respondPermission(request) {
      decisionCalls.push({ method: "permission.respond", ...request });
      return pendingDecision.promise;
    },
    respondAuthentication(request) {
      decisionCalls.push({ method: "authentication.respond", ...request });
      return pendingDecision.promise;
    }
  };
  const actions = createActionFlow({
    writes,
    getHostId: () => hostId,
    stores,
    refreshSnapshot: async () => {
      snapshots += 1;
      onSnapshot();
      return true;
    }
  });
  return {
    stores,
    actions,
    stopCalls,
    decisionCalls,
    answerStop(outcome: StopOutcome) {
      const current = pendingStop;
      pendingStop = deferred<StopOutcome>();
      current.resolve(outcome);
    },
    answerDecision(outcome: DecisionOutcome) {
      const current = pendingDecision;
      pendingDecision = deferred<DecisionOutcome>();
      current.resolve(outcome);
    },
    setHost(next: string | null) {
      hostId = next;
    },
    snapshots: () => snapshots,
    onSnapshot(fn: () => void) {
      onSnapshot = fn;
    }
  };
}

describe("W5 action flow", () => {
  test("a second stop tap while one is in flight never reaches the write seam", async () => {
    const f = actionFixture();
    const first = f.actions.stopRun(RUN);
    const second = await f.actions.stopRun(RUN);
    assert.equal(second.started, false);
    assert.equal(f.stopCalls.length, 1);
    f.answerStop({ ok: true, ack: { runId: RUN, status: "stopped" }, receipt: receipt() });
    await first;
    assert.equal(f.actions.stopState(RUN)?.phase, "done");
  });

  test("an unknown stop is locked until confirmed; a snapshot that shows the run ended settles it without a replay", async () => {
    const f = actionFixture();
    const pending = f.actions.stopRun(RUN);
    f.answerStop(unknownStop());
    await pending;
    assert.equal(f.actions.stopState(RUN)?.phase, "unknown");
    assert.equal((await f.actions.stopRun(RUN)).started, false, "no new key while the outcome is unknown");

    f.onSnapshot(() => f.stores.runs.onRunStopped({ runId: RUN, conversationId: CONVERSATION }));
    const confirmed = await f.actions.confirmStop(RUN);
    assert.equal(confirmed.ok, true);
    assert.equal(f.snapshots(), 1);
    assert.equal(f.stopCalls.length, 1, "the snapshot answered; nothing was replayed");
    assert.equal(f.actions.stopState(RUN)?.phase, "done");
  });

  test("when the snapshot still shows the run, confirmation replays the same receipt once", async () => {
    const f = actionFixture();
    const pending = f.actions.stopRun(RUN);
    f.answerStop(unknownStop());
    await pending;

    const confirming = f.actions.confirmStop(RUN);
    await tick();
    assert.equal(f.stopCalls.length, 2);
    assert.deepEqual(f.stopCalls[1].retryReceipt, receipt(), "same key, explicit recovery");
    f.answerStop({ ok: true, ack: { runId: RUN, status: "stopped" }, receipt: receipt() });
    assert.equal((await confirming).ok, true);
  });

  test("a transport loss flips an in-flight stop to unknown and the late receipt is still kept", async () => {
    const f = actionFixture();
    const pending = f.actions.stopRun(RUN);
    f.actions.onTransportLost();
    assert.equal(f.actions.stopState(RUN)?.phase, "unknown");
    assert.equal(f.actions.stopState(RUN)?.receipt, null);
    f.answerStop(unknownStop());
    await pending;
    assert.deepEqual(f.actions.stopState(RUN)?.receipt, receipt());
  });

  test("a store run.stopped event settles an unknown stop on its own", async () => {
    const f = actionFixture();
    const pending = f.actions.stopRun(RUN);
    f.answerStop(unknownStop());
    await pending;
    f.stores.runs.onRunStopped({ runId: RUN, conversationId: CONVERSATION });
    assert.equal(f.actions.stopState(RUN)?.phase, "done");
  });

  test("a decision ACK resolves it in both stores", async () => {
    const f = actionFixture();
    f.stores.host.upsertPendingDecision({ decisionId: DECISION, kind: "permission", runId: RUN, conversationId: CONVERSATION, summary: "Allow?" });
    const pending = f.actions.respondDecision(DECISION, "permission", true);
    assert.equal((await f.actions.respondDecision(DECISION, "permission", false)).started, false);
    f.answerDecision({ ok: true, ack: { decisionId: DECISION, resolved: true }, receipt: receipt() });
    await pending;
    assert.equal(f.decisionCalls.length, 1);
    assert.equal(f.stores.runs.getState().decisionsById[DECISION]?.status, "resolved");
    assert.equal(f.stores.runs.getState().decisionsById[DECISION]?.allow, true);
    assert.equal(f.stores.host.getState().pendingDecisions.length, 0);
  });

  test("not_found / conflict means another surface already handled the decision", async () => {
    for (const code of ["not_found", "conflict"] as const) {
      const f = actionFixture();
      const pending = f.actions.respondDecision(DECISION, "authentication", false);
      f.answerDecision({ ok: false, error: { code, message: code, retryable: false }, receipt: receipt() });
      await pending;
      assert.equal(f.decisionCalls[0].method, "authentication.respond");
      assert.equal(f.actions.decisionState(DECISION)?.phase, "error");
      assert.equal(f.stores.runs.getState().decisionsById[DECISION]?.status, "resolved");
      assert.equal(f.stores.runs.getState().decisionsById[DECISION]?.allow, undefined, "outcome not invented");
    }
  });

  test("a host switch drops every entry and a late result is discarded", async () => {
    const f = actionFixture();
    const pending = f.actions.stopRun(RUN);
    f.setHost("host-2");
    f.actions.onHostChanged(HOST, "host-2");
    assert.equal(f.actions.stopState(RUN), null);
    f.answerStop({ ok: true, ack: { runId: RUN, status: "stopped" }, receipt: receipt() });
    const outcome = await pending;
    assert.ok(outcome.reason);
    assert.equal(f.actions.stopState(RUN), null);
  });
});

// ---------------------------------------------------------------------------------------------
// Composition: production admin connection on the fake socket
// ---------------------------------------------------------------------------------------------

const READ_METHODS = new Set(["sync.snapshot", "message.list", "conversation.list", "conversation.models", "host.status", "conversation.get"]);

function activeSnapshot(baseSeq: number, withRun: boolean) {
  return snapshotPayload(HOST, baseSeq, {
    conversations: [conversationSummary({ conversationId: CONVERSATION, title: "Alpha" })],
    activeRuns: withRun ? [{ runId: RUN, conversationId: CONVERSATION, status: "running", startedAt: ISOTIME }] : [],
    pendingDecisions: withRun
      ? [{ decisionId: DECISION, kind: "permission", runId: RUN, conversationId: CONVERSATION, summary: "Allow edit?", tool: "edit" }]
      : []
  });
}

function writableHarness(onMessageList?: () => unknown) {
  const hub = createSocketHub();
  const scheduler = createManualScheduler();
  const stores = createAdminStores();
  const hostTarget = createHostTargetRegistry();
  const entropy = countingEntropy();
  let gate = true;
  let snapshotHasRun = true;
  let seq = 7;
  const answered = new Set<string>();
  const connection = createAdminConnection({
    adminSocketUrl: URL,
    clientVersion: "0.0.0",
    createSocket: (url) => hub.createSocket(url),
    scheduler,
    isoNow: () => ISOTIME,
    nextId: createTestIdFactory(),
    random: () => 0.5,
    tokenSession: createOperatorTokenSession(),
    hostTarget,
    stores,
    resumeStorage: createMemoryResumeCursorStorage(),
    entropy,
    canWrite: () => gate
  });

  function requests(method: string) {
    return hub.tasks.flatMap((task) =>
      sentFrames(task).filter(
        (frame) => frame.type === "rpc.request" && (frame.payload as { method?: string }).method === method
      )
    );
  }

  async function pumpReads(): Promise<void> {
    for (let round = 0; round < 6; round += 1) {
      const outstanding = sentFrames(hub.last()).filter((frame) => {
        const payload = frame.payload as { method?: string };
        return frame.type === "rpc.request" && !answered.has(frame.id as string) && READ_METHODS.has(payload.method ?? "");
      });
      if (outstanding.length === 0) break;
      for (const frame of outstanding) {
        const method = (frame.payload as { method: string }).method;
        answered.add(frame.id as string);
        const result =
          method === "sync.snapshot"
            ? activeSnapshot(seq, snapshotHasRun)
            : method === "host.status"
              ? {
                  hostId: HOST,
                  displayName: "FreeBuddy 主机",
                  online: true,
                  appVersion: "0.9.10",
                  protocolVersion: 1,
                  remoteEnabled: true,
                  activeRunCount: snapshotHasRun ? 1 : 0,
                  pendingDecisionCount: snapshotHasRun ? 1 : 0,
                  activeTerminalCount: 0,
                  serverTime: "2026-09-14T10:00:05.000Z"
                }
              : method === "message.list"
                ? (onMessageList ? onMessageList() : { items: [], nextCursor: null })
                : method === "conversation.models"
                  ? { models: [] }
                  : method === "conversation.list"
                    ? { items: [], nextCursor: null }
                    : {};
        hub.deliver(rpcResponseFrame(HOST, frame.id as string, result));
      }
      await tick();
    }
    await tick();
  }

  return {
    hub,
    scheduler,
    stores,
    connection,
    entropy,
    requests,
    pumpReads,
    setGate(value: boolean) {
      gate = value;
    },
    setSnapshotHasRun(value: boolean) {
      snapshotHasRun = value;
    },
    event(name: string, data: unknown) {
      seq += 1;
      hub.deliver(eventFrame(HOST, name, seq, data));
    },
    async boot() {
      connection.setToken(TOKEN);
      connection.setHostId(HOST);
      connection.connect("test");
      hub.last().fireOpen();
      hub.deliver(adminAuthOkFrame());
      await pumpReads();
    }
  };
}

describe("W5 composition on the production connection", () => {
  test("the snapshot materialises the live run and the pending decision", async () => {
    const h = writableHarness();
    await h.boot();
    assert.equal(h.connection.canWrite(), true);
    assert.equal(h.stores.runs.latestRunForConversation(CONVERSATION)?.status, "running");
    assert.equal(h.stores.runs.decisionsForConversation(CONVERSATION)[0]?.status, "pending");
    assert.equal(h.stores.host.getState().pendingDecisions.length, 1);
  });

  test("run.stop frames one keyed request and the ACK plus run.stopped settle it", async () => {
    const h = writableHarness();
    await h.boot();
    const pending = h.connection.actions.stopRun(RUN);
    await tick();
    assert.equal((await h.connection.actions.stopRun(RUN)).started, false);
    const [frame] = h.requests("run.stop");
    assert.ok(frame);
    assert.equal(h.requests("run.stop").length, 1);
    assert.equal(frame.hostId, HOST);
    assert.match(frame.idempotencyKey as string, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(typeof frame.expiresAt, "string");
    assert.deepEqual((frame.payload as { params: unknown }).params, { runId: RUN });

    h.hub.deliver(rpcResponseFrame(HOST, frame.id as string, { runId: RUN, status: "stopped" }));
    await pending;
    assert.equal(h.connection.actions.stopState(RUN)?.phase, "done");
    h.event("run.stopped", { runId: RUN, conversationId: CONVERSATION });
    assert.equal(h.stores.runs.latestRunForConversation(CONVERSATION)?.status, "stopped");
    assert.equal(h.stores.host.getState().activeRuns.length, 0);
  });

  test("a closed environment gate never frames a write or touches entropy", async () => {
    const h = writableHarness();
    await h.boot();
    h.setGate(false);
    assert.equal(h.connection.canWrite(), false);
    await h.connection.actions.stopRun(RUN);
    await h.connection.actions.respondDecision(DECISION, "permission", true);
    assert.equal(h.requests("run.stop").length, 0);
    assert.equal(h.requests("permission.respond").length, 0);
    assert.equal(h.entropy.calls(), 0);
    assert.equal(h.connection.actions.stopState(RUN)?.errorCode, "method_not_allowed");
  });

  test("a disconnect mid-stop is unknown; after reconnect a snapshot without the run settles it with no second frame", async () => {
    const h = writableHarness();
    await h.boot();
    const pending = h.connection.actions.stopRun(RUN);
    await tick();
    const [first] = h.requests("run.stop");
    assert.ok(first);

    h.hub.last().fireClose(1006, "network");
    await pending;
    const unknown = h.connection.actions.stopState(RUN);
    assert.equal(unknown?.phase, "unknown");
    assert.equal(unknown?.receipt?.idempotencyKey, first.idempotencyKey, "the receipt survives the drop");

    // Reconnect: the run finished on the desktop while the phone was away.
    h.setSnapshotHasRun(false);
    h.connection.connect("manual reconnect");
    assert.ok(h.hub.tasks.length >= 2, "a fresh socket was opened");
    h.hub.last().fireOpen();
    h.hub.deliver(adminAuthOkFrame());
    await h.pumpReads();

    const confirming = h.connection.actions.confirmStop(RUN);
    await tick();
    await h.pumpReads();
    const confirmed = await confirming;
    assert.equal(confirmed.ok, true);
    assert.equal(h.connection.actions.stopState(RUN)?.phase, "done");
    assert.equal(h.requests("run.stop").length, 1, "no replay once host truth says the run ended");
  });

  test("a disconnect mid-stop when the post-reconnect snapshot still shows the run replays the exact same idempotencyKey once", async () => {
    const h = writableHarness();
    await h.boot();
    const pending = h.connection.actions.stopRun(RUN);
    await tick();
    const [first] = h.requests("run.stop");
    assert.ok(first);
    const entropyCallsAfterFirst = h.entropy.calls();

    h.hub.last().fireClose(1006, "network");
    await pending;
    const unknown = h.connection.actions.stopState(RUN);
    assert.equal(unknown?.phase, "unknown");
    assert.equal(unknown?.receipt?.idempotencyKey, first.idempotencyKey);

    // Reconnect: the host never received the first run.stop, so the run is still active.
    h.setSnapshotHasRun(true);
    h.connection.connect("manual reconnect");
    assert.ok(h.hub.tasks.length >= 2, "a fresh socket was opened");
    h.hub.last().fireOpen();
    h.hub.deliver(adminAuthOkFrame());
    await h.pumpReads();

    const confirming = h.connection.actions.confirmStop(RUN);
    await tick();
    await h.pumpReads();
    const stopFrames = h.requests("run.stop");
    assert.equal(stopFrames.length, 2, "same-key replay is sent once after snapshot confirms run is still running");
    assert.equal(stopFrames[1].idempotencyKey, first.idempotencyKey, "same idempotencyKey replayed");
    assert.equal(h.entropy.calls(), entropyCallsAfterFirst, "no new entropy minted on recovery");

    h.hub.deliver(rpcResponseFrame(HOST, stopFrames[1].id as string, { runId: RUN, status: "stopped" }));
    const confirmed = await confirming;
    assert.equal(confirmed.ok, true);
    assert.equal(h.connection.actions.stopState(RUN)?.phase, "done");
  });

  test("approving a permission frames permission.respond and clears the card on ACK", async () => {
    const h = writableHarness();
    await h.boot();
    const pending = h.connection.actions.respondDecision(DECISION, "permission", true);
    await tick();
    const [frame] = h.requests("permission.respond");
    assert.ok(frame);
    assert.deepEqual((frame.payload as { params: unknown }).params, { decisionId: DECISION, allow: true });
    h.hub.deliver(rpcResponseFrame(HOST, frame.id as string, { decisionId: DECISION, resolved: true }));
    await pending;
    assert.equal(h.stores.runs.getState().decisionsById[DECISION]?.status, "resolved");
    assert.equal(h.stores.host.getState().pendingDecisions.length, 0);
  });

  test("a conflict from the host marks the decision handled elsewhere", async () => {
    const h = writableHarness();
    await h.boot();
    const pending = h.connection.actions.respondDecision(DECISION, "permission", false);
    await tick();
    const [frame] = h.requests("permission.respond");
    h.hub.deliver(rpcFailureFrame(HOST, frame.id as string, "conflict"));
    await pending;
    assert.equal(h.connection.actions.decisionState(DECISION)?.errorCode, "conflict");
    assert.equal(h.stores.runs.getState().decisionsById[DECISION]?.status, "resolved");
  });

  test("streamed events update the App store even with no page open", async () => {
    const h = writableHarness();
    await h.boot();
    h.event("run.stream", { runId: RUN, conversationId: CONVERSATION, index: 0, item: { kind: "text", role: "assistant", content: "Hi", append: true } });
    h.event("run.stream", { runId: RUN, conversationId: CONVERSATION, index: 1, item: { kind: "text", role: "assistant", content: " there", append: true } });
    h.event("permission.requested", { decisionId: "dec-2", kind: "permission", runId: RUN, conversationId: CONVERSATION, summary: "Run npm test?" });
    const run = h.stores.runs.latestRunForConversation(CONVERSATION);
    assert.equal(run?.items[0]?.kind === "text" && run.items[0].content, "Hi there");
    assert.equal(h.stores.runs.decisionsForConversation(CONVERSATION).length, 2);
    h.event("permission.resolved", { decisionId: "dec-2", allow: false });
    assert.equal(h.stores.runs.getState().decisionsById["dec-2"]?.status, "resolved");
  });
});

// ---------------------------------------------------------------------------------------------
// Chat page controller
// ---------------------------------------------------------------------------------------------

describe("W5 chat page controls", () => {
  async function chatFixture(onMessageList?: () => unknown) {
    const h = writableHarness(onMessageList);
    await h.boot();
    const runtime = createRecordingPageRuntime();
    const renders: ChatPageData[] = [];
    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: CONVERSATION,
      setData: (data) => renders.push(data)
    });
    controller.start();
    await h.pumpReads();
    return { h, runtime, controller, last: () => renders[renders.length - 1] };
  }

  test("renders the live run with a stop control and the pending decision card", async () => {
    const { h, last } = await chatFixture();
    h.event("run.stream", { runId: RUN, conversationId: CONVERSATION, index: 0, item: { kind: "thinking", content: "plan ".repeat(60) } });
    const view = last();
    assert.equal(view.canSend, true);
    assert.equal(view.activeRun?.isRunning, true);
    assert.equal(view.activeRun?.canStop, true);
    assert.equal(view.activeRun?.statusLabel, "运行中");
    assert.equal(view.messages.find(message => message.id === view.activeRun?.replyMessageId)?.waiting, true);
    assert.equal(view.decisions.length, 1);
    assert.equal(view.decisions[0]?.canRespond, true);
    assert.equal(view.decisions[0]?.tool, "edit");
  });

  test("double-tapping stop sends one frame and the button locks while submitting", async () => {
    const { h, controller, last } = await chatFixture();
    controller.onDraftInput({ detail: { value: "follow up" } });
    assert.equal(last().canSubmit, false);
    controller.onSend();
    controller.onStopRun();
    controller.onStopRun();
    await tick();
    assert.equal(h.requests("conversation.send").length, 0);
    assert.equal(h.requests("run.stop").length, 1);
    assert.equal(last().activeRun?.canStop, false);
    assert.equal(last().activeRun?.stopping, true);
    h.event("run.stopped", { runId: RUN, conversationId: CONVERSATION });
    assert.equal(last().activeRun?.isRunning, false);
    assert.equal(last().draft, "follow up");
    assert.equal(last().canSubmit, true);
  });

  test("a decision tap with a forged kind or unknown id never reaches the wire", async () => {
    const { h, controller } = await chatFixture();
    controller.onApproveDecision(DECISION, "authentication");
    controller.onApproveDecision("dec-unknown", "permission");
    controller.onDenyDecision(DECISION, { toString: () => "permission" });
    await tick();
    assert.equal(h.requests("permission.respond").length, 0);
    assert.equal(h.requests("authentication.respond").length, 0);

    controller.onDenyDecision(DECISION, "permission");
    await tick();
    const [frame] = h.requests("permission.respond");
    assert.deepEqual((frame?.payload as { params: unknown }).params, { decisionId: DECISION, allow: false });
  });

  test("a closed gate hides run and decision controls", async () => {
    const { h, controller, last } = await chatFixture();
    h.setGate(false);
    controller.render();
    assert.equal(last().canSend, false);
    assert.equal(last().activeRun?.canStop, false);
    assert.equal(last().decisions[0]?.canRespond, false);
    controller.onStopRun();
    await tick();
    assert.equal(h.requests("run.stop").length, 0);
  });

  test("keyboard confirm syncs the committed input value before sending", async () => {
    const { h, controller } = await chatFixture(() => ({ items: [], nextCursor: null }));
    h.event("run.finished", { runId: RUN, conversationId: CONVERSATION });
    await h.pumpReads();
    controller.onSend({ detail: { value: "keyboard confirm text" } });
    await tick();
    const sent = h.requests("conversation.send");
    assert.equal(sent.length, 1);
    assert.equal((sent[0]?.payload as { params: { content: string } }).params.content, "keyboard confirm text");
  });

  test("shows the agent bubble from send through the first text, even when message sync arrives before run.started", async () => {
    const { h, controller, last } = await chatFixture(() => ({
      items: [],
      nextCursor: null,
      conversationAgent: { agentId: "cli-codex-acp", name: "Codex", iconKey: "openai" }
    }));
    h.event("run.finished", { runId: RUN, conversationId: CONVERSATION });
    await h.pumpReads();
    controller.onDraftInput({ detail: { value: "hello" } });
    controller.onSend();
    assert.deepEqual(last().messages.map(message => [message.roleLabel, message.waiting]), [["Codex", true]]);
    assert.ok(last().messages[0]?.agent?.iconSrc);

    const nextRunId = "run-next";
    h.event("message.updated", {
      messageId: "m-next", conversationId: CONVERSATION, role: "assistant",
      runId: nextRunId, content: "", createdAt: ISOTIME
    });
    assert.equal(last().messages.length, 1);
    h.event("run.started", { runId: nextRunId, conversationId: CONVERSATION, agentId: "cli-codex-acp" });
    assert.deepEqual(last().messages.map(message => [message.id, message.waiting]), [["m-next", true]]);
    h.event("run.stream", {
      runId: nextRunId, conversationId: CONVERSATION, index: 0,
      item: { kind: "text", role: "assistant", content: "hello there", append: true }
    });
    assert.deepEqual(last().messages.map(message => [message.id, message.waiting, message.text]), [["m-next", false, "hello there"]]);
    h.event("run.finished", { runId: nextRunId, conversationId: CONVERSATION });
    assert.equal(last().messages.some(message => message.waiting), false);
    await tick();
    const [frame] = h.requests("conversation.send");
    assert.ok(frame);
    h.hub.deliver(rpcResponseFrame(HOST, frame.id as string, { conversationId: CONVERSATION, runId: nextRunId, messageId: "m-user" }));
    await h.pumpReads();
  });

  test("merges streamed tokens and live database updates into one bubble until the final readback", async () => {
    const assistant = {
      messageId: "m-asst",
      conversationId: CONVERSATION,
      role: "assistant",
      runId: RUN,
      // The desktop inserts the prompt and the empty reply in one transaction.
      createdAt: ISOTIME
    };
    const earlier = { ...assistant, messageId: "m-old", runId: "run-old", content: "streaming", createdAt: "2026-09-14T09:59:00.000Z" };
    let final = false;
    const { h, last } = await chatFixture(() => ({
      items: [
        earlier,
        { messageId: "m-user", conversationId: CONVERSATION, role: "user", content: "hello", createdAt: ISOTIME },
        { ...assistant, content: final ? "final reply" : "" }
      ],
      nextCursor: null
    }));
    const transcript = () => last().messages.map(message => [message.id, message.text]);
    const priorMessages = [["m-old", "streaming"], ["m-user", "hello"]];
    assert.deepEqual(transcript(), [...priorMessages, ["m-asst", ""]]);
    assert.equal(last().messages.at(-1)?.waiting, true);

    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 0,
      item: { kind: "text", role: "assistant", content: "streaming", append: true }
    });
    assert.deepEqual(transcript(), [...priorMessages, ["m-asst", "streaming"]]);
    h.event("message.updated", { ...assistant, content: "streaming" });
    assert.deepEqual(transcript(), [...priorMessages, ["m-asst", "streaming"]]);
    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 1,
      item: { kind: "text", role: "assistant", content: " continues", append: true }
    });
    assert.deepEqual(transcript(), [...priorMessages, ["m-asst", "streaming continues"]]);

    // Terminal event automatically requests message.list and hands off to the persisted transcript.
    const messageReadsBefore = h.requests("message.list").length;
    final = true;
    h.event("run.finished", { runId: RUN, conversationId: CONVERSATION });
    await h.pumpReads();
    assert.equal(h.requests("message.list").length, messageReadsBefore + 1);
    assert.deepEqual(transcript(), [...priorMessages, ["m-asst", "final reply"]]);
    assert.equal(last().activeRun, null);
  });

  test("a resumed stream suffix does not replace the stored beginning of the same reply", async () => {
    const assistant = { messageId: "m-resumed", conversationId: CONVERSATION, role: "assistant", runId: RUN, createdAt: ISOTIME };
    const { h, last } = await chatFixture(() => ({ items: [{ ...assistant, content: "Stored beginning" }], nextCursor: null }));
    h.event("run.stream", {
      runId: RUN, conversationId: CONVERSATION, index: 14,
      item: { kind: "text", role: "assistant", content: " and resumed text", append: true }
    });
    assert.deepEqual(last().messages.map(message => message.text), ["Stored beginning"]);
    h.event("message.updated", { ...assistant, content: "Stored beginning and resumed text" });
    assert.deepEqual(last().messages.map(message => message.text), ["Stored beginning and resumed text"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Home page controller
// ---------------------------------------------------------------------------------------------

describe("W5 home page controls", () => {
  function stubAuthSession(): AuthSession {
    return {
      credential: {
        getAccessToken: () => "tok",
        handleAuthRejected: async () => false,
        clear: () => undefined
      },
      httpBaseUrl: "http://127.0.0.1:8080",
      getState: () => ({
        mode: "wechat",
        status: "signedIn",
        hasCredential: true,
        accessExpiresAtMs: null,
        refreshExpiresAtMs: null,
        accessExpired: false,
        refreshExpired: false,
        lastErrorKind: null,
        lastError: ""
      }),
      subscribe: () => () => undefined,
      loginWithWeChat: async () => ({ ok: true, kind: null, message: "" }),
      needsRefresh: () => false,
      refreshNow: async () => true,
      pendingRefresh: () => null,
      handleAuthRejected: async () => false,
      logout: async () => ({ localCleared: true, revoked: "ok" }),
      getAccessToken: () => "tok",
      hasCredential: () => true,
      invalidate: () => undefined,
      dispose: () => undefined
    };
  }

  function stubDevConnect(): DevConnectController {
    const state = {
      envName: "local" as const,
      envVersion: "develop" as const,
      visible: false,
      available: false,
      armed: false,
      blockReason: null,
      blockMessage: "",
      hostId: "",
      hasHostId: false,
      hasToken: false,
      tokenMask: null,
      socketUrl: "ws://127.0.0.1:8080/v1/ws/admin",
      notice: ""
    };
    return {
      getState: () => state,
      subscribe: () => () => undefined,
      arm: () => state,
      disarm: () => state,
      setHostId: () => ({ accepted: false, hostId: null }),
      setToken: () => ({ accepted: false, length: 0 }),
      connect: () => ({ connected: false }),
      signOut: () => undefined,
      isVisible: () => false,
      notice: ""
    };
  }

  async function homeFixture() {
    const h = writableHarness();
    await h.boot();
    const runtime = createRecordingPageRuntime();
    const renders: HomePageData[] = [];
    const controller = createHomeController({
      connection: h.connection,
      dev: stubDevConnect(),
      auth: stubAuthSession(),
      runtime,
      environmentName: "local",
      api: { request: async () => ({ statusCode: 200, data: {} as never }) },
      environment: {
        name: "local",
        httpBaseUrl: "http://127.0.0.1:8080",
        wsBaseUrl: "ws://127.0.0.1:8080",
        debugLogging: true,
        source: "policy"
      },
      setData: (data) => renders.push(data)
    });
    controller.start();
    await h.pumpReads();
    return { h, runtime, controller, last: () => renders[renders.length - 1] };
  }

  test("renders activeRuns from snapshot and navigates only for reported conversations", async () => {
    const { h, runtime, controller, last } = await homeFixture();
    const view = last();
    assert.equal(view.activeRuns.length, 1);
    assert.equal(view.activeRuns[0]?.conversationId, CONVERSATION);
    assert.equal(view.activeRuns[0]?.title, "Alpha");
    assert.equal(view.activeRuns[0]?.hasPendingDecision, true);

    h.event("conversation.updated", conversationSummary({
      conversationId: CONVERSATION,
      title: "Alpha Renamed",
      updatedAt: "2026-09-14T11:00:00.000Z"
    }));
    assert.equal(last().activeRuns[0]?.title, "Alpha Renamed");

    controller.openRunConversation("conv-forged");
    assert.equal(runtime.navigations.length, 0);

    controller.openRunConversation(CONVERSATION);
    controller.openRunConversation(CONVERSATION);
    assert.deepEqual(runtime.navigations, [`/pages/chat/chat?conversationId=${CONVERSATION}`]);
    controller.stop();
    controller.start();

    // When the run finishes while on Home, it transitions from activeRuns into unreadConversations until opened.
    h.event("run.finished", { runId: RUN, conversationId: CONVERSATION });
    assert.equal(last().activeRuns.length, 0);
    assert.equal(last().unreadConversations.length, 1);
    assert.equal(last().unreadConversations[0]?.conversationId, CONVERSATION);
    assert.equal(last().unreadConversations[0]?.title, "Alpha Renamed");
    assert.equal(last().unreadConversations[0]?.unreadKind, "success");
    assert.equal(last().unreadConversations[0]?.unreadLabel, "已完成");
    assert.equal(last().isIdleReady, false);

    controller.openUnreadConversation("conv-forged");
    assert.equal(runtime.navigations.length, 1);

    controller.openUnreadConversation(CONVERSATION);
    assert.equal(runtime.navigations.length, 2);
    assert.equal(last().unreadConversations.length, 0);
    await tick();
    const markReadFrames = h.requests("conversation.markRead");
    assert.ok(markReadFrames.length >= 1, "opening an unread conversation syncs conversation.markRead to the host");
    assert.deepEqual((markReadFrames.at(-1)?.payload as { params?: unknown })?.params, {
      conversationId: CONVERSATION
    });
  });

  test("Home marks every visible unread conversation read and syncs large batches without saturating RPC", async () => {
    const { h, runtime, controller, last } = await homeFixture();
    const unreadIds = Array.from({ length: 40 }, (_, index) => `unread-${index}`);
    for (const id of unreadIds) {
      h.stores.conversations.markUnread(id, "message", ISOTIME);
    }
    h.stores.conversations.markUnread(CONVERSATION, "message", ISOTIME);
    assert.equal(last().unreadConversations.length, unreadIds.length);

    controller.markAllRead();
    assert.equal(last().unreadConversations.length, 0);
    assert.equal(last().activeRuns.length, 1);
    assert.equal(last().pendingDecisions.length, 1);
    assert.deepEqual(runtime.navigations, []);
    assert.deepEqual(h.stores.conversations.getState().unreadConversations, {
      [CONVERSATION]: { kind: "message", at: ISOTIME }
    });
    controller.markAllRead();
    assert.deepEqual(runtime.toasts, ["已全部标为已读"]);

    const syncedIds: string[] = [];
    while (syncedIds.length < unreadIds.length) {
      await tick();
      const batch = h.requests("conversation.markRead").slice(syncedIds.length);
      assert.ok(batch.length > 0 && batch.length < 32, "each batch leaves room for other RPCs");
      for (const frame of batch) {
        const { conversationId } = (frame.payload as { params: { conversationId: string } }).params;
        syncedIds.push(conversationId);
        h.hub.deliver(rpcResponseFrame(HOST, frame.id as string, { conversationId, readAt: ISOTIME }));
      }
    }
    await tick();
    assert.deepEqual(syncedIds, unreadIds);
    assert.equal(h.requests("conversation.markRead").length, unreadIds.length);
  });

  test("an old Relay closing during markRead does not replay the batch after reconnecting", async () => {
    for (const reason of ["handler_exit", ""]) {
      const { h, controller } = await homeFixture();
      for (let index = 0; index < 12; index += 1) {
        h.stores.conversations.markUnread(`unread-${index}`, "message", ISOTIME);
      }
      controller.markAllRead();
      await tick();
      const sentBeforeClose = h.requests("conversation.markRead").length;
      assert.ok(sentBeforeClose > 0 && sentBeforeClose < 12);

      h.hub.last().fireClose(1000, reason);
      await tick();
      h.scheduler.advance(800);
      h.hub.last().fireOpen();
      h.hub.deliver(adminAuthOkFrame());
      await h.pumpReads();
      assert.equal(h.connection.getSnapshot().status, "online");

      h.stores.conversations.markUnread("another-unread", "message", ISOTIME);
      controller.markAllRead();
      await tick();
      assert.deepEqual(h.stores.conversations.getState().unreadConversations, {});
      assert.equal(h.requests("conversation.markRead").length, sentBeforeClose);
      h.connection.dispose();
    }
  });

  test("chat view syncs conversation.markRead on open and when new replies arrive while viewing", async () => {
    const h = writableHarness();
    await h.boot();
    const runtime = createRecordingPageRuntime();
    const renders: ChatPageData[] = [];
    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: CONVERSATION,
      setData: (data) => renders.push(data)
    });
    controller.start();
    await h.pumpReads();
    await tick();
    assert.equal(h.requests("conversation.markRead").length, 1);

    // Answer the initial markRead request with host timestamp.
    const firstId = h.requests("conversation.markRead")[0].id as string;
    h.hub.deliver(rpcResponseFrame(HOST, firstId, { conversationId: CONVERSATION, readAt: "2026-09-14T10:05:00.000Z" }));
    await tick();

    // A new assistant reply arriving while viewing triggers a fresh markRead sync.
    h.event("message.created", {
      messageId: "msg-live-1",
      conversationId: CONVERSATION,
      role: "assistant",
      content: "done",
      createdAt: "2026-09-14T10:05:05.000Z"
    });
    await tick();
    assert.equal(h.requests("conversation.markRead").length, 2);

    // Even if an older relay rejects markRead with method_not_allowed, chat stays healthy.
    const secondId = h.requests("conversation.markRead")[1].id as string;
    h.hub.deliver(rpcFailureFrame(HOST, secondId, "method_not_allowed"));
    await tick();
    assert.equal(renders.at(-1)?.conversationId, CONVERSATION);

    controller.stop();
  });

  test("chat view locks sending and refreshes messages when a desktop-initiated run starts and finishes", async () => {
    const h = writableHarness();
    h.setSnapshotHasRun(false);
    await h.boot();
    const runtime = createRecordingPageRuntime();
    const renders: ChatPageData[] = [];
    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: CONVERSATION,
      setData: (data) => renders.push(data)
    });
    controller.start();
    await h.pumpReads();
    controller.onDraftInput({ detail: { value: "phone reply" } });
    assert.equal(renders.at(-1)?.canSubmit, true);

    const listCountBefore = h.requests("message.list").length;
    h.event("run.started", { runId: "run-desktop-1", conversationId: CONVERSATION, agentId: "cli-agy-acp" });
    await h.pumpReads();
    assert.equal(renders.at(-1)?.activeRun?.isRunning, true);
    assert.equal(renders.at(-1)?.canSubmit, false, "sending is blocked while desktop run is active");
    assert.ok(h.requests("message.list").length > listCountBefore, "chat reloads to show desktop prompt");

    const listCountDuring = h.requests("message.list").length;
    h.event("run.finished", { runId: "run-desktop-1", conversationId: CONVERSATION });
    await h.pumpReads();
    assert.equal(Boolean(renders.at(-1)?.activeRun?.isRunning), false);
    assert.equal(renders.at(-1)?.canSubmit, true, "sending re-enables once desktop run finishes");
    assert.ok(h.requests("message.list").length > listCountDuring, "chat reloads final desktop reply");

    controller.stop();
  });

  test("renders pendingDecisions, enforces double-tap/gate/forged checks, and clears row on ACK", async () => {
    const { h, controller, last } = await homeFixture();
    assert.equal(last().pendingDecisions.length, 1);
    assert.equal(last().pendingDecisions[0]?.canRespond, true);

    // Forged kind or unknown decisionId never reaches the wire.
    controller.approveDecision(DECISION, "authentication");
    controller.approveDecision("dec-unknown", "permission");
    await tick();
    assert.equal(h.requests("permission.respond").length, 0);
    assert.equal(h.requests("authentication.respond").length, 0);

    // Double-tapping approve frames exactly one permission.respond request.
    controller.approveDecision(DECISION, "permission");
    controller.approveDecision(DECISION, "permission");
    await tick();
    const frames = h.requests("permission.respond");
    assert.equal(frames.length, 1);
    assert.deepEqual((frames[0].payload as { params: unknown }).params, { decisionId: DECISION, allow: true });
    assert.equal(last().pendingDecisions[0]?.canRespond, false);

    // Gate closed sets canRespond === false for any remaining pending decision.
    h.event("permission.requested", {
      decisionId: "dec-2",
      kind: "permission",
      runId: RUN,
      conversationId: CONVERSATION,
      summary: "Allow second?"
    });
    assert.equal(last().pendingDecisions.some((item) => item.id === "dec-2" && item.canRespond), true);
    h.setGate(false);
    controller.render();
    assert.equal(last().pendingDecisions.every((item) => item.canRespond === false), true);
    h.setGate(true);
    controller.render();

    // ACK clears the pending row from Home.
    h.hub.deliver(rpcResponseFrame(HOST, frames[0].id as string, { decisionId: DECISION, resolved: true }));
    await tick();
    assert.equal(last().pendingDecisions.some((item) => item.id === DECISION), false);
    controller.stop();
  });
});

// ---------------------------------------------------------------------------------------------
// UI/UX view and chat ergonomics
// ---------------------------------------------------------------------------------------------

describe("UI/UX view and chat ergonomics", () => {
  test("buildConversationListView surfaces live running and pending-decision flags", async () => {
    const h = writableHarness();
    await h.boot();

    const liveView = buildConversationListView(
      h.stores.conversations.getState(),
      h.stores.connection.getState(),
      h.stores.runs.getState()
    );
    assert.equal(liveView.items.length, 1);
    assert.equal(liveView.items[0]?.isRunning, true);
    assert.equal(liveView.items[0]?.hasPendingDecision, true);
    assert.ok((liveView.items[0]?.updatedAt.length ?? 0) > 0);
    assert.match(liveView.items[0]?.subtitle ?? "", /c1/);

    h.event("permission.resolved", { decisionId: DECISION, allow: true });
    h.event("run.stopped", { runId: RUN, conversationId: CONVERSATION });

    const idleView = buildConversationListView(
      h.stores.conversations.getState(),
      h.stores.connection.getState(),
      h.stores.runs.getState()
    );
    assert.equal(idleView.items[0]?.isRunning, false);
    assert.equal(idleView.items[0]?.hasPendingDecision, false);
  });

  test("ChatController loads the title and scrolls on load, live stream, and send without scrolling on loadOlder", async () => {
    let pageCall = 0;
    const h = writableHarness(() => {
      pageCall += 1;
      if (pageCall === 1) {
        return {
          items: [
            {
              messageId: "m-1",
              conversationId: CONVERSATION,
              role: "user",
              content: "hello",
              createdAt: ISOTIME
            }
          ],
          nextCursor: "cursor-older"
        };
      }
      if (pageCall === 2) {
        return {
          items: [
            {
              messageId: "m-0",
              conversationId: CONVERSATION,
              role: "assistant",
              content: "earlier reply",
              createdAt: "2026-09-14T09:59:00.000Z"
            }
          ],
          nextCursor: null
        };
      }
      return {
        items: [
          {
            messageId: "m-1",
            conversationId: CONVERSATION,
            role: "user",
            content: "hello",
            createdAt: ISOTIME
          },
          {
            messageId: "m-reply",
            conversationId: CONVERSATION,
            role: "assistant",
            runId: RUN,
            content: "streaming delta",
            createdAt: "2026-09-14T10:00:02.000Z"
          },
          ...(pageCall > 3 ? [{
            messageId: "m-sent",
            conversationId: CONVERSATION,
            role: "user",
            content: "follow up",
            createdAt: "2026-09-14T10:00:05.000Z"
          }] : [])
        ],
        nextCursor: null
      };
    });
    await h.boot();

    const runtime = createRecordingPageRuntime();
    const renders: ChatPageData[] = [];
    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: CONVERSATION,
      setData: (data) => renders.push(data)
    });
    const last = () => renders[renders.length - 1];

    controller.start();
    await h.pumpReads();

    assert.equal(last().title, "Alpha");
    const countAfterLoad = runtime.scrollToBottomCount();
    assert.ok(countAfterLoad >= 1, "initial message load should scroll to bottom");

    controller.loadOlder();
    await h.pumpReads();
    await tick();
    assert.deepEqual(last().messages.map((m) => m.id), ["m-0", "m-1", `live/${RUN}`]);
    assert.equal(runtime.scrollToBottomCount(), countAfterLoad, "loadOlder must preserve reading position");

    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 0,
      item: { kind: "text", role: "assistant", content: "streaming delta", append: true }
    });
    await tick();
    const countAfterStream = runtime.scrollToBottomCount();
    assert.ok(countAfterStream > countAfterLoad, "live stream delta should scroll to bottom");
    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 1,
      item: { kind: "command-output", stream: "stderr", content: "background log" }
    });
    await tick();
    assert.equal(runtime.scrollToBottomCount(), countAfterStream, "hidden logs must not move the viewport");

    h.event("run.finished", { runId: RUN, conversationId: CONVERSATION });
    await h.pumpReads();
    const countBeforeSend = runtime.scrollToBottomCount();
    controller.onDraftInput({ detail: { value: "follow up" } });
    controller.onSend();
    await tick();
    const [sendFrame] = h.requests("conversation.send");
    assert.ok(sendFrame);
    h.hub.deliver(
      rpcResponseFrame(HOST, sendFrame.id as string, {
        conversationId: CONVERSATION,
        messageId: "m-sent",
        runId: "run-follow-up"
      })
    );
    await tick();
    await h.pumpReads();
    await tick();
    assert.ok(runtime.scrollToBottomCount() > countBeforeSend, "accepted send should scroll to bottom");
    assert.equal(last().sendHint, "", "sendHint clears once confirmed messageId syncs into thread");

    controller.stop();
  });

  test("groups only assistant text into one live reply and hands off to the persisted message", async () => {
    let phase: "running" | "finished" = "running";
    const h = writableHarness(() => ({
      items:
        phase === "running"
          ? [
              {
                messageId: "m-user",
                conversationId: CONVERSATION,
                role: "user",
                content: "check",
                createdAt: ISOTIME
              }
            ]
          : [
              {
                messageId: "m-user",
                conversationId: CONVERSATION,
                role: "user",
                content: "check",
                createdAt: ISOTIME
              },
              {
                messageId: "m-asst",
                conversationId: CONVERSATION,
                role: "assistant",
                content: "done answer",
                runId: RUN,
                createdAt: "2026-09-14T10:00:05.000Z"
              }
            ],
      nextCursor: null
    }));
    await h.boot();

    const runtime = createRecordingPageRuntime();
    const renders: ChatPageData[] = [];
    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: CONVERSATION,
      setData: (data) => renders.push(data)
    });
    const last = () => renders[renders.length - 1];

    controller.start();
    await h.pumpReads();

    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 0,
      item: { kind: "text", role: "assistant", content: "第一段" }
    });
    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 1,
      item: { kind: "tool-call", tool: "read", status: "pending", inputPreview: "private tool input" }
    });
    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 2,
      item: { kind: "thinking", content: "non-empty plan" }
    });
    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 3,
      item: { kind: "tool-result", tool: "read", content: "private tool result" }
    });
    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 4,
      item: { kind: "text", role: "assistant", content: "续写", append: true }
    });
    h.event("run.stream", {
      runId: RUN,
      conversationId: CONVERSATION,
      index: 5,
      item: { kind: "text", role: "assistant", content: "第二段" }
    });
    await tick();

    assert.equal(last().messages.at(-1)?.text, "第一段续写\n\n第二段");
    assert.doesNotMatch(JSON.stringify(last().messages), /private tool|non-empty plan/);

    phase = "finished";
    h.event("run.finished", { runId: RUN, conversationId: CONVERSATION });
    await tick();
    await h.pumpReads();
    await tick();

    assert.equal(last().activeRun, null);
    assert.equal(last().messages.some((m) => m.id === "m-asst"), true);

    controller.stop();
  });
});
