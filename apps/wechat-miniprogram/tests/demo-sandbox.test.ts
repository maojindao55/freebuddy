import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  activateDemoSession,
  deactivateDemoSession,
  getAppSession,
  isDemoSessionActive,
  resetAppSession
} from "../miniprogram/services/appSession";
import { DEMO_HOST_ID, DEMO_HOST_DISPLAY_NAME, DEMO_LOGIN_REFUSED } from "../miniprogram/services/demoSandbox";
import { createHomeController, type HomePageData } from "../miniprogram/pages/home/controller";
import { createSettingsController, type SettingsPageData } from "../miniprogram/pages/settings/controller";
import { createChatController, type ChatPageData } from "../miniprogram/pages/chat/controller";
import { createBriefController, type BriefPageData } from "../miniprogram/pages/brief/controller";
import { createButlerController, type ButlerPageData } from "../miniprogram/pages/butler/controller";
import { localDateKeyFromMs, shiftBriefDate } from "../miniprogram/services/briefView";
import { ROUTES } from "../miniprogram/services/pageViews";
import { resetWechatApi, setWechatApi } from "../miniprogram/platform/wechatApiProvider";
import type { WechatApi } from "../miniprogram/platform/wechatApi";
import type { PageRuntime } from "../miniprogram/platform/pageRuntime";

interface SpyCounters {
  connectSocket: number;
  request: number;
  login: number;
  setStorage: number;
  removeStorage: number;
}

function createZeroIoApi(): { api: WechatApi; calls: SpyCounters } {
  const calls: SpyCounters = {
    connectSocket: 0,
    request: 0,
    login: 0,
    setStorage: 0,
    removeStorage: 0
  };
  const api: WechatApi = {
    kind: "test",
    getEnvVersion: () => "release",
    getClientInfo: () => ({ version: "1.0.0", platform: "ios", SDKVersion: "3.0.0" }),
    getStorageSync: () => undefined,
    setStorageSync: () => {
      calls.setStorage += 1;
    },
    removeStorageSync: () => {
      calls.removeStorage += 1;
    },
    login: async () => {
      calls.login += 1;
      throw new Error("must not call wx.login in demo sandbox");
    },
    scanCode: async () => {
      throw new Error("must not call wx.scanCode in demo sandbox");
    },
    request: async () => {
      calls.request += 1;
      throw new Error("must not call wx.request in demo sandbox");
    },
    connectSocket: () => {
      calls.connectSocket += 1;
      throw new Error("must not call wx.connectSocket in demo sandbox");
    },
    onNetworkStatusChange: () => () => {}
  };
  return { api, calls };
}

