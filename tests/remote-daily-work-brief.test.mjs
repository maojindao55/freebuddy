import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";
import { installHostIdempotencySchema } from "@freebuddy/storage-sqlite";
import { MAX_FRAME_BYTES } from "@freebuddy/protocol/remote";

const {
  projectRemoteDailyBriefDetail,
  projectRemoteDailyBriefListItem,
  triggerRemoteDailyBriefGenerate
} = await import("../dist-electron/remote/dailyWorkBrief.js");
const { AdminDispatcher } = await import("../dist-electron/remote/adminDispatcher.js");
const { SnapshotService } = await import("../dist-electron/remote/snapshotService.js");
const { createTurnWriteDispatcher } = await import("../dist-electron/remote/turnWriteDispatcher.js");
const { RemoteTurnCoordinator } = await import("../dist-electron/remote/turnCoordinator.js");
const users = await import("../dist-electron/cli/users.js");
const callerContext = await import("../dist-electron/cli/callerContext.js");

const v1 = (rel) =>
  JSON.parse(readFileSync(path.join(process.cwd(), "protocol/remote/v1", rel), "utf8"));
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(v1("common.schema.json"));
const briefSchema = v1("methods/brief.schema.json");
ajv.addSchema(briefSchema);

const validateListResult = ajv.compile({
  $ref: `${briefSchema.$id}#/$defs/brief.list.result`
});
const validateGetResult = ajv.compile({
  $ref: `${briefSchema.$id}#/$defs/brief.get.result`
});
const validateGenerateResult = ajv.compile({
  $ref: `${briefSchema.$id}#/$defs/brief.generate.result`
});

const OWNER = {
  id: "owner-brief-1",
  username: "owner",
  password_hash: "x",
  is_owner: 1,
  created_at: 1,
  disabled: 0,
  strict_isolation: 0
};

function installMockOwnerDb(t, ownerRow = OWNER) {
  users.setDbForTest({
    prepare: () => ({
      get: () => ownerRow ?? undefined,
      all: () => (ownerRow ? [ownerRow] : [])
    })
  });
  t.after(() => users.setDbForTest(null));
}

function makeBriefRecord(overrides = {}) {
  return {
    localDate: "2026-12-10",
    status: "ready",
    source: "llm",
    headline: "推进每日工作简报集成",
    summary: "完成了远端协议、中继和主机侧集成。",
    items: [
      {
        id: "item-blocked-1",
        kind: "blocked",
        title: "等待排查 CI 失败",
        detail: "检查日志",
        next: "查看构建输出",
        conversationId: "conv_alive",
        conversationTitle: "CI 排查",
        agentName: "CodeBuddy",
        topicId: "topic_alive",
        files: ["/Users/alice/repo/src/ci.ts"]
      },
      {
        id: "item-done-1",
        kind: "done",
        title: "修复样式问题",
        detail: "已更新 CSS",
        next: "should be stripped for done",
        conversationId: "conv_deleted",
        conversationTitle: "已删除会话",
        agentName: "Qoder",
        files: ["C:\\repo\\styles.css"]
      }
    ],
    metrics: {
      requestCount: 12,
      conversationCount: 3,
      fileCount: 2,
      inputTokens: 50_000,
      outputTokens: 12_000,
      agents: [{ name: "CodeBuddy", requestCount: 12 }]
    },
    conversationCount: 3,
    requestCount: 12,
    createdAt: "2026-12-10T09:00:00.000Z",
    updatedAt: "2026-12-10T18:00:00.000Z",
    ...overrides
  };
}

