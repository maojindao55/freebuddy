import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createScheduledSendFlow } from "../miniprogram/services/scheduledSendFlow";
import {
  buildScheduledSendView,
  formatScheduledCountdown,
  pickQuotaResetTargetMs
} from "../miniprogram/services/scheduledSendView";
import { createDemoSandboxHost } from "../miniprogram/services/demoSandbox";
import { createHostStore } from "../miniprogram/stores/hostStore";
import { createChatController } from "../miniprogram/pages/chat/controller";
import { diffChatPageData, isPureStreamingUpdate } from "../miniprogram/pages/chat/chatPatch";
import { createAdminConnection } from "../miniprogram/services/adminConnection";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { createManualScheduler } from "./helpers/fakeTransport";
import type { RemoteId, RemoteScheduledSendItem } from "../miniprogram/protocol/remote.generated";
import type { UsageState } from "../miniprogram/services/usageFlow";
import type { ReadRpcApi } from "../miniprogram/services/readRpc";
import type { WriteRpcApi } from "../miniprogram/services/writeRpc";

const HOST_ID = "host_sched_1" as RemoteId;
const CONV_ID = "conv_sched_1" as RemoteId;
const BASE_MS = Date.parse("2026-12-21T07:00:00.000Z");

function makeItem(overrides: Partial<RemoteScheduledSendItem> = {}): RemoteScheduledSendItem {
  return {
    taskId: "task_1" as RemoteId,
    conversationId: CONV_ID,
    content: "跑完 remote 测试并总结",
    triggerKind: "delay",
    fireAt: new Date(BASE_MS + 15 * 60_000).toISOString(),
    status: "pending",
    createdAt: new Date(BASE_MS).toISOString(),
    updatedAt: new Date(BASE_MS).toISOString(),
    ...overrides
  };
}

function makeUsageState(overrides: Partial<UsageState> = {}): UsageState {
  return {
    hostId: HOST_ID,
    summary: {
      fetchedAt: new Date(BASE_MS).toISOString(),
      providers: [
        {
          provider: "codex",
          status: "ok",
          agentIds: ["cli-codex-acp" as RemoteId],
          windows: [
            {
              windowSeconds: 18_000,
              leftPercent: 0,
              resetAt: new Date(BASE_MS + 90 * 60_000).toISOString()
            },
            {
              windowSeconds: 604_800,
              leftPercent: 55,
              resetAt: new Date(BASE_MS + 48 * 3600_000).toISOString()
            }
          ]
        }
      ]
    },
    loading: false,
    unsupported: false,
    failed: false,
    ...overrides
  };
}

function createFakeConnection(options: { canWrite?: boolean } = {}) {
  const scheduler = createManualScheduler();
  const host = createDemoSandboxHost({
    scheduler,
    now: () => BASE_MS + scheduler.now(),
    streamIntervalMs: 10
  });
  const entropy = {
    seq: 1,
    async randomBytes(byteLength: number) {
      const bytes = new Uint8Array(byteLength);
      const n = this.seq++;
      for (let i = 0; i < byteLength; i += 1) {
        bytes[i] = (n * 31 + i * 17 + 0x33) & 0xff;
      }
      return bytes;
    }
  };
  const connection = createAdminConnection({
    adminSocketUrl: "wss://demo.freebuddy.local/v1/ws/admin",
    clientVersion: "0.11.19",
    createSocket: (url) => host.createSocket(url),
    scheduler,
    isoNow: () => new Date(BASE_MS + scheduler.now()).toISOString(),
    entropy,
    canWrite: () => options.canWrite !== false,
    credential: {
      getAccessToken: () => "demo-sandbox-local-session",
      handleAuthRejected: async () => false,
      clear: () => {}
    }
  });
  connection.setHostId(host.hostId);
  connection.connect("test");
  return { host, scheduler, connection };
}

async function pump(scheduler: ReturnType<typeof createManualScheduler>, turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    scheduler.advance(10);
    await Promise.resolve();
  }
}

describe("scheduledSendView", () => {
  test("formats countdown and picks earliest exhausted quota reset + 1m buffer", () => {
    assert.equal(formatScheduledCountdown(868_000), "14:28");
    assert.equal(formatScheduledCountdown(3_909_000), "1:05:09");

    const target = pickQuotaResetTargetMs(makeUsageState(), "cli-codex-acp" as RemoteId, "GPT-5.4", BASE_MS);
    assert.equal(target, BASE_MS + 91 * 60_000);
  });

  test("renders idle, armed, active status tones, picker and detail sheets", () => {
    const idle = buildScheduledSendView({
      canSend: true,
      unsupported: false,
      entry: null,
      busy: false,
      armed: null,
      pickerOpen: false,
      detailOpen: false,
      customDate: "2026-12-21",
      customTime: "16:00",
      customError: "",
      hasDraft: false,
      nowMs: BASE_MS,
      usageState: makeUsageState(),
      agentId: "cli-codex-acp" as RemoteId
    });
    assert.equal(idle.pill.visible, true);
    assert.equal(idle.pill.mode, "idle");
    assert.equal(idle.pill.text, "定时发送");

    const armed = buildScheduledSendView({
      canSend: true,
      unsupported: false,
      entry: null,
      busy: false,
      armed: { triggerKind: "delay", delayMs: 15 * 60_000, fireAtMs: BASE_MS + 15 * 60_000 },
      pickerOpen: false,
      detailOpen: false,
      customDate: "2026-12-21",
      customTime: "16:00",
      customError: "",
      hasDraft: false,
      nowMs: BASE_MS,
      usageState: makeUsageState()
    });
    assert.equal(armed.pill.mode, "armed");
    assert.equal(armed.pill.showClear, true);
    assert.equal(armed.pill.tone, "brand");
    assert.ok(armed.composerPlaceholder.includes("定时") || armed.composerPlaceholder.includes("发送"));

    const active = buildScheduledSendView({
      canSend: true,
      unsupported: false,
      entry: makeItem({ status: "failed", error: "Host offline" }),
      busy: false,
      armed: null,
      pickerOpen: false,
      detailOpen: true,
      customDate: "2026-12-21",
      customTime: "16:00",
      customError: "",
      hasDraft: false,
      nowMs: BASE_MS,
      usageState: makeUsageState()
    });
    assert.equal(active.pill.tone, "danger");
    assert.equal(active.detailSheet.open, true);
    assert.equal(active.detailSheet.primaryLabel, "重试发送");
    assert.equal(active.detailSheet.errorText, "Host offline");
  });
});