function createMockRuntime(confirmResult = true): {
  runtime: PageRuntime;
  reLaunches: string[];
  navigations: string[];
  toasts: string[];
} {
  const reLaunches: string[] = [];
  const navigations: string[] = [];
  const toasts: string[] = [];
  const runtime: PageRuntime = {
    navigateTo: (url) => {
      navigations.push(url);
    },
    reLaunch: (url) => {
      reLaunches.push(url);
    },
    switchTab: () => {},
    navigateBack: () => {},
    showToast: ({ title }) => {
      toasts.push(title);
    },
    showConfirm: async () => confirmResult,
    stopPullDownRefresh: () => {}
  };
  return { runtime, reLaunches, navigations, toasts };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for demo sandbox condition`);
}

afterEach(() => {
  resetAppSession();
  resetWechatApi();
});

describe("public interactive Demo Sandbox", () => {
  test("runs full protocol-v1 flow in memory with zero network or storage writes even in release builds", async () => {
    const { api, calls } = createZeroIoApi();
    setWechatApi(api);

    // Prime the normal session first so we can prove reversible suspension/restoration.
    const normal = getAppSession();
    assert.equal(isDemoSessionActive(), false);

    const demo = activateDemoSession();
    assert.equal(isDemoSessionActive(), true);
    assert.equal(getAppSession(), demo);
    assert.equal(demo.auth.getState().mode, "demo");
    assert.equal(demo.connection.getHostId(), DEMO_HOST_ID);

    // WeChat login is refused inside demo auth stub without touching wx.login.
    const loginAttempt = await demo.auth.loginWithWeChat();
    assert.equal(loginAttempt.ok, false);
    assert.equal(loginAttempt.message, DEMO_LOGIN_REFUSED);

    // Wait for in-memory auth.ok + sync.snapshot materialization.
    await waitUntil(() => demo.connection.stores.host.getState().host !== null);

    const hostState = demo.connection.stores.host.getState();
    assert.equal(hostState.host?.displayName, DEMO_HOST_DISPLAY_NAME);
    assert.equal(hostState.projects.length, 2);
    assert.equal(hostState.agents.length, 2);
    const initialDecisions = demo.connection.stores.runs.decisionsForConversation("conv-build");
    assert.equal(initialDecisions.length, 1);

    // Hydrate conversations list (agent icons & unread badges).
    const convList = await demo.connection.state.loadConversations(true);
    assert.equal(convList.ok, true);
    const convState = demo.connection.stores.conversations.getState();
    assert.ok(convState.items.length >= 4);
    assert.equal(convState.conversationAgents?.["conv-build"]?.iconKey, "codebuddy");
    assert.equal(convState.conversationAgents?.["conv-css"]?.iconKey, "qoder");
    assert.ok(convState.unreadConversations?.["conv-css"] !== undefined);

    // Approve the seeded permission decision and verify the run completes cleanly.
    const decisionId = initialDecisions[0]!.decisionId;
    const approveOutcome = await demo.connection.actions.respondDecision(decisionId, "permission", true);
    assert.equal(approveOutcome.started, true);
    await waitUntil(
      () =>
        demo.connection.stores.runs
          .decisionsForConversation("conv-build")
          .every((d) => d.status === "resolved") &&
        demo.connection.stores.runs.latestRunForConversation("conv-build")?.status === "finished"
    );

    // Create a new demo conversation under proj-web.
    demo.connection.creations.create({
      projectId: "proj-web",
      agentId: "codebuddy-acp",
      title: "审核体验新建会话"
    });
    await waitUntil(() => demo.connection.creations.getState().phase === "created");
    const createdState = demo.connection.creations.getState();
    assert.equal(createdState.phase, "created");
    const createdId = createdState.ack.conversationId;

    // List and switch models on the newly created conversation.
    const modelsBefore = await demo.connection.reads.listConversationModels(createdId);
    assert.equal(modelsBefore.ok, true);
    assert.ok(modelsBefore.value.models.length >= 2);
    const nextModel = modelsBefore.value.models[1]!;
    const setModel = await demo.connection.writes.setConversationModel({
      conversationId: createdId,
      modelId: nextModel.modelId
    });
    assert.equal(setModel.ok, true);
    assert.equal(setModel.ack.current.modelId, nextModel.modelId);

    // Send a message and verify streamed + persisted assistant reply.
    demo.connection.sends.setDraft(createdId, "检查当前构建结果");
    const sendOutcome = await demo.connection.sends.send(createdId);
    assert.equal(sendOutcome.started, true);
    await waitUntil(() => {
      const msgs = demo.connection.stores.messages.thread(createdId).items;
      return (
        msgs.some((m) => m.role === "user" && m.content.includes("检查当前构建结果")) &&
        msgs.some((m) => m.role === "assistant" && m.content.includes("演示沙箱"))
      );
    });

    // Send another message and stop it mid-stream via run.stop.
    demo.connection.sends.setDraft(createdId, "触发一次可中断的运行");
    const stopSend = await demo.connection.sends.send(createdId);
    assert.equal(stopSend.started, true);
    await waitUntil(() => demo.connection.stores.runs.latestRunForConversation(createdId)?.status === "running");
    const liveRunId = demo.connection.stores.runs.latestRunForConversation(createdId)!.runId;
    const stopOutcome = await demo.connection.actions.stopRun(liveRunId);
    assert.equal(stopOutcome.started, true);
    await waitUntil(() => demo.connection.stores.runs.latestRunForConversation(createdId)?.status === "stopped");

    // Deactivate demo and verify normal session is restored cleanly.
    deactivateDemoSession();
    assert.equal(isDemoSessionActive(), false);
    assert.equal(getAppSession(), normal);

    // Zero network I/O and zero wx.storage persistence throughout the entire demo lifecycle.
    assert.deepEqual(calls, {
      connectSocket: 0,
      request: 0,
      login: 0,
      setStorage: 0,
      removeStorage: 0
    });
  });

  test("home, settings and chat controllers surface demo labels and exit cleanly", async () => {
    const { api, calls } = createZeroIoApi();
    setWechatApi(api);
    const demo = activateDemoSession();
    await waitUntil(() => demo.connection.stores.host.getState().host !== null);

    const homeBox: { data: HomePageData | null } = { data: null };
    const homeRt = createMockRuntime();
    const home = createHomeController({
      connection: demo.connection,
      dev: demo.dev,
      auth: demo.auth,
      runtime: homeRt.runtime,
      environmentName: demo.environment.name,
      api: demo.api,
      environment: demo.environment,
      preloadConversations: true,
      loadUsage: true,
      loadBrief: true,
      loadButler: true,
      setData: (data) => {
        homeBox.data = data;
      }
    });
    home.start();
    assert.ok(homeBox.data);
    assert.equal(homeBox.data.isDemoConnection, true);
    assert.equal(homeBox.data.isDevConnection, false);
    assert.equal(homeBox.data.canOpenPairing, false);
    assert.equal(homeBox.data.canRevokeHost, false);
    assert.equal(homeBox.data.canWrite, true);

    const settingsBox: { data: SettingsPageData | null } = { data: null };
    const settingsRt = createMockRuntime();
    const settings = createSettingsController({
      connection: demo.connection,
      dev: demo.dev,
      auth: demo.auth,
      runtime: settingsRt.runtime,
      environmentName: demo.environment.name,
      api: demo.api,
      environment: demo.environment,
      setData: (data) => {
        settingsBox.data = data;
      }
    });
    settings.start();
    assert.ok(settingsBox.data);
    assert.equal(settingsBox.data.isDemoConnection, true);
    assert.equal(settingsBox.data.identityLabel, "体验演示模式");
    assert.equal(settingsBox.data.environmentLabel, "演示沙箱");
    assert.equal(settingsBox.data.needsRelogin, false);

    const chatBox: { data: ChatPageData | null } = { data: null };
    const chatRt = createMockRuntime();
    const chat = createChatController({
      connection: demo.connection,
      runtime: chatRt.runtime,
      conversationId: "conv-build",
      isWechatAdmin: () => demo.auth.getState().mode === "wechat",
      isDemo: () => demo.auth.getState().mode === "demo",
      setData: (data) => {
        chatBox.data = data;
      }
    });
    chat.start();
    await waitUntil(() => chatBox.data?.usagePill !== null && chatBox.data?.usagePill !== undefined);
    assert.ok(chatBox.data);
    assert.equal(chatBox.data.modeLabel, "演示模式");
    assert.equal(chatBox.data.canSend, true);
    assert.equal(chatBox.data.usagePill?.text, "5h 剩 64%");
    assert.equal(chatBox.data.usagePill?.tone, "ok");
    assert.equal(chatBox.data.usagePill?.detail.name, "Codex");

    const cssDigest = await demo.connection.reads.getConversationDigest("conv-css");
    assert.equal(cssDigest.ok, true);
    assert.ok(cssDigest.value.topics.length >= 2);
    const cssMessages = await demo.connection.reads.listMessages("conv-css");
    assert.equal(cssMessages.ok, true);
    const cssMsgIds = new Set(cssMessages.value.items.map((item) => item.messageId));
    for (const topic of cssDigest.value.topics) {
      assert.equal(cssMsgIds.has(topic.startMessageId), true);
    }

    const cssBox: { data: ChatPageData | null } = { data: null };
    const cssChat = createChatController({
      connection: demo.connection,
      runtime: createMockRuntime().runtime,
      conversationId: "conv-css",
      isWechatAdmin: () => demo.auth.getState().mode === "wechat",
      isDemo: () => demo.auth.getState().mode === "demo",
      setData: (data) => {
        cssBox.data = data;
      }
    });
    cssChat.start();
    await waitUntil(() => cssBox.data?.digestRail.visible === true);
    assert.ok(cssBox.data?.digestRail.ticks.length === 4);
    assert.equal(cssBox.data?.digestSheet.sourceLabel, "Butler 整理");
    cssChat.stop();

    const todayDate = localDateKeyFromMs();
    const yesterdayDate = shiftBriefDate(todayDate, -1);
    await waitUntil(() => homeBox.data?.brief.localDate === yesterdayDate);
    assert.equal(homeBox.data?.brief.title, "昨日简报");
    assert.equal(homeBox.data?.brief.cachedHint, "");
    assert.equal(homeBox.data?.brief.summaryStats, "2 项待跟进");
    assert.equal(homeBox.data?.brief.blockedCount, 1);

    const briefBox: { data: BriefPageData | null } = { data: null };
    const briefRt = createMockRuntime();
    const brief = createBriefController({
      connection: demo.connection,
      runtime: briefRt.runtime,
      initialDate: yesterdayDate,
      setData: (data) => {
        briefBox.data = data;
      }
    });
    brief.start();
    await waitUntil(() => briefBox.data?.viewMode === "ready" && briefBox.data?.activeDate === yesterdayDate);
    assert.ok((briefBox.data?.followUpItems.length ?? 0) >= 2);
    assert.equal(briefBox.data?.followUpItems[0]?.kind, "blocked");

    brief.selectDate(todayDate);
    await waitUntil(() => briefBox.data?.activeDate === todayDate && briefBox.data?.viewMode === "idle");
    assert.equal(briefBox.data?.canGenerate, true);
    await brief.generate();
    await waitUntil(() => briefBox.data?.activeDate === todayDate && briefBox.data?.viewMode === "ready");
    assert.ok((briefBox.data?.followUpItems.length ?? 0) >= 1);
    brief.stop();

    // ButlerBuddy home card, workbench, worktree apply, memory CRUD, settings, and inline chat footer.
    await waitUntil(() => homeBox.data?.butler.visible === true && homeBox.data?.butler.pendingCount === 2);
    assert.equal(homeBox.data?.butler.agentName, "ButlerBuddy");
    assert.equal(homeBox.data?.butler.canNewChat, true);
    home.openButler("dispatches");
    assert.ok(homeRt.navigations.includes(`${ROUTES.butler}?tab=dispatches`));
    home.openButlerChat();
    await waitUntil(() => homeRt.navigations.some((nav) => nav.includes("/pages/chat/chat?conversationId=conv-butler-")));
    assert.equal(
      homeRt.navigations.some((nav) => nav === "/pages/chat/chat?conversationId=conv-butler"),
      false,
      "Home Butler CTA creates a fresh Butler conversation rather than jumping to legacy conv-butler"
    );

    const butlerBox: { data: ButlerPageData | null } = { data: null };
    const butlerRt = createMockRuntime();
    const butler = createButlerController({
      connection: demo.connection,
      runtime: butlerRt.runtime,
      setData: (data) => {
        butlerBox.data = data;
      }
    });
    butler.start();
    await waitUntil(() => (butlerBox.data?.inboxItems.length ?? 0) >= 3);
    assert.equal(butlerBox.data?.pendingCount, 2);
    assert.deepEqual(butlerBox.data?.runtimePicker.labels, ["CodeBuddy", "Qoder"]);
    await waitUntil(() => butlerBox.data?.runtimePicker.canEdit === true);
    await butler.selectRuntime("1");
    await butler.refresh();
    assert.equal(butlerBox.data?.runtimePicker.index, 1);
    assert.equal(butlerBox.data?.agentName, "ButlerBuddy");
    butler.selectTab("chats");
    await waitUntil(() => (butlerBox.data?.chatItems.length ?? 0) >= 2);
    assert.ok(butlerBox.data?.chatItems.some((c) => c.title.includes("ButlerBuddy")));
    butler.selectTab("inbox");

    await butler.openWorktreeInspector("disp-demo-wt");
    await waitUntil(() => butlerBox.data?.worktreeInspector.open === true && !butlerBox.data.worktreeInspector.loading);
    assert.equal(butlerBox.data?.worktreeInspector.changedFiles.length, 2);
    assert.equal(butlerBox.data?.worktreeInspector.canApply, true);
    await butler.applyWorktree("disp-demo-wt");
    await waitUntil(() => demo.connection.butler.getState().dispatches.find((d) => d.dispatchId === "disp-demo-wt")?.worktreeStatus === "cleaned");

    butler.selectTab("memory");
    await butler.setProactiveReplyMode("attention_only");
    assert.equal(butlerBox.data?.settings.replyMode, "attention_only");
    butler.openNewMemory();
    butler.setMemoryDraftTitle("演示规范");
    butler.setMemoryDraftContent("发布前务必核对远程协议测试。");
    await butler.saveMemory();
    await waitUntil(() => (butlerBox.data?.memories.some((m) => m.title === "演示规范") ?? false));
    butler.stop();

    const butlerChatBox: { data: ChatPageData | null } = { data: null };
    const butlerChatRt = createMockRuntime();
    const butlerChat = createChatController({
      connection: demo.connection,
      runtime: butlerChatRt.runtime,
      conversationId: "conv-butler",
      isWechatAdmin: () => demo.auth.getState().mode === "wechat",
      isDemo: () => demo.auth.getState().mode === "demo",
      setData: (data) => {
        butlerChatBox.data = data;
      }
    });
    butlerChat.start();
    await waitUntil(() => butlerChatBox.data?.butlerCompanion.hasProactiveFooters === true);
    assert.equal(butlerChatBox.data?.butlerCompanion.isButlerConversation, true);
    assert.equal(butlerChatBox.data?.butlerCompanion.proactiveByMessageId["msg-demo-butler-2"]?.inboxId, "inbox-demo-approval");
    butlerChat.onApproveButlerInbox("inbox-demo-approval");
    await waitUntil(() => butlerChatBox.data?.butlerCompanion.proactiveByMessageId["msg-demo-butler-2"]?.status === "approved");
    butlerChat.stop();

    assert.equal(calls.setStorage, 0);
    assert.equal(calls.removeStorage, 0);

    chat.stop();
    settings.stop();
    home.exitDemo();
    home.stop();
    assert.equal(isDemoSessionActive(), false);
    assert.deepEqual(homeRt.reLaunches, [ROUTES.login]);
  });
});
