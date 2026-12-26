import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageSummary } from "../miniprogram/protocol/remote.generated";
import * as appSession from "../miniprogram/services/appSession";
import * as theme from "../miniprogram/services/theme";
import { buildYearReview, yearLetterPrompt, type ReviewReads } from "../miniprogram/services/yearReview";
import { setPageRuntime, resetPageRuntime } from "../miniprogram/platform/pageRuntime";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";

const now = new Date(2026, 11, 25, 20);
const date = new Date(2026, 0, 1, 0, 1).toISOString();
const conversation = { conversationId: "private-id", title: "private-project", updatedAt: date, archived: false };
function message(id: string, content: string, patch: Partial<MessageSummary> = {}): MessageSummary {
  return { messageId: id, conversationId: conversation.conversationId, content, createdAt: date, role: "user", ...patch };
}
function source(items: MessageSummary[]): ReviewReads {
  return {
    async listConversations() { return { ok: true, value: { items: [conversation], nextCursor: null } }; },
    async listMessages() { return { ok: true, value: { items, nextCursor: null } }; }
  };
}
const generate = (reads: ReviewReads) => buildYearReview(reads, now, () => true, () => {});

test("only counts this local year's user messages, deduplicating overlapping pages", async () => {
  const first = message("1", "继续");
  const reads = source([]);
  reads.listConversations = async page => ({ ok: true, value: {
    items: [conversation], nextCursor: page?.cursor ? null : "more"
  } });
  reads.listMessages = async (_, page) => ({ ok: true, value: {
    items: page?.cursor ? [first, message("2", "继续！"), message("3", "调研方案"), message("4", "分析方案"),
      message("5", "private-password", { createdAt: now.toISOString() })] : [first,
      message("6", "继续", { role: "assistant" }), message("7", "继续", { role: "system" }),
      message("8", "继续", { createdAt: new Date(2025, 11, 31, 23, 59).toISOString() }),
      message("9", "继续", { createdAt: new Date(2026, 11, 26).toISOString() })],
    nextCursor: page?.cursor ? null : "older"
  } });
  const report = await generate(reads);
  assert.ok(report?.ready);
  assert.equal(report.conversations, 1);
  assert.equal(report.days, 2);
  assert.equal(report.messages, 5);
  assert.equal(report.months[0].count, 4);
  assert.equal(report.months[11].count, 1);
  assert.equal(report.phrase, "「继续」× 2");
  assert.equal(report.name, "续集总导演");
  assert.deepEqual(report.topics, [{ label: "研究", count: 2 }]);
  assert.equal(report.shareTitle, "2026 · 我的年度画像是「续集总导演」｜和 AI 聊了 2 天");
  assert.doesNotMatch(JSON.stringify(report), /private-/);
});

test("empty and sparse histories have no personality or share title", async () => {
  for (const items of [[], [message("a", "继续")]]) {
    const report = await generate(source(items));
    assert.ok(report);
    assert.equal(report.messages, items.length);
    assert.equal(report.ready, false);
    assert.equal(report.joke, "");
    assert.equal(report.shareTitle, "");
    assert.ok(report.months.every(month => Number.isFinite(month.height)));
  }
});

test("repeated cursors stop and truncated or foreign messages cannot influence keywords", async () => {
  const reads = source([]);
  let calls = 0;
  reads.listMessages = async () => ({ ok: true, value: {
    items: [message(String(++calls), "脚本", { truncated: true }), message("x", "脚本", { conversationId: "foreign" })],
    nextCursor: "repeat"
  } });
  const report = await generate(reads);
  assert.equal(calls, 2);
  assert.ok(report?.partial);
  assert.equal(report.messages, 2);
  assert.deepEqual(report.topics, []);
});

test("cancellation during a read drops its result and prevents further requests", async () => {
  const reads = source([]);
  let active = true;
  reads.listMessages = async () => {
    active = false;
    return { ok: true, value: { items: [message("a", "继续")], nextCursor: "more" } };
  };
  const result = await buildYearReview(reads, now, () => active, done => assert.equal(done, 0));
  assert.equal(result, null);
});

test("failed reads do not produce a misleading empty report or surface server details", async () => {
  const reads = source([]);
  reads.listMessages = async () => ({ ok: false, error: { code: "host_offline", retryable: true, message: "private-error" } });
  await assert.rejects(generate(reads), { message: "message list unavailable" });
});

