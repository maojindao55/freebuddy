import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  createChatController,
  type ChatPageData
} from "../miniprogram/pages/chat/controller";
import type { ConversationDigestSummary, RemoteId } from "../miniprogram/protocol/remote.generated";
import { createDigestFlow, MAX_CACHED_DIGESTS } from "../miniprogram/services/digestFlow";
import { buildDigestView, MAX_VISIBLE_TICKS } from "../miniprogram/services/digestView";
import type { RpcResult } from "../miniprogram/services/rpcClient";
import { pickConversationDigest } from "../miniprogram/stores/entityFields";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import {
  ISOTIME,
  conversationSummary,
  eventFrame,
  messageSummary,
  rpcFailureFrame,
  rpcResponseFrame,
  snapshotPayload
} from "./helpers/fakeTransport";
import { PAGE_HOST, createPageHarness, paramsOf, settle } from "./helpers/pageHarness";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeTopic(index: number, overrides: Record<string, unknown> = {}) {
  return {
    topicId: `topic_${index}`,
    title: `需求条目 ${index}`,
    summary: `完成了需求条目 ${index} 的验证`,
    status: index % 2 === 0 ? "open" : "done",
    source: "llm",
    startMessageId: `msg_u_${index}`,
    endMessageId: `msg_a_${index}`,
    turnCount: 1,
    files: ["chat.ts"],
    updatedAt: ISOTIME,
    ...overrides
  };
}

function makeDigest(
  conversationId: string,
  count: number,
  overrides: Partial<ConversationDigestSummary> = {}
): ConversationDigestSummary {
  return {
    conversationId,
    source: "llm",
    status: "ready",
    topicCount: count,
    topics: Array.from({ length: count }, (_, idx) => makeTopic(idx + 1)) as ConversationDigestSummary["topics"],
    updatedAt: ISOTIME,
    ...overrides
  };
}

function makeTimerHarness() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    timers,
    scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(id: ReturnType<typeof setTimeout>): void {
      timers.delete(id as unknown as number);
    },
    runAllWithDelay(targetMs: number): number {
      let ran = 0;
      for (const [id, item] of [...timers.entries()]) {
        if (item.ms === targetMs) {
          timers.delete(id);
          item.fn();
          ran += 1;
        }
      }
      return ran;
    }
  };
}

describe("pickConversationDigest", () => {
  test("whitelists fields, strips control chars, skips bad topics and enforces bounds", () => {
    const raw = {
      conversationId: "c1",
      overallSummary: "总体\u0007摘要",
      source: "llm",
      status: "ready",
      topicCount: 2,
      secretToken: "must-drop",
      topics: [
        makeTopic(1, { title: "标题\n一", secret: "nope", files: ["a.ts", "b.ts"] }),
        { topicId: "bad", title: "", startMessageId: "m1", endMessageId: "m2", turnCount: 1, status: "done", source: "llm", files: [], updatedAt: ISOTIME }
      ],
      updatedAt: ISOTIME
    };
    const picked = pickConversationDigest(raw);
    assert.ok(picked);
    assert.equal(picked.overallSummary, "总体 摘要");
    assert.equal("secretToken" in picked, false);
    assert.equal(picked.topics.length, 1);
    assert.equal(picked.topics[0]?.title, "标题 一");
    assert.equal("secret" in (picked.topics[0] ?? {}), false);

    assert.equal(pickConversationDigest({ ...raw, topicCount: 501 }), null);
    assert.equal(pickConversationDigest({ ...raw, source: "bogus" }), null);
  });
});

