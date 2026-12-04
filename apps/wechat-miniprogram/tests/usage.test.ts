import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { UsageSummary } from "../miniprogram/protocol/remote.generated";
import type { RpcResult } from "../miniprogram/services/rpcClient";
import { createUsageFlow, type UsageState } from "../miniprogram/services/usageFlow";
import { buildUsageCardView, buildUsagePillView, EMPTY_USAGE_CARD } from "../miniprogram/services/usageView";
import { pickUsageSummary } from "../miniprogram/stores/entityFields";

const NOW = Date.parse("2026-12-04T08:00:00.000Z");

const SUMMARY: UsageSummary = {
  fetchedAt: "2026-12-04T07:58:00.000Z",
  providers: [
    {
      provider: "codex",
      status: "ok",
      planType: "plus",
      agentIds: ["cli-codex-acp"],
      windows: [
        { windowSeconds: 18_000, leftPercent: 64, resetAt: "2026-12-04T09:00:00.000Z" },
        { windowSeconds: 604_800, leftPercent: 12.5 }
      ],
      resetCredits: { available: 1, total: 2 }
    },
    {
      provider: "antigravity",
      status: "ok",
      agentIds: ["cli-agy-acp"],
      windows: [
        { group: "Gemini Models", windowSeconds: 18_000, leftPercent: 90 },
        { group: "Claude and GPT models", windowSeconds: 18_000, leftPercent: 0 }
      ]
    }
  ]
};

