import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { MessageSummary } from "../miniprogram/protocol/remote.generated";
import {
  createChatDataFlusher,
  diffChatPageData,
  isPureStreamingUpdate,
  type ChatScrollRequest
} from "../miniprogram/pages/chat/chatPatch";
import {
  createChatController,
  EMPTY_CHAT_BUTLER_COMPANION,
  EMPTY_CHAT_SCHEDULED_SEND,
  EMPTY_DIGEST_RAIL,
  EMPTY_DIGEST_SHEET,
  EMPTY_MODEL_PICKER,
  type ChatPageData
} from "../miniprogram/pages/chat/controller";
import { createWechatPageRuntime } from "../miniprogram/platform/pageRuntime";
import { buildChatView } from "../miniprogram/services/pageViews";
import type { UsagePillView } from "../miniprogram/services/usageView";
import { createConnectionStore } from "../miniprogram/stores/connectionStore";
import { createMessageStore } from "../miniprogram/stores/messageStore";
import { createRunStore } from "../miniprogram/stores/runStore";
import { parseMarkdown } from "../miniprogram/utils/markdown";
import { messageSummary } from "./helpers/fakeTransport";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { createPageHarness } from "./helpers/pageHarness";

function makePageData(overrides: Partial<ChatPageData> = {}): ChatPageData {
  const connection = createConnectionStore();
  const messages = createMessageStore();
  const view = buildChatView("c1", "Chat", messages.thread("c1"), connection.getState());
  return {
    ...view,
    showComposer: view.canSend,
    modelPicker: EMPTY_MODEL_PICKER,
    canPickModel: false,
    attachmentPickerOpen: false,
    imageGallery: null,
    usagePill: null,
    usageSheetOpen: false,
    digestRail: EMPTY_DIGEST_RAIL,
    digestSheet: EMPTY_DIGEST_SHEET,
    butlerCompanion: EMPTY_CHAT_BUTLER_COMPANION,
    scheduledSend: EMPTY_CHAT_SCHEDULED_SEND,
    highlightedMessageId: "",
    ...overrides
  };
}

function makeMessage(
  id: string,
  renderKey: string,
  text: string,
  extras: Partial<ChatPageData["messages"][number]> = {}
): ChatPageData["messages"][number] {
  return {
    id,
    renderKey,
    role: "assistant",
    roleLabel: "Codex",
    agent: { name: "Codex", iconKey: "openai", iconSrc: "assets/openai.png" },
    text,
    blocks: parseMarkdown(text),
    attachments: [],
    waiting: false,
    truncated: false,
    at: "",
    ...extras
  };
}

