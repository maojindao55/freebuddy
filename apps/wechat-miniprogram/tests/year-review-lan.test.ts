import assert from "node:assert/strict";
import { test } from "node:test";
import { DEV_DESKTOP_HOST_ID } from "../miniprogram/config/devDesktop";
import { resetActiveEnvironment } from "../miniprogram/config/runtimeConfig";
import { resetPageRuntime, setPageRuntime } from "../miniprogram/platform/pageRuntime";
import { resetWechatApi, setWechatApi } from "../miniprogram/platform/wechatApiProvider";
import {
  activateDemoSession, activateDevDesktop, getAppSession, isDevDesktopLanSession, resetAppSession
} from "../miniprogram/services/appSession";
import { resetThemeStore } from "../miniprogram/services/theme";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import {
  adminAuthOkFrame, createSocketHub, framesOfMethod, messageSummary, rpcFailureFrame, rpcResponseFrame, snapshotPayload
} from "./helpers/fakeTransport";
import { createFakeWechatApi } from "./helpers/fakeWechatApi";
import { settle } from "./helpers/pageHarness";

interface ReviewPage {
  data: {
    signedIn: boolean; devLan: boolean; error: string; butlerChat: string;
    hasLetter: boolean; summaryThrough: string; year: number;
    poster: { word: string; messages: number } | null;
    letter: { lines: string[] } | null;
  };
  setData(patch: object): void;
  onShow(): void;
  onHide(): void;
  onUnload(): void;
  openPrevious(): Promise<void>;
  closePoster(): void;
  selectStyle(event: { currentTarget: { dataset: { style: string } } }): void;
  generate(): Promise<void>;
  onShareAppMessage(): { path: string };
}