describe("scheduledSendFlow", () => {
  test("marks unsupported on method_not_allowed and resets when host appVersion updates", async () => {
    const hostStore = createHostStore();
    let readsCount = 0;
    let shouldFail = true;
    const reads = {
      async listScheduledSends() {
        readsCount += 1;
        if (shouldFail) {
          return { ok: false, error: { code: "method_not_allowed", message: "unsupported", retryable: false } };
        }
        return { ok: true, value: { items: [makeItem()], serverTime: new Date(BASE_MS).toISOString() } };
      }
    } as unknown as ReadRpcApi;
    const writes = {} as WriteRpcApi;

    hostStore.setHostStatus({
      hostId: HOST_ID,
      online: true,
      appVersion: "0.11.18",
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: 0,
      pendingDecisionCount: 0,
      activeTerminalCount: 0,
      serverTime: new Date(BASE_MS).toISOString()
    }, BASE_MS);

    const flow = createScheduledSendFlow({
      reads,
      writes,
      getHostId: () => HOST_ID,
      hostStore,
      isOnline: () => true,
      nowMs: () => BASE_MS
    });

    await flow.refresh(CONV_ID);
    assert.equal(flow.getState().unsupported, true);
    await flow.refresh(CONV_ID);
    assert.equal(readsCount, 1);

    shouldFail = false;
    hostStore.setHostStatus({
      hostId: HOST_ID,
      online: true,
      appVersion: "0.11.19",
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: 0,
      pendingDecisionCount: 0,
      activeTerminalCount: 0,
      serverTime: new Date(BASE_MS + 1000).toISOString()
    }, BASE_MS + 1000);
    assert.equal(flow.getState().unsupported, false);

    await flow.refresh(CONV_ID);
    assert.equal(flow.entry(CONV_ID)?.taskId, "task_1");
  });
});

describe("chat controller + demo sandbox scheduled send", () => {
  test("supports draft-first scheduling, detail edit/cancel, and armed-first send flow", async () => {
    const { host, scheduler, connection } = createFakeConnection();
    let controller: ReturnType<typeof createChatController> | null = null;
    try {
      await pump(scheduler);

      const conversationId = "conv-docs" as RemoteId;
      const runtime = createRecordingPageRuntime();
      let latest = null as any;
      controller = createChatController({
        connection,
        runtime,
        conversationId,
        scheduleTimer: (fn, ms) => scheduler.setTimeout(fn, ms) as unknown as ReturnType<typeof setTimeout>,
        clearTimer: (id) => scheduler.clearTimeout(id),
        setData: (data) => {
          if (latest !== null) {
            const patch = diffChatPageData(latest, data);
            if (patch && isPureStreamingUpdate(latest, data) && patch.scheduledSend) {
              assert.fail("scheduledSend change must never be treated as pure streaming");
            }
          }
          latest = data;
        }
      });

      controller.start();
      await pump(scheduler);

      // 1. Draft-first: type draft, open picker, pick 15m preset -> immediately schedules and clears draft.
      controller.onDraftInput({ detail: { value: "稍后执行测试" } });
      controller.onTapSchedulePill();
      assert.equal(latest.scheduledSend.pickerSheet.open, true);

      controller.onSelectSchedulePreset(15);
      await pump(scheduler);

      assert.equal(latest.draft, "");
      assert.equal(latest.scheduledSend.pill.mode, "active");
      assert.equal(latest.scheduledSend.pill.tone, "brand");

      // 2. Open detail sheet and re-edit -> cancels task and restores draft.
      controller.onTapSchedulePill();
      assert.equal(latest.scheduledSend.detailSheet.open, true);
      assert.equal(latest.scheduledSend.detailSheet.content, "稍后执行测试");

      controller.onEditScheduledSend();
      await pump(scheduler);

      assert.equal(latest.scheduledSend.pill.mode, "idle");
      assert.equal(latest.draft, "稍后执行测试");

      // 3. Armed-first: clear draft, select 30m preset -> pill enters armed mode, then onSend schedules.
      connection.sends.clearDraft(conversationId);
      controller.onTapSchedulePill();
      controller.onSelectSchedulePreset(30);
      assert.equal(latest.scheduledSend.pill.mode, "armed");
      assert.equal(latest.scheduledSend.pill.showClear, true);

      controller.onDraftInput({ detail: { value: "预定时发送内容" } });
      controller.onSend();
      await pump(scheduler);

      assert.equal(latest.draft, "");
      assert.equal(latest.scheduledSend.pill.mode, "active");
      assert.equal(connection.scheduledSend.entry(conversationId)?.content, "预定时发送内容");

      // 4. Send now triggers demo message creation and removes the scheduled pill.
      controller.onTapSchedulePill();
      controller.onSendScheduledNow();
      await pump(scheduler);

      assert.equal(latest.scheduledSend.pill.mode, "idle");
      assert.equal(connection.scheduledSend.entry(conversationId), null);
    } finally {
      controller?.stop();
      connection.dispose();
      host.dispose();
    }
  });
});
