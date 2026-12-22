import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import type { ButlerController, ButlerMemoryDraft } from "../miniprogram/pages/butler/controller";
import type { ConversationsController, ConversationsPageData } from "../miniprogram/pages/conversations/controller";
import { resetPageRuntime, setPageRuntime } from "../miniprogram/platform/pageRuntime";
import { resetWechatApi, setWechatApi } from "../miniprogram/platform/wechatApiProvider";
import * as appSession from "../miniprogram/services/appSession";
import { getThemeStore, resetThemeStore } from "../miniprogram/services/theme";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { conversationSummary, ISOTIME, snapshotPayload } from "./helpers/fakeTransport";
import { createFakeWechatApi } from "./helpers/fakeWechatApi";
import { createPageHarness, PAGE_HOST, PAGE_HOST_2 } from "./helpers/pageHarness";

const pages = {
  home: () => import("../miniprogram/pages/home/home"),
  conversations: () => import("../miniprogram/pages/conversations/conversations"),
  brief: () => import("../miniprogram/pages/brief/brief"),
  butler: () => import("../miniprogram/pages/butler/butler")
};

interface TestPage {
  data: Record<string, unknown>;
  controller: unknown;
  onLoad(query: object): void;
  onShow(): void;
  onHide(): void;
  onUnload(): void;
  setData(patch: Record<string, unknown>): void;
}

for (const [name, register] of Object.entries(pages)) {
  test(`${name} resumes without re-sending unchanged page content or draft input`, async (t) => {
    const h = createPageHarness({ canWrite: () => true });
    const api = createFakeWechatApi();
    const session = appSession.createAppSession({
      api, connection: h.connection, devTokenSession: h.tokenSession,
      environment: resolveEnvironment({ envVersion: "develop", override: "local" })
    });
    t.mock.method(appSession, "getAppSession", () => session);
    setWechatApi(api);
    setPageRuntime(createRecordingPageRuntime());
    const globals = globalThis as unknown as { Page?: (page: TestPage) => void; wx?: unknown };
    const { Page, wx } = globals;
    let page!: TestPage;
    globals.Page = (definition) => { page = definition; };
    globals.wx = { getWindowInfo: () => ({ windowWidth: 375, statusBarHeight: 30 }) };
    t.after(() => {
      page?.onUnload();
      session.dispose();
      resetThemeStore();
      resetPageRuntime();
      resetWechatApi();
      globals.Page = Page;
      globals.wx = wx;
    });
    const conversations = [conversationSummary()];
    h.responders["sync.snapshot"] = () => snapshotPayload(PAGE_HOST, 7, { conversations });
    h.responders["conversation.list"] = () => ({ items: conversations, nextCursor: null });
    Object.assign(h.responders, {
      "brief.list": () => ({ items: [] }),
      "brief.get": () => ({ brief: null }),
      "usage.summary": () => ({ fetchedAt: ISOTIME, providers: [] }),
      "butler.overview": () => ({
        available: true, agentId: "cli-butlerbuddy", agentName: "ButlerBuddy",
        inboxSummary: { pendingCount: 0, unreadCount: 0 },
        inboxItems: [], dispatches: [], memories: [], updatedAt: ISOTIME,
        proactiveSettings: {
          replyMode: "all", quietHoursEnabled: false, quietHoursStart: "23:00", quietHoursEnd: "08:00"
        }
      })
    });
    await h.boot();
    await register();
    const keys: string[] = [];
    // Mirror the synchronous page.data writes, including WeChat's field paths.
    page.data = structuredClone(page.data);
    page.setData = (patch) => {
      for (const [path, value] of Object.entries(patch)) {
        keys.push(path);
        const [key, field] = path.split(".");
        if (field) (page.data[key] as Record<string, unknown>)[field] = value;
        else page.data[key] = value;
      }
    };
    page.onLoad({});
    page.onShow();
    await h.pump();
    if (name === "butler") {
      const controller = page.controller as ButlerController;
      controller.selectTab("memory");
      controller.openNewMemory();
      controller.setMemoryDraftTitle("标题");
      controller.setMemoryDraftContent("未保存");
    } else if (name === "conversations") {
      assert.equal(page.data.totalConversationCount, 1);
      assert.equal(page.data.totalRecentCount, 1);
      const controller = page.controller as ConversationsController;
      controller.openCreate();
      controller.setCreateTitle("未保存");
      await h.pump();
      assert.ok(keys.includes("createForm.projects"));
    }

    for (const reconnect of [false, true]) {
      keys.length = 0;
      page.onHide();
      session.onHide();
      if (reconnect) h.dropSocket();
      session.onShow();
      page.onShow();
      await h.settle();
      if (reconnect) h.open();
      await h.pump();
      const rewrites = keys.filter((key) => /^(theme|activeDate|datePills|createForm$|createForm\.title|memoryDraft)/.test(key));
      assert.deepEqual(rewrites, []);
      if (!reconnect) {
        // Only a brief read with no cached body should need to disable its generate button.
        assert.deepEqual(keys.filter((key) => key !== "canGenerate"), []);
      }
      if (name === "brief") assert.equal(page.data.viewMode, "idle");
      if (name === "butler") {
        const draft = page.data.memoryDraft as ButlerMemoryDraft;
        assert.equal(draft.open, true);
        assert.equal(draft.title, "标题");
        assert.equal(draft.content, "未保存");
      }
      if (name === "conversations") {
        assert.equal((page.data.createForm as ConversationsPageData["createForm"])?.title, "未保存");
      }
    }

    page.onHide();
    keys.length = 0;
    getThemeStore().setPreference("dark");
    h.connection.setHostId(PAGE_HOST_2);
    assert.deepEqual(keys, []);
    page.onShow();
    assert.equal(page.data.theme, "dark");
    if (name === "butler") {
      const draft = page.data.memoryDraft as ButlerMemoryDraft;
      assert.equal(draft.open, false);
      assert.equal(draft.content, "");
    }
    if (name === "conversations") assert.equal(page.data.createForm, null);
    if (name === "home") assert.deepEqual(page.data.recentConversations, []);
  });
}