describe("createDigestFlow", () => {
  test("caches per conversation with reuse window, LRU cap, host switch isolation and sticky unsupported", async () => {
    let hostId: RemoteId | null = "h1";
    let online = true;
    let nowMs = 10_000;
    const calls: Array<{ conversationId: string; gate: ReturnType<typeof deferred<RpcResult<ConversationDigestSummary>>> }> = [];

    const flow = createDigestFlow({
      reads: {
        getConversationDigest(conversationId) {
          const gate = deferred<RpcResult<ConversationDigestSummary>>();
          calls.push({ conversationId, gate });
          return gate.promise;
        }
      },
      getHostId: () => hostId,
      isOnline: () => online,
      nowMs: () => nowMs,
      reuseMs: 15_000
    });

    // Dedupes concurrent refreshes for the same conversation
    const p1 = flow.refresh("c1");
    const p2 = flow.refresh("c1");
    assert.equal(calls.length, 1);
    const d1 = makeDigest("c1", 2);
    calls[0]!.gate.resolve({ ok: true, value: d1 });
    await Promise.all([p1, p2]);
    assert.equal(flow.getState("c1").digest, d1);

    // Reuses within 15s window
    nowMs += 10_000;
    await flow.refresh("c1");
    assert.equal(calls.length, 1);

    // Force bypasses reuse window
    const pForce = flow.refresh("c1", { force: true });
    assert.equal(calls.length, 2);
    const d2 = makeDigest("c1", 3);
    calls[1]!.gate.resolve({ ok: true, value: d2 });
    await pForce;
    assert.equal(flow.getState("c1").digest, d2);

    // In-flight host switch drops result cleanly
    const pSwitch = flow.refresh("c2");
    assert.equal(calls.length, 3);
    hostId = "h2";
    calls[2]!.gate.resolve({ ok: true, value: makeDigest("c2", 2) });
    await pSwitch;
    assert.equal(flow.getState("c2").digest, null);

    // Sticky method_not_allowed per host
    const pUnsupported = flow.refresh("c1");
    assert.equal(calls.length, 4);
    calls[3]!.gate.resolve({ ok: false, error: { code: "method_not_allowed", message: "no", retryable: false } });
    await pUnsupported;
    assert.equal(flow.getState("c1").unsupported, true);
    await flow.refresh("c1", { force: true });
    assert.equal(calls.length, 4);

    // LRU cap eviction at 24 conversations
    flow.reset();
    hostId = "h3";
    for (let i = 1; i <= MAX_CACHED_DIGESTS + 2; i += 1) {
      const id = `conv_${i}`;
      const p = flow.refresh(id);
      calls[calls.length - 1]!.gate.resolve({ ok: true, value: makeDigest(id, 2) });
      await p;
    }
    assert.equal(flow.getState("conv_1").digest, null);
    assert.ok(flow.getState(`conv_${MAX_CACHED_DIGESTS + 2}`).digest !== null);

    // Offline does nothing
    online = false;
    const beforeOffline = calls.length;
    await flow.refresh("conv_99");
    assert.equal(calls.length, beforeOffline);
  });
});

describe("buildDigestView", () => {
  test("hides < 2 topics, samples <= 12 ticks, builds wave scales and scrub preview", () => {
    const baseEntry = {
      hostId: "h1",
      conversationId: "c1",
      loading: false,
      unsupported: false,
      failed: false
    };

    const single = buildDigestView({
      entry: { ...baseEntry, digest: makeDigest("c1", 1) },
      sheetOpen: true,
      activeTopicIndex: null,
      scrubTopicIndex: null,
      jumpingTopicId: "",
      loadedMessageIds: new Set(["msg_u_1"])
    });
    assert.equal(single.digestRail.visible, false);
    assert.equal(single.digestSheet.open, false);

    const many = buildDigestView({
      entry: {
        ...baseEntry,
        digest: makeDigest("c1", 18, { source: "rule", status: "error", error: "no_provider" })
      },
      sheetOpen: true,
      activeTopicIndex: 8,
      scrubTopicIndex: 8,
      jumpingTopicId: "",
      loadedMessageIds: new Set(["msg_u_9"])
    });
    assert.equal(many.digestRail.visible, true);
    assert.equal(many.digestRail.ticks.length, MAX_VISIBLE_TICKS);
    assert.equal(many.digestRail.ticks[0]?.topicIndex, 0);
    assert.equal(many.digestRail.ticks[MAX_VISIBLE_TICKS - 1]?.topicIndex, 17);
    assert.equal(many.digestRail.ticks.some((t) => t.scale === "active"), true);
    assert.equal(many.digestRail.ticks.some((t) => t.scale === "near"), true);
    assert.equal(many.digestRail.preview?.indexLabel, "9 / 18");
    assert.equal(many.digestSheet.open, true);
    assert.equal(many.digestSheet.sourceLabel, "本地目录");
    assert.match(many.digestSheet.hint, /本地轮次目录/);
  });
});

