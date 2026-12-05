import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";

const { createUsageSummaryReader } = await import("../dist-electron/remote/usageSummary.js");

const v1 = (rel) => JSON.parse(readFileSync(path.join(process.cwd(), "protocol/remote/v1", rel), "utf8"));
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(v1("common.schema.json"));
const usageSchema = v1("methods/usage.schema.json");
ajv.addSchema(usageSchema);
const validateResult = ajv.compile({ $ref: `${usageSchema.$id}#/$defs/usage.summary.result` });

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const members = [
  { id: "cli-codex-acp", adapter: "codex-acp" },
  { id: "custom-codex", adapter: "codex-acp" },
  { id: "cli-agy-acp", adapter: "agy-acp" },
  { id: "cli-claude", adapter: "claude-acp" }
];

const codexOk = {
  ok: true,
  allowed: true,
  limitReached: false,
  planType: "plus",
  windows: [
    { usedPercent: 58, leftPercent: 42, windowSeconds: 18_000, resetAfterSeconds: 600, resetAt: 1_796_400_000 },
    { usedPercent: 10, leftPercent: 90, windowSeconds: 604_800, resetAfterSeconds: 6000, resetAt: 1_796_900_000 }
  ],
  resetCredits: { availableCount: 2, totalCount: 3, nextExpiresAt: 1_797_000_000, credits: [] },
  fetchedAt: "2026-12-04T12:00:00.000Z"
};

const agyOk = {
  ok: true,
  email: "someone@example.com",
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        { bucketId: "g5h", displayName: "Gemini", window: "5h", windowSeconds: 18_000, remainingFraction: 0.9959, usedPercent: 0.41, leftPercent: 99.59, resetAt: 1_796_400_000 },
        { bucketId: "gw", displayName: "Gemini", window: "weekly", windowSeconds: 604_800, remainingFraction: 0, usedPercent: 100, leftPercent: 0 }
      ]
    }
  ],
  fetchedAt: "2026-12-04T12:00:00.000Z"
};

function reader(overrides = {}) {
  return createUsageSummaryReader({
    readCodex: async () => codexOk,
    readAntigravity: async () => agyOk,
    listMembers: () => members,
    now: () => NOW,
    ...overrides
  });
}

test("usage.summary projects Codex and Antigravity into the wire shape", async () => {
  const summary = await reader()();
  assert.equal(validateResult(summary), true, JSON.stringify(validateResult.errors));
  assert.equal(summary.fetchedAt, "2026-12-04T12:00:00.000Z");

  const [codex, agy] = summary.providers;
  assert.deepEqual(codex, {
    provider: "codex",
    status: "ok",
    planType: "plus",
    agentIds: ["cli-codex-acp", "custom-codex"],
    windows: [
      { windowSeconds: 18_000, leftPercent: 42, resetAt: new Date(1_796_400_000_000).toISOString() },
      { windowSeconds: 604_800, leftPercent: 90, resetAt: new Date(1_796_900_000_000).toISOString() }
    ],
    resetCredits: { available: 2, total: 3, nextExpiresAt: new Date(1_797_000_000_000).toISOString() }
  });
  assert.deepEqual(agy, {
    provider: "antigravity",
    status: "ok",
    agentIds: ["cli-agy-acp"],
    windows: [
      { group: "Gemini Models", windowSeconds: 18_000, leftPercent: 99.59, resetAt: new Date(1_796_400_000_000).toISOString() },
      { group: "Gemini Models", windowSeconds: 604_800, leftPercent: 0 }
    ]
  });
  assert.equal(JSON.stringify(summary).includes("someone@example.com"), false);
});

test("usage.summary maps failures to status enums without raw errors", async () => {
  const summary = await reader({
    readCodex: async () => ({ ok: false, reason: "missing_auth", fetchedAt: "x" }),
    readAntigravity: async () => ({ ok: false, reason: "request_failed", error: "HTTP 500 secret-detail", fetchedAt: "x" })
  })();
  assert.equal(validateResult(summary), true, JSON.stringify(validateResult.errors));
  assert.deepEqual(summary.providers.map((p) => [p.provider, p.status, p.windows.length]), [
    ["codex", "not_signed_in", 0],
    ["antigravity", "unavailable", 0]
  ]);
  assert.equal(JSON.stringify(summary).includes("secret-detail"), false);

  const expired = await reader({
    readCodex: async () => ({ ok: false, reason: "expired_token", fetchedAt: "x" }),
    readAntigravity: async () => { throw new Error("boom"); }
  })();
  assert.deepEqual(expired.providers.map((p) => p.status), ["expired", "unavailable"]);
});

test("usage.summary caches results and shares one in-flight read", async () => {
  let clock = NOW;
  let calls = 0;
  const read = reader({
    now: () => clock,
    cacheMs: 60_000,
    readCodex: async () => { calls += 1; return codexOk; }
  });
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(calls, 1);
  assert.equal(first, second);
  clock += 59_000;
  await read();
  assert.equal(calls, 1);
  clock += 2_000;
  await read();
  assert.equal(calls, 2);
});

test("usage.summary treats a hung upstream as unavailable", async () => {
  const summary = await reader({
    upstreamTimeoutMs: 10,
    readAntigravity: () => new Promise(() => {})
  })();
  assert.equal(summary.providers[0].status, "ok");
  assert.equal(summary.providers[1].status, "unavailable");
});

test("usage.summary caches unavailable results only for failureCacheMs", async () => {
  let clock = NOW;
  let calls = 0;
  const read = reader({
    now: () => clock,
    cacheMs: 60_000,
    failureCacheMs: 10_000,
    readCodex: async () => {
      calls += 1;
      return calls === 1
        ? { ok: false, reason: "request_failed", error: "network down", fetchedAt: "x" }
        : codexOk;
    }
  });
  const first = await read();
  assert.equal(first.providers[0].status, "unavailable");
  assert.equal(calls, 1);

  clock += 9_000;
  const stillCached = await read();
  assert.equal(stillCached.providers[0].status, "unavailable");
  assert.equal(calls, 1);

  clock += 2_000;
  const recovered = await read();
  assert.equal(recovered.providers[0].status, "ok");
  assert.equal(calls, 2);
});