test("daily work brief projections validate against v1 schemas, redact secrets/paths, strip missing jumps, and cap bytes", () => {
  const brief = makeBriefRecord({
    headline: "查看 /Users/alice/private/secret.env 并检查 api_key=sk-secret-999\n\u0007",
    summary: "排查 C:\\Users\\alice\\cfg.json 与 token: tok-secret-value 和 https://example.com/ok",
    items: [
      {
        id: "item-1",
        kind: "done",
        title: "完成 /Users/alice/work/main.ts 重构",
        detail: "移除 token=tok-abc-123 并保留 basename",
        next: "done item next must be stripped",
        conversationId: "conv_deleted",
        conversationTitle: "已删除会话不应泄漏标题",
        agentName: "CodeBuddy",
        files: [
          "/Users/alice/repo/src/alpha.ts",
          "C:\\workspace\\repo\\src\\beta.ts",
          "/tmp/gamma.ts",
          "../delta.ts",
          "./epsilon.ts",
          "src/alpha.ts"
        ]
      },
      {
        id: "item-2",
        kind: "blocked",
        title: "核对协议验证",
        detail: "检查 schema",
        next: "重跑测试",
        conversationId: "conv_ok",
        conversationTitle: "协议核对",
        agentName: "Qoder",
        topicId: "topic_2",
        files: ["brief.schema.json"]
      }
    ]
  });

  const listItem = projectRemoteDailyBriefListItem(brief);
  assert.equal(validateListResult({ items: [listItem] }), true, JSON.stringify(validateListResult.errors));
  assert.equal(listItem.followUpCount, 1);
  assert.equal(listItem.blockedCount, 1);

  const detail = projectRemoteDailyBriefDetail(brief, {
    resolveJump: ({ conversationId, topicId }) =>
      conversationId === "conv_ok"
        ? { conversationId: "conv_ok", messageId: topicId === "topic_2" ? "msg_anchor_2" : undefined }
        : undefined
  });
  assert.equal(validateGetResult({ brief: detail }), true, JSON.stringify(validateGetResult.errors));

  const serialized = JSON.stringify(detail);
  assert.equal(serialized.includes("/Users/alice"), false);
  assert.equal(serialized.includes("C:\\Users\\alice"), false);
  assert.equal(serialized.includes("sk-secret-999"), false);
  assert.equal(serialized.includes("tok-secret-value"), false);
  assert.equal(serialized.includes("tok-abc-123"), false);
  assert.equal(serialized.includes("已删除会话不应泄漏标题"), false);

  const [doneItem, blockedItem] = detail.items;
  assert.equal("next" in doneItem, false);
  assert.equal("conversationId" in doneItem, false);
  assert.equal("conversationTitle" in doneItem, false);
  assert.deepEqual(doneItem.files, ["alpha.ts", "beta.ts", "gamma.ts", "delta.ts"]);

  assert.equal(blockedItem.conversationId, "conv_ok");
  assert.equal(blockedItem.startMessageId, "msg_anchor_2");
  assert.equal(blockedItem.topicId, "topic_2");

  const hugeItems = Array.from({ length: 12 }, (_, idx) => ({
    id: `huge-${idx}`,
    kind: "progress",
    title: `超长条目标题 ${idx} `.padEnd(115, "字"),
    detail: "超长详情内容 ".padEnd(310, "文"),
    next: "超长下一步 ".padEnd(170, "步"),
    files: ["very-long-file-name-for-budget-testing.ts"]
  }));
  const oversized = projectRemoteDailyBriefDetail(makeBriefRecord({ items: hugeItems }));
  assert.ok(Buffer.byteLength(JSON.stringify(oversized), "utf8") <= MAX_FRAME_BYTES);
  assert.equal(validateGetResult({ brief: oversized }), true);
});

test("triggerRemoteDailyBriefGenerate validates date, skips ready unless forced, and starts async generation", () => {
  const fixedNow = Date.parse("2026-12-10T12:00:00.000Z");

  const badDate = triggerRemoteDailyBriefGenerate({ localDate: "2026-13-40" }, { nowMs: () => fixedNow });
  assert.equal(badDate.ok, false);
  if (!badDate.ok) assert.equal(badDate.error.code, "invalid_request");

  const futureDate = triggerRemoteDailyBriefGenerate({ localDate: "2026-12-20" }, { nowMs: () => fixedNow });
  assert.equal(futureDate.ok, false);
  if (!futureDate.ok) assert.equal(futureDate.error.code, "invalid_request");

  let startCalls = [];
  const skipReady = triggerRemoteDailyBriefGenerate(
    { localDate: "2026-12-09", force: false },
    {
      nowMs: () => fixedNow,
      getBrief: () => makeBriefRecord({ localDate: "2026-12-09", status: "ready" }),
      startGenerate: async (opts) => {
        startCalls.push(opts);
        return null;
      }
    }
  );
  assert.deepEqual(skipReady, { ok: true, value: { localDate: "2026-12-09", status: "ready" } });
  assert.equal(startCalls.length, 0);

  const forced = triggerRemoteDailyBriefGenerate(
    { localDate: "2026-12-09", force: true },
    {
      nowMs: () => fixedNow,
      getBrief: () => makeBriefRecord({ localDate: "2026-12-09", status: "ready" }),
      startGenerate: async (opts) => {
        startCalls.push(opts);
        return null;
      }
    }
  );
  assert.deepEqual(forced, { ok: true, value: { localDate: "2026-12-09", status: "running" } });
  assert.equal(validateGenerateResult(forced.value), true);
  assert.deepEqual(startCalls, [{ localDate: "2026-12-09", force: true, trigger: "manual" }]);
});

