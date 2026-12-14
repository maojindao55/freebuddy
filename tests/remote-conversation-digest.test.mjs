import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";

const { projectRemoteConversationDigest } = await import(
  "../dist-electron/remote/conversationDigest.js"
);
const { AdminDispatcher } = await import(
  "../dist-electron/remote/adminDispatcher.js"
);
const { SnapshotService } = await import(
  "../dist-electron/remote/snapshotService.js"
);
const users = await import("../dist-electron/cli/users.js");

const v1 = (rel) =>
  JSON.parse(readFileSync(path.join(process.cwd(), "protocol/remote/v1", rel), "utf8"));
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(v1("common.schema.json"));
const convSchema = v1("methods/conversation.schema.json");
ajv.addSchema(convSchema);
const validateResult = ajv.compile({
  $ref: `${convSchema.$id}#/$defs/conversation.digest.result`
});

const NOW_ISO = "2026-12-08T08:30:00.000Z";

function makeTopic(index, overrides = {}) {
  return {
    id: `topic-00${index}`,
    conversationId: "conv_digest_1",
    sortOrder: index,
    title: `需求标题 ${index}`,
    summary: `需求摘要 ${index}`,
    status: "done",
    source: "llm",
    startMessageId: `msg_u_${index}`,
    endMessageId: `msg_a_${index}`,
    turnCount: 2,
    keywords: ["alpha", "beta"],
    files: ["src/index.ts"],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides
  };
}

test("conversation.digest projects schema-valid topics and redacts local paths & secrets", () => {
  const projected = projectRemoteConversationDigest({
    conversationId: "conv_digest_1",
    overallSummary: "查看 /Users/alice/secret-repo/config.json 并排查 api_key=sk-secret-123",
    source: "llm",
    status: "ready",
    lastMessageId: "msg_a_1",
    lastMessageSeq: 4,
    topicCount: 2,
    topics: [
      makeTopic(1, {
        title: "修复 /Users/alice/private/app.ts 问题\n\u0007",
        summary: "检查 C:\\Users\\alice\\secret\\env.txt 与 token: super-secret-value 和 https://example.com/docs",
        files: [
          "/Users/alice/private/src/chat.ts",
          "C:\\workspace\\repo\\src\\chat.ts",
          "apps/wechat-miniprogram/miniprogram/pages/chat/chat.wxml",
          "...",
          ".",
          "..",
          "a.ts",
          "b.ts",
          "c.ts",
          "d.ts",
          "e.ts",
          "f.ts",
          "g.ts"
        ]
      }),
      makeTopic(2, {
        id: "-bad-id",
        title: "should be skipped because topic id is invalid remote id"
      })
    ],
    error: "HTTP 500 upstream secret-url https://internal.example/key=xyz",
    updatedAt: "2026-12-08 08:30:00Z"
  });

  assert.equal(validateResult(projected), true, JSON.stringify(validateResult.errors));
  assert.equal(projected.topicCount, 1);
  assert.equal(projected.topics.length, 1);
  assert.equal(projected.error, "digest_failed");

  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes("/Users/alice"), false);
  assert.equal(serialized.includes("C:\\Users\\alice"), false);
  assert.equal(serialized.includes("sk-secret-123"), false);
  assert.equal(serialized.includes("super-secret-value"), false);
  assert.equal(serialized.includes("internal.example"), false);

  const [topic] = projected.topics;
  assert.ok(topic.title.includes("[local-path]"));
  assert.ok(topic.summary.includes("https://example.com/docs"));
  assert.ok(topic.summary.includes("token=[redacted]"));
  assert.deepEqual(topic.files, [
    "chat.ts",
    "chat.wxml",
    "...",
    "a.ts",
    "b.ts",
    "c.ts",
    "d.ts",
    "e.ts"
  ]);
});

test("conversation.digest preserves no_provider code and caps topics at 50", () => {
  const topics = Array.from({ length: 65 }, (_, i) =>
    makeTopic(i + 1, {
      id: `rule-msg_${i + 1}`,
      source: "rule",
      status: i === 64 ? "open" : "done"
    })
  );

  const projected = projectRemoteConversationDigest({
    conversationId: "conv_digest_many",
    source: "rule",
    status: "error",
    lastMessageSeq: 0,
    topicCount: 65,
    topics,
    error: "no_provider",
    updatedAt: NOW_ISO
  });

  assert.equal(validateResult(projected), true, JSON.stringify(validateResult.errors));
  assert.equal(projected.error, "no_provider");
  assert.equal(projected.topicCount, 65);
  assert.equal(projected.topics.length, 50);
  assert.equal(projected.topics[0].topicId, "rule-msg_16");
  assert.equal(projected.topics[49].topicId, "rule-msg_65");
});

test("AdminDispatcher dispatches conversation.digest read and maps missing conversation to not_found", async (t) => {
  users.setDbForTest({
    prepare: () => ({
      get: () => undefined,
      all: () => []
    })
  });
  t.after(() => users.setDbForTest(null));

  const hostId = "host_digest_test";
  const snapshots = new SnapshotService(
    () => ({
      hostId,
      online: true,
      appVersion: "0.11.8",
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: 0,
      pendingDecisionCount: 0,
      activeTerminalCount: 0
    }),
    () => 1
  );

  const sampleDigest = projectRemoteConversationDigest({
    conversationId: "conv_ok",
    source: "llm",
    status: "ready",
    lastMessageSeq: 2,
    topicCount: 1,
    topics: [makeTopic(1, { conversationId: "conv_ok" })],
    updatedAt: NOW_ISO
  });

  const dispatcher = new AdminDispatcher(hostId, snapshots, Date.now, {
    allowEmptyDatabaseReadOnly: true,
    readConversationDigest: (conversationId) =>
      conversationId === "conv_ok" ? sampleDigest : undefined
  });

  const okRes = await dispatcher.dispatch({
    v: 1,
    type: "rpc.request",
    id: "req_digest_ok",
    hostId,
    sentAt: NOW_ISO,
    payload: { method: "conversation.digest", params: { conversationId: "conv_ok" } }
  });
  assert.equal(okRes?.payload.ok, true);
  if (okRes?.payload.ok) {
    assert.equal(validateResult(okRes.payload.result), true);
    assert.equal(okRes.payload.result.topics[0].topicId, "topic-001");
  }

  const missingRes = await dispatcher.dispatch({
    v: 1,
    type: "rpc.request",
    id: "req_digest_missing",
    hostId,
    sentAt: NOW_ISO,
    payload: { method: "conversation.digest", params: { conversationId: "conv_missing" } }
  });
  assert.equal(missingRes?.payload.ok, false);
  if (missingRes && !missingRes.payload.ok) {
    assert.equal(missingRes.payload.error.code, "not_found");
  }

  const invalidRes = await dispatcher.dispatch({
    v: 1,
    type: "rpc.request",
    id: "req_digest_bad",
    hostId,
    sentAt: NOW_ISO,
    payload: { method: "conversation.digest", params: { conversationId: "conv_ok", extra: true } }
  });
  assert.equal(invalidRes?.payload.ok, false);
  if (invalidRes && !invalidRes.payload.ok) {
    assert.equal(invalidRes.payload.error.code, "invalid_request");
  }
});