test("annual reviews use the active develop LAN session for statistics, inscriptions and letters", async t => {
  const api = createFakeWechatApi({ envVersion: "develop" });
  const hub = createSocketHub();
  let nonce = 0;
  setWechatApi({
    ...api, connectSocket: ({ url }) => hub.createSocket(url),
    getRandomValues: ({ length }) => ({ randomValues: new Uint8Array(length).fill(++nonce).buffer })
  });
  setPageRuntime(createRecordingPageRuntime());
  const globals = globalThis as unknown as { Page?: (page: ReviewPage) => void };
  const original = globals.Page;
  let page!: ReviewPage;
  globals.Page = definition => { page = definition; };
  t.after(() => {
    page?.onHide();
    globals.Page = original;
    resetAppSession();
    resetThemeStore();
    resetPageRuntime();
    resetActiveEnvironment();
    resetWechatApi();
  });
  await import("../miniprogram/pages/year-review/year-review");
  page.setData = patch => Object.assign(page.data, patch);

  const token = "temporary-lan-credential";
  const host = DEV_DESKTOP_HOST_ID;
  const answered = new Set<string>();
  async function respond(method: string, result: unknown) {
    await settle();
    const frame = framesOfMethod(hub.last(), method).find(f => !answered.has(String(f.id)));
    assert.ok(frame, `expected ${method}, page error: ${page.data.error}`);
    assert.equal(frame.hostId, host);
    const id = String(frame.id);
    answered.add(id);
    hub.deliver(result === null ? rpcFailureFrame(host, id, "internal_error") : rpcResponseFrame(host, id, result));
    return (frame.payload as { params: Record<string, unknown> }).params;
  }

  // The loopback shortcut has the same DEV credential type and host ID but is not a LAN session.
  assert.ok((await activateDevDesktop(token)).ok);
  hub.last().fireOpen();
  hub.deliver(adminAuthOkFrame());
  page.onShow();
  assert.equal(page.data.signedIn, false);
  await page.generate();
  assert.equal(framesOfMethod(hub.last(), "conversation.yearSummary").length, 0);
  page.onHide();

  assert.ok((await activateDevDesktop(token, undefined, { lanHost: "192.168.1.20" })).ok);
  const lan = getAppSession();
  page.onShow();
  assert.equal(page.data.devLan, true);
  assert.equal(page.data.signedIn, true);
  await page.generate();
  assert.match(page.data.error, /连接电脑/);
  hub.last().fireOpen();
  hub.deliver(adminAuthOkFrame());
  await respond("sync.snapshot", snapshotPayload(host, 1));

  async function answerAI(conversationId: string, content: string) {
    const runId = "run-" + conversationId;
    const ensure = await respond("butler.session.ensure", {
      conversationId, created: true, agentId: "cli-butlerbuddy", title: "ButlerBuddy"
    });
    assert.equal(ensure.createNew, true);
    const send = await respond("conversation.send", { conversationId, runId, messageId: "user" });
    assert.equal(send.conversationId, conversationId);
    await respond("message.list", { items: [], nextCursor: null });
    await respond("conversation.list", { items: [], nextCursor: null });
    if (conversationId === "letter") {
      // No run events were delivered. Recover the finished task without a sign-off.
      await respond("task.list", {
        items: [{ taskId: runId, conversationId, status: "completed", title: "写信", updatedAt: new Date().toISOString() }],
        nextCursor: null
      });
    }
    await respond("message.list", {
      items: [messageSummary({ role: "assistant", conversationId, runId, content })], nextCursor: null
    });
    return String(send.content);
  }

  const summary = page.generate();
  await respond("conversation.yearSummary", {
    messages: 3, conversations: 1, days: 1, longestStreak: 1, peakCount: 3, earlyDays: 0,
    partners: 1, months: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  });
  assert.match(await answerAI("inscription", "拓\n「你把草稿写成了故事」"), /3 条用户消息/);
  await summary;
  assert.equal(page.data.poster?.messages, 3);
  assert.equal(page.data.poster?.word, "拓");
  page.closePoster();

  page.selectStyle({ currentTarget: { dataset: { style: "letter" } } });
  const letter = page.generate();
  assert.match(await answerAI("letter", "**愿你继续执笔。**"), /请给我写一封信/);
  await respond("butler.overview", null);
  await respond("conversation.models", { models: [] });
  await letter;
  assert.equal(page.data.letter?.lines[0], "愿你继续执笔。");
  page.onHide();
  page.onUnload();
  page.onShow();
  assert.equal(page.data.hasLetter, true);
  assert.ok(page.data.summaryThrough);
  page.selectStyle({ currentTarget: { dataset: { style: "summary" } } });
  await page.openPrevious();
  assert.equal(page.data.poster?.word, "拓");
  assert.equal(framesOfMethod(hub.last(), "conversation.yearSummary").length, 1);
  page.closePoster();
  page.selectStyle({ currentTarget: { dataset: { style: "letter" } } });
  const reread = page.openPrevious();
  const read = await respond("message.list", {
    items: [messageSummary({ role: "assistant", conversationId: "letter", runId: "run-letter", content: "**愿你继续执笔。**" })],
    nextCursor: null
  });
  assert.equal(read.conversationId, "letter");
  await respond("butler.overview", null);
  await respond("conversation.models", { models: [] });
  await reread;
  assert.equal(page.data.letter?.lines[0], "愿你继续执笔。");
  assert.equal(framesOfMethod(hub.last(), "conversation.send").length, 2);
  assert.equal(api.calls.includes("login"), false);
  assert.equal(api.storage.size, 0);
  assert.doesNotMatch(JSON.stringify([page.data, page.onShareAppMessage()]), /temporary-lan|192\.168\./);

  await lan.auth.logout();
  assert.equal(lan.connection.yearReviews.get(host, page.data.year), undefined);
  assert.equal(page.data.signedIn, false);
  assert.equal(page.data.summaryThrough, "");
  assert.equal(page.data.hasLetter, false);
  assert.equal(page.data.letter, null);
  await page.generate();
  assert.equal(framesOfMethod(hub.last(), "butler.session.ensure").length, 2);
  page.onHide();
  activateDemoSession();
  assert.equal(isDevDesktopLanSession(lan), false);
  page.onShow();
  assert.equal(page.data.devLan, false);
  assert.equal(page.data.signedIn, false);
  assert.equal(page.data.butlerChat, "");
});