test("AdminDispatcher handles brief.list and brief.get reads and rejects malformed params", async (t) => {
  installMockOwnerDb(t, undefined);
  const hostId = "host_brief_read";
  const snapshots = new SnapshotService(
    () => ({
      hostId,
      online: true,
      appVersion: "0.11.9",
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: 0,
      pendingDecisionCount: 0,
      activeTerminalCount: 0
    }),
    () => 1
  );

  const sample = makeBriefRecord({ localDate: "2026-12-10" });
  const projectedList = projectRemoteDailyBriefListItem(sample);
  const projectedDetail = projectRemoteDailyBriefDetail(sample, {
    resolveJump: () => ({ conversationId: "conv_alive", messageId: "msg_1" })
  });

  const dispatcher = new AdminDispatcher(hostId, snapshots, Date.now, {
    allowEmptyDatabaseReadOnly: true,
    readDailyBriefList: (limit) => ({ items: limit ? [projectedList].slice(0, limit) : [projectedList] }),
    readDailyBrief: (localDate) => ({
      brief: !localDate || localDate === "2026-12-10" ? projectedDetail : null
    })
  });

  const listRes = await dispatcher.dispatch({
    v: 1,
    type: "rpc.request",
    id: "req_brief_list",
    hostId,
    sentAt: "2026-12-10T18:00:00.000Z",
    payload: { method: "brief.list", params: { limit: 7 } }
  });
  assert.equal(listRes?.payload.ok, true);
  if (listRes?.payload.ok) {
    assert.equal(validateListResult(listRes.payload.result), true);
    assert.equal(listRes.payload.result.items.length, 1);
  }

  const getRes = await dispatcher.dispatch({
    v: 1,
    type: "rpc.request",
    id: "req_brief_get",
    hostId,
    sentAt: "2026-12-10T18:00:00.000Z",
    payload: { method: "brief.get", params: { localDate: "2026-12-10" } }
  });
  assert.equal(getRes?.payload.ok, true);
  if (getRes?.payload.ok) {
    assert.equal(validateGetResult(getRes.payload.result), true);
    assert.equal(getRes.payload.result.brief.localDate, "2026-12-10");
  }

  const missRes = await dispatcher.dispatch({
    v: 1,
    type: "rpc.request",
    id: "req_brief_miss",
    hostId,
    sentAt: "2026-12-10T18:00:00.000Z",
    payload: { method: "brief.get", params: { localDate: "2026-12-01" } }
  });
  assert.equal(missRes?.payload.ok, true);
  if (missRes?.payload.ok) {
    assert.equal(validateGetResult(missRes.payload.result), true);
    assert.equal(missRes.payload.result.brief, null);
  }

  const badDateRes = await dispatcher.dispatch({
    v: 1,
    type: "rpc.request",
    id: "req_brief_bad_date",
    hostId,
    sentAt: "2026-12-10T18:00:00.000Z",
    payload: { method: "brief.get", params: { localDate: "bad-date" } }
  });
  assert.equal(badDateRes?.payload.ok, false);
  if (badDateRes && !badDateRes.payload.ok) {
    assert.equal(badDateRes.payload.error.code, "invalid_request");
  }

  const badLimitRes = await dispatcher.dispatch({
    v: 1,
    type: "rpc.request",
    id: "req_brief_bad_limit",
    hostId,
    sentAt: "2026-12-10T18:00:00.000Z",
    payload: { method: "brief.list", params: { limit: 99 } }
  });
  assert.equal(badLimitRes?.payload.ok, false);
  if (badLimitRes && !badLimitRes.payload.ok) {
    assert.equal(badLimitRes.payload.error.code, "invalid_request");
  }
});