describe("chat incremental diffing and stream throttling", () => {
  test("a warm resume keeps the draft and transcript mounted, then appends missed messages", async (t) => {
    const h = createPageHarness({ canWrite: () => true });
    await h.boot();
    const items = [messageSummary({ messageId: "m1" })];
    h.responders["message.list"] = () => ({ items, nextCursor: null });
    const patches: Record<string, unknown>[] = [];
    const runtime = createRecordingPageRuntime();
    const flusher = createChatDataFlusher({
      applyPatch(patch, done) { patches.push(patch); done?.(); },
      onScrollRequested: runtime.scrollToBottom
    });
    const controller = createChatController({
      connection: h.connection,
      conversationId: "c1",
      runtime: { ...runtime, scrollToBottom: (options) => flusher.requestScroll({
        force: !!options?.force, immediate: !!options?.immediate
      }) },
      setData: flusher.push
    });
    t.after(() => { controller.stop(); flusher.dispose(); h.connection.dispose(); });
    controller.start();
    await h.pump();
    controller.onDraftInput({ detail: { value: "unfinished draft" } });
    await h.settle();
    const initialScrolls = runtime.scrollToBottomCount();
    assert.ok(initialScrolls > 0);
    assert.equal(patches[0].showComposer, true);

    function background() {
      controller.stop();
      flusher.pause();
      h.connection.notifyBackground();
      patches.length = 0;
    }
    background();
    h.connection.notifyForeground();
    controller.start();
    await h.pump();
    assert.equal(runtime.scrollToBottomCount(), initialScrolls);
    assert.ok(patches.every(p => !("draft" in p || "messages" in p || "showComposer" in p)));

    background();
    h.dropSocket();
    items.push(messageSummary({ messageId: "m2", role: "assistant", content: "reply" }));
    h.connection.notifyForeground();
    controller.start();
    await h.settle();
    assert.ok(patches.some(p => p.canSend === false && p.canSubmit === false));
    h.open();
    await h.pump();
    assert.ok(patches.some(p => p.canSend === true));
    assert.ok(patches.every(p => !("draft" in p || "messages" in p || "showComposer" in p)));
    assert.ok(patches.some(p => "messages[1]" in p));
    assert.equal(runtime.scrollToBottomCount(), initialScrolls + 1);
  });

  test("late setData callbacks from before onHide cannot move the resumed page", () => {
    const commits: Array<() => void> = [];
    const scrolls: ChatScrollRequest[] = [];
    let measured = 0;
    const flusher = createChatDataFlusher({
      applyPatch: (_, done) => { if (done) commits.push(done); },
      onPatchCommitted: () => { measured++; },
      onScrollRequested: request => scrolls.push(request)
    });
    flusher.push(makePageData());
    flusher.requestScroll({ immediate: true, force: true });
    flusher.pause();
    flusher.push(makePageData({ draft: "new" }));
    flusher.requestScroll({ immediate: false, force: false });
    commits[0]();
    assert.equal(measured, 0);
    assert.deepEqual(scrolls, []);
    commits[1]();
    assert.equal(measured, 1);
    assert.deepEqual(scrolls, [{ immediate: false, force: false }]);
  });

  test("parseMarkdown caches repeated parses and returns the same blocks reference", () => {
    const sample = "# 标题\n\n第一段包含 **加粗** 与 `code`。";
    const first = parseMarkdown(sample);
    const second = parseMarkdown(sample);
    assert.equal(first, second);
  });

  test("diffChatPageData returns null for identical views and patches only changed tail blocks while streaming", () => {
    const historyUser = makeMessage("m1", "m1", "帮我总结一下", { role: "user", roleLabel: "我", agent: undefined, at: "10:00" });
    const prevLive = makeMessage("live/r1", "run/r1", "第一段已完成。\n\n第二段正在");
    const nextLive = makeMessage("live/r1", "run/r1", "第一段已完成。\n\n第二段正在输出中");

    const prev = makePageData({
      messages: [historyUser, prevLive],
      activeRun: {
        runId: "r1",
        status: "running",
        statusLabel: "运行中",
        isRunning: true,
        waiting: false,
        replyMessageId: "live/r1",
        errorMessage: "",
        canStop: true,
        canConfirmStop: false,
        stopping: false,
        stopHint: ""
      }
    });
    const same = makePageData({
      messages: [
        makeMessage("m1", "m1", "帮我总结一下", { role: "user", roleLabel: "我", agent: undefined, at: "10:00" }),
        makeMessage("live/r1", "run/r1", "第一段已完成。\n\n第二段正在")
      ],
      activeRun: { ...prev.activeRun! }
    });
    assert.equal(diffChatPageData(prev, same), null);

    const next = makePageData({
      messages: [
        makeMessage("m1", "m1", "帮我总结一下", { role: "user", roleLabel: "我", agent: undefined, at: "10:00" }),
        nextLive
      ],
      activeRun: { ...prev.activeRun! }
    });
    const patch = diffChatPageData(prev, next);
    assert.ok(patch);
    assert.equal(Object.hasOwn(patch, "messages"), false, "must not resend the whole messages array");
    assert.equal(Object.hasOwn(patch, "messages[0]"), false, "unchanged history message must not be patched");
    assert.equal(Object.hasOwn(patch, "messages[1].blocks[0]"), false, "completed first paragraph must not be patched");
    assert.equal(patch["messages[1].text"], "第一段已完成。\n\n第二段正在输出中");
    assert.deepEqual(patch["messages[1].blocks[1]"], {
      type: "paragraph",
      spans: [{ type: "text", text: "第二段正在输出中" }]
    });
  });

  test("diffChatPageData hands off live reply to persisted message in place when renderKey stays stable", () => {
    const prev = makePageData({
      messages: [makeMessage("live/r1", "run/r1", "完整回复内容", { running: true, at: "" })]
    });
    const next = makePageData({
      messages: [makeMessage("msg-persisted", "run/r1", "完整回复内容", { running: false, at: "10:05" })]
    });
    const patch = diffChatPageData(prev, next);
    assert.deepEqual(patch, {
      "messages[0].id": "msg-persisted",
      "messages[0].running": false,
      "messages[0].at": "10:05"
    });
  });

  test("diffChatPageData appends new messages via indexed path and replaces array when prepending older history", () => {
    const m1 = makeMessage("m1", "m1", "第一条", { at: "10:00" });
    const m2 = makeMessage("m2", "m2", "第二条", { at: "10:01" });
    const m0 = makeMessage("m0", "m0", "更早一条", { at: "09:59" });

    const appendedPatch = diffChatPageData(makePageData({ messages: [m1] }), makePageData({ messages: [m1, m2] }));
    assert.deepEqual(appendedPatch, { "messages[1]": m2 });

    const prependedPatch = diffChatPageData(makePageData({ messages: [m1, m2] }), makePageData({ messages: [m0, m1, m2] }));
    assert.ok(prependedPatch && Object.hasOwn(prependedPatch, "messages"));
    assert.equal((prependedPatch.messages as readonly unknown[]).length, 3);
  });

  test("createChatDataFlusher throttles pure streaming updates, coalesces finish transitions, and scrolls after commit", () => {
    let clock = 1_000;
    const patches: Record<string, unknown>[] = [];
    const scrolls: ChatScrollRequest[] = [];
    const pendingCommits: Array<() => void> = [];
    const microtasks: Array<() => void> = [];
    let scheduledTimer: { fn: () => void; ms: number; id: number } | null = null;
    let nextTimerId = 1;

    const flusher = createChatDataFlusher({
      streamIntervalMs: 64,
      now: () => clock,
      applyPatch: (patch, onCommitted) => {
        patches.push(patch);
        if (onCommitted) pendingCommits.push(onCommitted);
      },
      onScrollRequested: (req) => scrolls.push(req),
      scheduleMicrotask: (fn) => microtasks.push(fn),
      scheduleTimer: (fn, ms) => {
        const id = nextTimerId++;
        scheduledTimer = { fn, ms, id };
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id) => {
        if (scheduledTimer && scheduledTimer.id === (id as unknown as number)) {
          scheduledTimer = null;
        }
      }
    });

    const runningRun = {
      runId: "r1",
      status: "running" as const,
      statusLabel: "运行中",
      isRunning: true,
      waiting: false,
      replyMessageId: "live/r1",
      errorMessage: "",
      canStop: true,
      canConfirmStop: false,
      stopping: false,
      stopHint: ""
    };

    // 1. Initial paint commits synchronously, and scroll waits for WebView commit callback.
    flusher.push(makePageData({ messages: [makeMessage("live/r1", "run/r1", "A")], activeRun: runningRun }));
    flusher.requestScroll({ immediate: true, force: true });
    assert.equal(patches.length, 1);
    assert.equal(scrolls.length, 0, "scroll must wait until setData commit callback fires");
    pendingCommits.shift()?.();
    assert.deepEqual(scrolls, [{ immediate: true, force: true }]);

    // 2. High-frequency chunks within 64ms are throttled into a single timer flush.
    clock += 10;
    flusher.push(makePageData({ messages: [makeMessage("live/r1", "run/r1", "AB")], activeRun: runningRun }));
    flusher.requestScroll({ immediate: true, force: false });
    clock += 10;
    flusher.push(makePageData({ messages: [makeMessage("live/r1", "run/r1", "ABC")], activeRun: runningRun }));
    flusher.requestScroll({ immediate: true, force: false });
    assert.equal(patches.length, 1, "chunks inside throttle window should not immediately setData");
    const pendingTimer = scheduledTimer as { fn: () => void; ms: number; id: number } | null;
    assert.ok(pendingTimer !== null && pendingTimer.ms === 54);

    clock += 54;
    scheduledTimer = null;
    pendingTimer.fn();
    assert.equal(patches.length, 2);
    assert.equal(patches[1]["messages[0].text"], "ABC");
    pendingCommits.shift()?.();
    assert.equal(scrolls.length, 2);
    assert.deepEqual(scrolls[1], { immediate: true, force: false });

    // 3. Multi-store run.finished updates cancel throttle and coalesce into one microtask flush.
    clock += 5;
    flusher.push(makePageData({ messages: [makeMessage("live/r1", "run/r1", "ABCD")], activeRun: runningRun }));
    assert.ok(scheduledTimer !== null);
    flusher.push(makePageData({ messages: [makeMessage("live/r1", "run/r1", "ABCD")], activeRun: null }));
    flusher.push(makePageData({ messages: [makeMessage("m1", "run/r1", "ABCD", { at: "10:05" })], activeRun: null }));
    assert.equal(scheduledTimer, null, "state transition must cancel pending throttle timer");
    while (microtasks.length > 0) {
      microtasks.shift()?.();
    }
    assert.equal(patches.length, 3);
    assert.equal(patches[2].activeRun, null);
    assert.equal(patches[2]["messages[0].id"], "m1");
    assert.equal(patches[2]["messages[0].at"], "10:05");
  });

  test("buildChatView keeps a stable renderKey from live stream through persisted reply and messageStore preserves hasMore during refresh", () => {
    const connection = createConnectionStore();
    const messages = createMessageStore();
    const runs = createRunStore();

    const seq = messages.beginFetch("c1", true);
    messages.applyPage("c1", seq, {
      items: [
        messageSummary({
          messageId: "m-user",
          conversationId: "c1",
          role: "user",
          content: "hi",
          createdAt: "2026-01-01T00:00:00.000Z"
        }) as unknown as MessageSummary
      ],
      nextCursor: "older-cursor"
    }, true);
    assert.equal(messages.thread("c1").hasMore, true);

    runs.onRunStarted({ runId: "r1", conversationId: "c1" });
    runs.onRunStream({
      runId: "r1",
      conversationId: "c1",
      index: 0,
      item: { kind: "text", role: "assistant", content: "正在回答", append: true }
    });
    const streamingView = buildChatView("c1", "Chat", messages.thread("c1"), connection.getState(), undefined, {
      run: runs.latestRunForConversation("c1"),
      decisions: [],
      stopState: null,
      decisionState: () => null
    });
    const streamingReply = streamingView.messages[1];
    assert.equal(streamingReply.id, "live/r1");
    assert.equal(streamingReply.renderKey, "run/r1");
    assert.equal(streamingReply.running, true);

    // Starting a background refresh on run.finished must not hide the hasMore button before applyPage settles.
    const refreshSeq = messages.beginFetch("c1", true);
    assert.equal(messages.thread("c1").hasMore, true);

    runs.onRunFinished({ runId: "r1", conversationId: "c1" });
    messages.applyPage("c1", refreshSeq, {
      items: [
        messageSummary({
          messageId: "m-user",
          conversationId: "c1",
          role: "user",
          content: "hi",
          createdAt: "2026-01-01T00:00:00.000Z"
        }) as unknown as MessageSummary,
        messageSummary({
          messageId: "m-assistant",
          conversationId: "c1",
          role: "assistant",
          runId: "r1",
          content: "正在回答",
          createdAt: "2026-01-01T00:01:00.000Z"
        }) as unknown as MessageSummary
      ],
      nextCursor: "older-cursor"
    }, true);

    const finishedView = buildChatView("c1", "Chat", messages.thread("c1"), connection.getState(), undefined, {
      run: runs.latestRunForConversation("c1"),
      decisions: [],
      stopState: null,
      decisionState: () => null
    });
    const persistedReply = finishedView.messages[1];
    assert.equal(persistedReply.id, "m-assistant");
    assert.equal(persistedReply.renderKey, "run/r1", "renderKey must stay identical to avoid remounting the bubble");
    assert.equal(persistedReply.running, false);
  });

  test("scrollToBottom uses duration 0 for immediate streaming scrolls and 120ms for normal scrolls", () => {
    const calls: Array<{ scrollTop?: number; duration?: number }> = [];
    const runtime = createWechatPageRuntime({
      navigateTo() {},
      navigateBack() {},
      reLaunch() {},
      switchTab() {},
      showToast() {},
      showModal() {},
      stopPullDownRefresh() {},
      pageScrollTo(option) {
        calls.push({ scrollTop: option.scrollTop, duration: option.duration });
      }
    });

    runtime.scrollToBottom?.({ immediate: true });
    runtime.scrollToBottom?.({ immediate: false });
    runtime.scrollToBottom?.();
    assert.deepEqual(
      calls.map((c) => c.duration),
      [0, 120, 120]
    );
  });

  test("diffChatPageData and isPureStreamingUpdate detect usagePill changes including loading", () => {
    const pill = (loading: boolean, text = "5h 剩 80%"): UsagePillView => ({
      text,
      tone: "ok",
      loading,
      updatedText: "刚刚更新",
      detail: {
        provider: "codex",
        name: "Codex",
        iconKey: "openai",
        iconSrc: "/assets/agents/openai.png",
        planLabel: "Plus",
        expanded: true,
        expandable: true,
        expandHint: "共 1 项",
        notice: "",
        summary: { key: ":18000:0", label: "5 小时额度", leftText: "剩余 80%", leftPercent: 80, tone: "ok", resetText: "" },
        groups: [
          {
            key: "",
            label: "",
            rows: [{ key: ":18000:0", label: "5 小时额度", leftText: "剩余 80%", leftPercent: 80, tone: "ok", resetText: "" }]
          }
        ],
        creditsText: ""
      }
    });
    const runningRun = {
      runId: "r1",
      status: "running" as const,
      statusLabel: "运行中",
      isRunning: true,
      waiting: false,
      replyMessageId: "live/r1",
      errorMessage: "",
      canStop: true,
      canConfirmStop: false,
      stopping: false,
      stopHint: ""
    };

    const prev = makePageData({ activeRun: runningRun, usagePill: pill(false) });
    const same = makePageData({ activeRun: { ...runningRun }, usagePill: pill(false) });
    assert.equal(diffChatPageData(prev, same), null);

    const nextLoading = makePageData({ activeRun: { ...runningRun }, usagePill: pill(true) });
    const loadingPatch = diffChatPageData(prev, nextLoading);
    assert.ok(loadingPatch && Object.hasOwn(loadingPatch, "usagePill"));
    assert.equal(isPureStreamingUpdate(prev, nextLoading), false);

    const nextText = makePageData({ activeRun: { ...runningRun }, usagePill: pill(false, "5h 剩 75%") });
    const textPatch = diffChatPageData(prev, nextText);
    assert.ok(textPatch && Object.hasOwn(textPatch, "usagePill"));
    assert.equal(isPureStreamingUpdate(prev, nextText), false);
  });

  test("toggling message collapsed state patches only changed message fields and bypasses stream throttle", () => {
    const collapsedMsg = makeMessage("m0", "m0", "短预览…", {
      collapsed: true,
      expandable: true,
      expandLabel: "展开全文",
      clippedByClient: false
    });
    const expandedMsg = makeMessage("m0", "m0", "完整正文内容", {
      collapsed: false,
      expandable: true,
      expandLabel: "收起",
      clippedByClient: false
    });
    const runningRun = {
      runId: "r1",
      status: "running" as const,
      statusLabel: "运行中",
      isRunning: true,
      waiting: false,
      replyMessageId: "live/r1",
      errorMessage: "",
      canStop: true,
      canConfirmStop: false,
      stopping: false,
      stopHint: ""
    };
    const prev = makePageData({ messages: [collapsedMsg], activeRun: runningRun });
    const next = makePageData({ messages: [expandedMsg], activeRun: { ...runningRun } });
    const patch = diffChatPageData(prev, next);
    assert.ok(patch);
    assert.equal(Object.hasOwn(patch, "messages"), false);
    assert.equal(patch["messages[0].collapsed"], false);
    assert.equal(patch["messages[0].expandLabel"], "收起");
    assert.equal(isPureStreamingUpdate(prev, next), false);
  });

  test("digest rail, sheet and highlight updates diff cleanly and bypass stream throttle", () => {
    const runningRun = {
      runId: "r1",
      status: "running" as const,
      statusLabel: "运行中",
      isRunning: true,
      waiting: false,
      replyMessageId: "live/r1",
      errorMessage: "",
      canStop: true,
      canConfirmStop: false,
      stopping: false,
      stopHint: ""
    };
    const railA = {
      ...EMPTY_DIGEST_RAIL,
      visible: true,
      totalTopics: 2,
      ticks: [
        { topicIndex: 0, topicId: "t1", status: "done" as const, isActive: false, scale: "normal" as const },
        { topicIndex: 1, topicId: "t2", status: "open" as const, isActive: true, scale: "normal" as const }
      ]
    };
    const railB = {
      ...railA,
      scrubbing: true,
      preview: {
        topicId: "t1",
        indexLabel: "1 / 2",
        title: "需求一",
        summary: "摘要",
        status: "done" as const,
        statusLabel: "已完成",
        turnLabel: "",
        filesText: "chat.ts"
      }
    };

    const prev = makePageData({ activeRun: runningRun, digestRail: railA });
    const same = makePageData({
      activeRun: { ...runningRun },
      digestRail: { ...railA, ticks: railA.ticks.map((item) => ({ ...item })) }
    });
    assert.equal(diffChatPageData(prev, same), null);

    const nextScrub = makePageData({ activeRun: { ...runningRun }, digestRail: railB });
    const patch = diffChatPageData(prev, nextScrub);
    assert.ok(patch && Object.hasOwn(patch, "digestRail"));
    assert.equal(isPureStreamingUpdate(prev, nextScrub), false);

    const nextHighlight = makePageData({
      activeRun: { ...runningRun },
      digestRail: { ...railA, ticks: railA.ticks.map((item) => ({ ...item })) },
      highlightedMessageId: "m1"
    });
    const hlPatch = diffChatPageData(prev, nextHighlight);
    assert.equal(hlPatch?.highlightedMessageId, "m1");
    assert.equal(isPureStreamingUpdate(prev, nextHighlight), false);
  });
});