test("generation is opt-in, host changes invalidate reads, and sharing requires a preview", async t => {
  const createdAt = new Date().toISOString();
  const reads = source(Array.from({ length: 6 }, (_, i) => message(String(i), "继续", { createdAt })));
  let calls = 0;
  reads.listConversations = async () => {
    calls++;
    return { ok: true, value: { items: [{ ...conversation, updatedAt: createdAt }], nextCursor: null } };
  };
  let host = "a";
  let signedIn = true;
  let changed!: () => void;
  let authChanged!: () => void;
  const runtime = createRecordingPageRuntime();
  setPageRuntime(runtime);
  t.after(resetPageRuntime);
  const requests: unknown[] = [];
  const drafts: string[] = [];
  const sent: string[] = [];
  let created = true;
  const session = {
    auth: {
      getState: () => ({ mode: "wechat", hasCredential: signedIn, status: signedIn ? "signedIn" : "expired" }),
      subscribe(fn: () => void) { authChanged = fn; return () => {}; }
    },
    connection: {
      reads, getHostId: () => host, getSnapshot: () => ({ status: "online" }),
      canWrite: () => true,
      butler: { async ensureSession(options: unknown) {
        requests.push(options);
        return { ok: true, created, conversationId: "letter-chat" };
      } },
      sends: {
        setDraft(id: string, content: string) { assert.equal(id, "letter-chat"); drafts.push(content); },
        async send(id: string) { sent.push(id); return { started: true }; }
      },
      state: { async loadConversations() {} },
      stores: { host: { subscribe(fn: () => void) { changed = fn; return () => {}; } } }
    }
  };
  t.mock.method(appSession, "getAppSession", () => session);
  t.mock.method(theme, "attachPageTheme", () => () => {});
  interface ReviewPage {
    data: {
      report: unknown; loading: boolean; preview: boolean; error: string; style: string; prompt: string; showPrompt: boolean;
      posterReady: boolean; saving: boolean; needsAlbumPermission: boolean; posterError: string;
      picker: { text: string } | null;
      poster: { text: string } | null;
    };
    openPicker(): void;
    editSource(event: { detail: { value: string } }): void;
    selectQuotes(event: { detail: { value: string[] } }): void;
    openPoster(): void;
    closePoster(): void;
    canvas: WechatMiniprogram.Canvas | null;
    savePoster(): Promise<void>;
    selectStyle(event: { currentTarget: { dataset: { style: string } } }): void;
    togglePrompt(): void;
    setData(patch: object): void;
    generate(): Promise<void>;
    onShow(): void;
    onHide(): void;
    previewShare(): void;
    onShareAppMessage(event: { from: string }): { title: string; path: string; imageUrl: string };
  }
  const globals = globalThis as unknown as { Page?: (page: ReviewPage) => void };
  const original = globals.Page;
  let page!: ReviewPage;
  globals.Page = definition => { page = definition; };
  t.after(() => { globals.Page = original; });
  await import("../miniprogram/pages/year-review/year-review");
  page.setData = patch => Object.assign(page.data, patch);
  page.onShow();
  assert.equal(calls, 0);
  const pending = page.generate();
  host = "b";
  changed();
  await pending;
  assert.equal(page.data.report, null);
  assert.equal(page.data.loading, false);
  await page.generate();
  assert.ok(page.data.report);
  const button = { from: "button" };
  assert.doesNotMatch(page.onShareAppMessage(button).title, /续集总导演/);
  page.previewShare();
  const card = page.onShareAppMessage(button);
  assert.match(card.title, /续集总导演/);
  assert.equal(card.path, "/pages/index/index");
  assert.equal(card.imageUrl, "/assets/icons/brand-app-icon.png");
  assert.doesNotMatch(page.onShareAppMessage({ from: "menu" }).title, /续集总导演/);
  await t.test("only checked copy reaches a poster, never the friend card, and sign-out clears drafts", () => {
    page.openPicker();
    page.editSource({ detail: { value: "第一句。private-note。最后一句。" } });
    page.selectQuotes({ detail: { value: ["最后一句。", "第一句。"] } });
    page.openPoster();
    assert.equal(page.data.poster?.text, "第一句。 最后一句。");
    assert.doesNotMatch(JSON.stringify(page.data.poster), /private-note/);
    page.closePoster();
    assert.equal(page.data.picker?.text, "第一句。 最后一句。");
    page.selectQuotes({ detail: { value: ["最后一句。"] } });
    page.openPoster();
    assert.equal(page.data.poster?.text, "最后一句。");
    page.previewShare();
    assert.equal(page.data.preview, false);
    assert.doesNotMatch(JSON.stringify(page.onShareAppMessage(button)), /private-note|最后一句/);
    signedIn = false;
    authChanged();
    assert.equal(page.data.poster, null);
    assert.equal(page.data.picker, null);
  });
  assert.equal(page.data.preview, false);
  assert.equal(page.data.report, null);
  await page.generate();
  assert.match(page.data.error, /登录/);
  assert.equal(calls, 2);
  page.onHide();

  await t.test("album save handles denial, cancellation, retries, duplicate taps and host changes", async sub => {
    signedIn = true;
    page.onShow();
    page.canvas = {} as WechatMiniprogram.Canvas;
    page.data.posterReady = true;
    const platform = globalThis as unknown as { wx?: unknown };
    const originalWx = platform.wx;
    sub.after(() => { platform.wx = originalWx; });
    let failure = "auth deny";
    let saves = 0;
    platform.wx = {
      canvasToTempFilePath(options: WechatMiniprogram.CanvasToTempFilePathOption) {
        options.success?.({ tempFilePath: "poster.png", errMsg: "ok" });
      },
      async saveImageToPhotosAlbum({ filePath }: { filePath: string }) {
        assert.equal(filePath, "poster.png");
        saves++;
        if (failure) throw { errMsg: `saveImageToPhotosAlbum:fail ${failure}` };
      }
    };
    await page.savePoster();
    assert.equal(page.data.needsAlbumPermission, true);
    assert.match(page.data.posterError, /允许/);
    assert.equal(page.data.saving, false);
    failure = "cancel";
    await page.savePoster();
    assert.equal(page.data.needsAlbumPermission, false);
    assert.equal(page.data.posterError, "");
    failure = "private-failure";
    await page.savePoster();
    assert.match(page.data.posterError, /重试/);
    assert.doesNotMatch(page.data.posterError, /private/);
    assert.deepEqual(runtime.toasts, []);
    failure = "";
    await Promise.all([page.savePoster(), page.savePoster()]);
    assert.equal(saves, 4);
    assert.deepEqual(runtime.toasts, ["已保存到相册"]);
    const pendingSave = page.savePoster();
    host = "other";
    changed();
    await pendingSave;
    assert.equal(saves, 4);
    assert.equal(page.canvas, null);
    assert.equal(page.data.saving, false);
    assert.equal(page.data.posterReady, false);
    page.onHide();
  });

  await t.test("only explicit letter requests start a fresh Butler chat, never reuse or share it", async () => {
    signedIn = true;
    page.onShow();
    assert.equal(page.data.style, "roast");
    const select = (style: string) => page.selectStyle({ currentTarget: { dataset: { style } } });
    select("letter");
    page.togglePrompt();
    assert.equal(page.data.showPrompt, true);
    assert.equal(page.data.prompt, yearLetterPrompt(new Date().getFullYear()));
    select("roast");
    assert.equal(page.data.showPrompt, false);
    select("letter");
    assert.equal(requests.length, 0);
    const pendingLetter = page.generate();
    host = "c";
    changed();
    await pendingLetter;
    assert.equal(drafts.length, 0);
    created = false;
    await page.generate();
    assert.equal(sent.length, 0);
    assert.match(page.data.error, /新会话/);
    created = true;
    await Promise.all([page.generate(), page.generate()]);
    assert.deepEqual(requests, Array(3).fill({ createNew: true }));
    assert.deepEqual(drafts, [page.data.prompt]);
    assert.deepEqual(sent, ["letter-chat"]);
    assert.equal(calls, 2);
    assert.deepEqual(runtime.navigations, ["/pages/chat/chat?conversationId=letter-chat"]);
    assert.doesNotMatch(JSON.stringify(page.onShareAppMessage(button)), /letter-chat|请给我写一封信/);
    page.onHide();
  });
});

test("the letter keeps the open-ended request and follows the review year", () => {
  const prompt = yearLetterPrompt(2026);
  assert.match(prompt, /^2026年快要结束了，请给我写一封信吧。/);
  assert.match(prompt, /不必刻意讨好我，不必为了安慰而安慰，也不必遵循任何固定的结构/);
  assert.match(prompt, /请不要局限于我们最近的聊天/);
  assert.match(prompt, /我想读一封真正写给我的、属于2026年的信。/);
  assert.doesNotMatch(yearLetterPrompt(2027), /2026/);
});