test("TurnWriteDispatcher executes brief.generate under local owner caller context and enforces idempotency", async (t) => {
  let database;
  try {
    database = new Database(":memory:");
  } catch (error) {
    if (process.versions.electron) throw error;
    t.skip("better-sqlite3 native binding unavailable; run with the Electron test runner");
    return;
  }
  installHostIdempotencySchema(database);
  t.after(() => database.close());

  const hostId = "host_brief_write";
  const adminId = "admin_brief_write";
  const coordinator = new RemoteTurnCoordinator({
    getOwner: () => ({ id: OWNER.id, username: OWNER.username, isOwner: true, disabled: false }),
    runAsOwner: (_id, fn) => fn(),
    requireOwnedConversation: () => undefined,
    getProject: () => undefined,
    getMembers: () => [],
    listMessages: () => [],
    appendTurnMessages: () => [],
    updateMessage: () => {},
    claimConversationSend: () => true,
    acceptConversationSend: () => {},
    releaseConversationSend: () => {},
    conversationSendEvent: () => {},
    acknowledgeConversationSend: () => {},
    getToolSession: () => undefined,
    getActiveAccountId: () => undefined,
    getMemberDefaultModel: () => undefined,
    run: async () => {},
    loadStop: () => () => false,
    resolvePermission: () => false,
    resolveAuthentication: () => false,
    resolveWorkspaceRoots: () => [],
    getContextReferences: () => [],
    getContextPrompt: () => "",
    getAdapterDefinition: () => ({ streamMode: "codex-json", protocol: "acp", capabilities: {} })
  });

  const observedCallers = [];
  const dispatch = createTurnWriteDispatcher({
    database,
    hostId,
    authenticatedAdminId: adminId,
    coordinator,
    notifyMessagesChanged: () => {},
    notifyConversationsChanged: () => {},
    triggerDailyBriefGenerate: (params) => {
      observedCallers.push({ caller: callerContext.getCallerUserId(), params });
      return { ok: true, value: { localDate: params.localDate, status: "running" } };
    }
  });

  const makeReq = (params, key) => ({
    v: 1,
    type: "rpc.request",
    id: `req_${Math.random().toString(36).slice(2, 8)}`,
    hostId,
    sentAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    idempotencyKey: key,
    payload: { method: "brief.generate", params }
  });

  // Without an enabled owner user, write fails closed with forbidden.
  installMockOwnerDb(t, null);
  const noOwnerRes = await dispatch(makeReq({ localDate: "2026-12-10" }, "idem_brief_no_owner_001"), () => {});
  assert.equal(noOwnerRes.ok, false);
  if (!noOwnerRes.ok) assert.equal(noOwnerRes.error.code, "forbidden");
  assert.equal(observedCallers.length, 0);

  // With owner active, runs under callerContext and returns schema-valid running ack.
  installMockOwnerDb(t, OWNER);
  const okRes = await dispatch(
    makeReq({ localDate: "2026-12-10", force: true }, "idem_brief_ok_00000001"),
    () => {}
  );
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(validateGenerateResult(okRes.value), true);
    assert.deepEqual(okRes.value, { localDate: "2026-12-10", status: "running" });
  }
  assert.deepEqual(observedCallers, [
    { caller: OWNER.id, params: { localDate: "2026-12-10", force: true } }
  ]);

  // Duplicate idempotency key is rejected before re-invoking trigger.
  const dupRes = await dispatch(
    makeReq({ localDate: "2026-12-10", force: true }, "idem_brief_ok_00000001"),
    () => {}
  );
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.equal(dupRes.error.code, "duplicate_request");
  assert.equal(observedCallers.length, 1);

  // Schema-invalid params rejected without invoking trigger.
  const badRes = await dispatch(makeReq({ localDate: "invalid", extra: 1 }, "idem_brief_bad_0000001"), () => {});
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.equal(badRes.error.code, "invalid_request");
  assert.equal(observedCallers.length, 1);
});