function state(summary: UsageSummary | null): UsageState {
  return { hostId: "h1", summary, loading: false, unsupported: false, failed: false };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("pickUsageSummary", () => {
  test("drops unknown providers and fields, clamps percentages and rejects bad plans", () => {
    const picked = pickUsageSummary({
      fetchedAt: "2026-12-04T07:58:00.000Z",
      providers: [
        {
          provider: "codex",
          status: "ok",
          planType: "<b>plus</b>",
          email: "someone@example.com",
          agentIds: ["cli-codex-acp", 42],
          windows: [{ windowSeconds: 3_600, leftPercent: 140 }, { windowSeconds: -1, leftPercent: 3 }]
        },
        { provider: "claude", status: "ok", agentIds: [], windows: [] }
      ]
    });
    assert.deepEqual(picked, {
      fetchedAt: "2026-12-04T07:58:00.000Z",
      providers: [
        { provider: "codex", status: "ok", agentIds: ["cli-codex-acp"], windows: [{ windowSeconds: 3_600, leftPercent: 100 }] }
      ]
    });
  });

  test("a summary without a timestamp is unusable", () => {
    assert.equal(pickUsageSummary({ providers: [] }), null);
    assert.equal(pickUsageSummary(null), null);
  });
});

describe("usage view", () => {
  test("card summarises the tightest window per provider and hides signed-out providers", () => {
    const view = buildUsageCardView(
      state({
        ...SUMMARY,
        providers: [...SUMMARY.providers, { provider: "codex", status: "not_signed_in", agentIds: [], windows: [] }]
      }),
      new Set(["antigravity"]),
      NOW
    );
    assert.equal(view.visible, true);
    assert.equal(view.updatedText, "2 分钟前更新");
    assert.equal(view.providers.length, 2);
    const [codex, agy] = view.providers;
    assert.equal(codex?.planLabel, "Plus");
    assert.equal(codex?.expanded, false);
    assert.equal(codex?.summary?.label, "每周额度");
    assert.equal(codex?.summary?.leftText, "剩余 12.5%");
    assert.equal(codex?.summary?.tone, "warn");
    assert.equal(codex?.creditsText, "重置次数 1 可用 / 2 总计");
    assert.equal(agy?.expanded, true);
    assert.equal(agy?.summary?.label, "Claude 与第三方模型 · 5 小时额度");
    assert.equal(agy?.summary?.tone, "error");
    assert.deepEqual(agy?.groups.map((group) => group.label), ["Gemini 官方模型", "Claude 与第三方模型"]);
  });

  test("card is hidden without data or when every provider is signed out", () => {
    assert.deepEqual(buildUsageCardView(state(null), new Set(), NOW), EMPTY_USAGE_CARD);
    const signedOut = buildUsageCardView(
      state({ ...SUMMARY, providers: [{ provider: "codex", status: "not_signed_in", agentIds: [], windows: [] }] }),
      new Set(),
      NOW
    );
    assert.deepEqual(signedOut, EMPTY_USAGE_CARD);
  });

  test("expired and unavailable providers show a notice instead of windows", () => {
    const view = buildUsageCardView(
      state({
        ...SUMMARY,
        providers: [
          { provider: "codex", status: "expired", agentIds: [], windows: [] },
          { provider: "antigravity", status: "unavailable", agentIds: [], windows: [] }
        ]
      }),
      new Set(),
      NOW
    );
    assert.deepEqual(view.providers.map((provider) => provider.notice), [
      "登录已过期，请在电脑上重新登录",
      "暂时无法读取用量"
    ]);
  });

  test("pill matches the conversation agent to a signed-in provider", () => {
    const pill = buildUsagePillView(state(SUMMARY), "cli-codex-acp", NOW);
    assert.equal(pill?.text, "本周 剩 12.5%");
    assert.equal(pill?.tone, "warn");
    assert.equal(pill?.detail.name, "Codex");
    assert.equal(buildUsagePillView(state(SUMMARY), "codebuddy-acp", NOW), null);
    assert.equal(buildUsagePillView(state(SUMMARY), undefined, NOW), null);
    const expired = { ...SUMMARY, providers: [{ ...SUMMARY.providers[0]!, status: "expired" as const }] };
    assert.equal(buildUsagePillView(state(expired), "cli-codex-acp", NOW), null);
  });
});

describe("usage flow", () => {
  function harness(results: RpcResult<UsageSummary>[]) {
    let hostId: string | null = "h1";
    let online = true;
    let nowMs = NOW;
    const calls: Array<ReturnType<typeof deferred<RpcResult<UsageSummary>>>> = [];
    const flow = createUsageFlow({
      reads: {
        getUsageSummary: () => {
          const call = deferred<RpcResult<UsageSummary>>();
          calls.push(call);
          const next = results.shift();
          if (next) call.resolve(next);
          return call.promise;
        }
      },
      getHostId: () => hostId,
      isOnline: () => online,
      nowMs: () => nowMs,
      reuseMs: 30_000
    });
    return {
      flow,
      calls,
      setHost: (value: string | null) => {
        hostId = value;
      },
      setOnline: (value: boolean) => {
        online = value;
      },
      advance: (ms: number) => {
        nowMs += ms;
      }
    };
  }

  test("reuses a fresh result, dedupes in-flight requests and refetches when forced or stale", async () => {
    const h = harness([{ ok: true, value: SUMMARY }, { ok: true, value: SUMMARY }, { ok: true, value: SUMMARY }]);
    await Promise.all([h.flow.refresh(), h.flow.refresh()]);
    assert.equal(h.calls.length, 1);
    assert.equal(h.flow.getState().summary, SUMMARY);
    await h.flow.refresh();
    assert.equal(h.calls.length, 1);
    await h.flow.refresh({ force: true });
    assert.equal(h.calls.length, 2);
    h.advance(31_000);
    await h.flow.refresh();
    assert.equal(h.calls.length, 3);
  });

  test("does nothing offline or without a host", async () => {
    const h = harness([]);
    h.setOnline(false);
    await h.flow.refresh();
    h.setOnline(true);
    h.setHost(null);
    await h.flow.refresh();
    assert.equal(h.calls.length, 0);
    assert.equal(h.flow.getState().summary, null);
  });

  test("an older host without usage.summary is not asked again", async () => {
    const h = harness([{ ok: false, error: { code: "method_not_allowed", message: "no", retryable: false } }]);
    await h.flow.refresh();
    assert.equal(h.flow.getState().unsupported, true);
    await h.flow.refresh({ force: true });
    assert.equal(h.calls.length, 1);
  });

  test("a failure keeps the previous summary", async () => {
    const h = harness([
      { ok: true, value: SUMMARY },
      { ok: false, error: { code: "rpc_timeout", message: "timeout", retryable: true } }
    ]);
    await h.flow.refresh();
    await h.flow.refresh({ force: true });
    assert.equal(h.flow.getState().failed, true);
    assert.equal(h.flow.getState().summary, SUMMARY);
  });

  test("drops a result that arrives after the host changed", async () => {
    const h = harness([]);
    const pending = h.flow.refresh();
    h.setHost("h2");
    h.calls[0]!.resolve({ ok: true, value: SUMMARY });
    await pending;
    assert.equal(h.flow.getState().hostId, "h2");
    assert.equal(h.flow.getState().summary, null);
    h.setHost("h1");
    assert.equal(h.flow.getState().summary, null);
    assert.equal(h.flow.getState().loading, false);
  });

  test("notifies subscribers and clears on reset", async () => {
    const h = harness([{ ok: true, value: SUMMARY }]);
    let notified = 0;
    const unsubscribe = h.flow.subscribe(() => {
      notified += 1;
    });
    await h.flow.refresh();
    assert.ok(notified >= 2);
    h.flow.reset();
    assert.equal(h.flow.getState().summary, null);
    unsubscribe();
  });
});