describe("chat controller digest integration", () => {
  test("loads silently, refreshes after run end, jumps in-window with highlight, and handles scrub", async () => {
    const h = createPageHarness();
    h.responders["sync.snapshot"] = () =>
      snapshotPayload(PAGE_HOST, 7, {
        conversations: [conversationSummary({ conversationId: "c1", title: "Digest Chat" })]
      });
    await h.boot(7);

    const runtime = createRecordingPageRuntime();
    const timerHarness = makeTimerHarness();
    const renders: ChatPageData[] = [];
    const scrolledAnchors: string[] = [];

    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: "c1",
      setData: (data) => renders.push(data),
      onScrollToAnchor: (anchorId) => scrolledAnchors.push(anchorId),
      scheduleTimer: timerHarness.scheduleTimer,
      clearTimer: timerHarness.clearTimer
    });

    const deliveredIds = new Set<string>();
    const deliverPending = (digestResult: ConversationDigestSummary) => {
      for (const req of h.requests("message.list")) {
        const id = req.id as string;
        if (deliveredIds.has(id)) continue;
        deliveredIds.add(id);
        h.hub.deliver(
          rpcResponseFrame(PAGE_HOST, id, {
            items: [
              messageSummary({ messageId: "msg_u_1", role: "user", content: "需求一" }),
              messageSummary({ messageId: "msg_a_1", role: "assistant", content: "回复一" }),
              messageSummary({ messageId: "msg_u_2", role: "user", content: "需求二" }),
              messageSummary({ messageId: "msg_a_2", role: "assistant", content: "回复二" })
            ],
            nextCursor: null
          })
        );
      }
      for (const req of h.requests("conversation.digest")) {
        const id = req.id as string;
        if (deliveredIds.has(id)) continue;
        deliveredIds.add(id);
        h.hub.deliver(rpcResponseFrame(PAGE_HOST, id, digestResult));
      }
    };

    controller.start();
    assert.equal(h.requests("conversation.digest").length, 1);
    deliverPending(makeDigest("c1", 2));
    await settle();

    assert.equal(runtime.toasts.length, 0);
    assert.equal(renders.at(-1)?.digestRail.visible, true);

    // Tap opens sheet, selecting topic_1 jumps in-window and triggers 1.6s highlight
    controller.onOpenDigest();
    assert.equal(renders.at(-1)?.digestSheet.open, true);
    controller.onSelectDigestTopic("topic_1");
    assert.equal(renders.at(-1)?.digestSheet.open, false);
    assert.equal(renders.at(-1)?.highlightedMessageId, "msg_u_1");
    assert.deepEqual(scrolledAnchors, ["msg_u_1"]);

    assert.equal(timerHarness.runAllWithDelay(1_600), 1);
    assert.equal(renders.at(-1)?.highlightedMessageId, "");

    // Scrubbing updates preview and fires haptic only on index change; null cancels cleanly
    controller.onScrubDigest(0);
    controller.onScrubDigest(0);
    assert.equal(runtime.vibrateShortCount(), 1);
    assert.equal(renders.at(-1)?.digestRail.preview?.topicId, "topic_1");
    controller.onScrubDigest(null);
    assert.equal(renders.at(-1)?.digestRail.preview, null);

    // Run end triggers immediate refresh + scheduled 4.5s follow-up refresh
    h.hub.deliver(eventFrame(PAGE_HOST, "run.started", 8, { runId: "r-d-1", conversationId: "c1" }));
    h.hub.deliver(eventFrame(PAGE_HOST, "run.finished", 9, { runId: "r-d-1", conversationId: "c1" }));
    assert.equal(h.requests("conversation.digest").length, 2);
    deliverPending(makeDigest("c1", 2));
    await settle();

    assert.equal(timerHarness.runAllWithDelay(4_500), 1);
    assert.equal(h.requests("conversation.digest").length, 3);
    deliverPending(makeDigest("c1", 2));
    await settle();

    // Commit scrub jumps directly
    controller.onScrubDigest(1);
    controller.onCommitScrubDigest(1);
    assert.equal(scrolledAnchors.at(-1), "msg_u_2");

    controller.stop();
    assert.equal(timerHarness.timers.size, 0, "stop must cancel all pending timers");
  });

  test("auto-pages older messages on jump without scrolling to bottom, and falls back to sheet beyond cap", async () => {
    const h = createPageHarness();
    h.responders["sync.snapshot"] = () =>
      snapshotPayload(PAGE_HOST, 7, {
        conversations: [conversationSummary({ conversationId: "c1", title: "Long Chat" })]
      });
    await h.boot(7);

    const runtime = createRecordingPageRuntime();
    const timerHarness = makeTimerHarness();
    const renders: ChatPageData[] = [];
    const scrolledAnchors: string[] = [];

    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: "c1",
      setData: (data) => renders.push(data),
      onScrollToAnchor: (anchorId) => scrolledAnchors.push(anchorId),
      scheduleTimer: timerHarness.scheduleTimer,
      clearTimer: timerHarness.clearTimer
    });

    controller.start();
    // Initial newest window has only topic_3 (msg_u_3); topic_1 & topic_2 are older.
    const initialMsgReq = h.unanswered("message.list")[0]!;
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, initialMsgReq.id as string, {
        items: [
          messageSummary({ messageId: "msg_u_3", role: "user", content: "最新需求", createdAt: "2026-12-08T08:03:00.000Z" })
        ],
        nextCursor: "before:10:2026-12-08T08:03:00.000Z"
      })
    );
    const initialDigestReq = h.unanswered("conversation.digest")[0]!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, initialDigestReq.id as string, makeDigest("c1", 3)));
    await settle();

    const scrollBottomBeforeJump = runtime.scrollToBottomCount();

    // Select topic_2 which sits one older page back
    controller.onOpenDigest();
    controller.onSelectDigestTopic("topic_2");
    await settle();

    const olderPageReq = h.requests("message.list").at(-1)!;
    assert.notEqual(olderPageReq.id, initialMsgReq.id);
    assert.equal(paramsOf(olderPageReq).cursor, "before:10:2026-12-08T08:03:00.000Z");
    h.hub.deliver(
      rpcResponseFrame(PAGE_HOST, olderPageReq.id as string, {
        items: [
          messageSummary({ messageId: "msg_u_2", role: "user", content: "中间需求", createdAt: "2026-12-08T08:02:00.000Z" })
        ],
        nextCursor: null
      })
    );
    await settle();

    assert.equal(runtime.scrollToBottomCount(), scrollBottomBeforeJump, "auto-paging jump must never call scrollToBottom");
    assert.deepEqual(scrolledAnchors, ["msg_u_2"]);
    assert.equal(renders.at(-1)?.digestSheet.open, false);

    // Scrub commit to topic_1 when no more pages exist falls back to opening the sheet with a quiet toast
    controller.onScrubDigest(0);
    controller.onCommitScrubDigest(0);
    await settle();

    assert.equal(runtime.toasts.length, 1);
    assert.equal(renders.at(-1)?.digestSheet.open, true);

    controller.stop();
  });

  test("hides digest silently when host returns method_not_allowed", async () => {
    const h = createPageHarness();
    h.responders["sync.snapshot"] = () =>
      snapshotPayload(PAGE_HOST, 7, {
        conversations: [conversationSummary({ conversationId: "c1", title: "Legacy Chat" })]
      });
    await h.boot(7);

    const runtime = createRecordingPageRuntime();
    const renders: ChatPageData[] = [];
    const controller = createChatController({
      connection: h.connection,
      runtime,
      conversationId: "c1",
      setData: (data) => renders.push(data)
    });

    controller.start();
    const msgReq = h.unanswered("message.list")[0]!;
    h.hub.deliver(rpcResponseFrame(PAGE_HOST, msgReq.id as string, { items: [], nextCursor: null }));
    const digestReq = h.unanswered("conversation.digest")[0]!;
    h.hub.deliver(
      rpcFailureFrame(PAGE_HOST, digestReq.id as string, "method_not_allowed")
    );
    await settle();

    assert.equal(renders.at(-1)?.digestRail.visible, false);
    assert.equal(runtime.toasts.length, 0);
    assert.equal(renders.at(-1)?.error, null);

    controller.stop();
  });
});
