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
    assert.equal(view.loading, false);
    assert.equal(view.updatedText, "2 分钟前更新");
    assert.equal(view.providers.length, 2);
    const [codex, agy] = view.providers;
    assert.equal(codex?.iconKey, "openai");
    assert.equal(codex?.iconSrc, "/assets/agents/openai.png");
    assert.equal(codex?.planLabel, "Plus");
    assert.equal(codex?.expanded, false);
    assert.equal(codex?.expandable, true);
    assert.equal(codex?.expandHint, "共 2 项");
    assert.equal(codex?.summary?.label, "5h");
    assert.equal(codex?.summary?.leftText, "剩余 64%");
    assert.equal(codex?.summary?.tone, "ok");
    assert.equal(codex?.creditsText, "重置次数 1 可用 / 2 总计");
    assert.equal(agy?.iconKey, "gemini");
    assert.equal(agy?.iconSrc, "/assets/agents/gemini.png");
    assert.equal(agy?.expanded, true);

    const failedIconsView = buildUsageCardView(state(SUMMARY), new Set(), NOW, new Set(["openai"]));
    assert.equal(failedIconsView.providers[0]?.iconKey, "openai");
    assert.equal(failedIconsView.providers[0]?.iconSrc, "");
    assert.equal(failedIconsView.providers[1]?.iconSrc, "/assets/agents/gemini.png");
    assert.equal(agy?.expandable, true);
    assert.equal(agy?.summary?.label, "Claude/GPT · 5h");
    assert.equal(agy?.summary?.tone, "error");
    assert.deepEqual(agy?.groups.map((group) => group.label), ["Gemini 官方模型", "Claude 与第三方模型"]);
  });

  test("single-window providers can expand to reveal the full quota and reset time without credits", () => {
    const view = buildUsageCardView(
      state({
        ...SUMMARY,
        providers: [
          {
            provider: "codex",
            status: "ok",
            agentIds: ["cli-codex-acp"],
            windows: [{ windowSeconds: 18_000, leftPercent: 80, resetAt: "2026-12-04T09:00:00.000Z" }]
          },
          {
            provider: "antigravity",
            status: "ok",
            agentIds: ["cli-agy-acp"],
            windows: [{ windowSeconds: 18_000, leftPercent: 90 }],
            resetCredits: { available: 1, total: 2 }
          }
        ]
      }),
      new Set(["codex", "antigravity"]),
      NOW
    );
    const [singleNoCredits, singleWithCredits] = view.providers;
    assert.equal(singleNoCredits?.expandable, true);
    assert.equal(singleNoCredits?.expanded, true);
    assert.equal(singleNoCredits?.groups[0]?.rows[0]?.label, "5 小时额度");
    assert.match(singleNoCredits?.groups[0]?.rows[0]?.resetText ?? "", /重置$/);
    assert.equal(singleNoCredits?.expandHint, "");
    assert.equal(singleWithCredits?.expandable, true);
    assert.equal(singleWithCredits?.expanded, true);
    assert.equal(singleWithCredits?.expandHint, "含重置次数");
  });

  test("reset and credit expiry timestamps keep hours and minutes across day and year boundaries", () => {
    const base = new Date(2026, 11, 31, 10, 15, 0, 0);
    const sameDay = new Date(2026, 11, 31, 15, 5, 0, 0);
    const tomorrow = new Date(2027, 0, 1, 8, 30, 0, 0);
    const crossYear = new Date(2027, 0, 7, 19, 45, 0, 0);
    const sameYearFuture = new Date(2026, 11, 20, 9, 0, 0, 0);
    const sameYearLater = new Date(2026, 11, 25, 21, 5, 0, 0);

    const crossYearView = buildUsageCardView(
      state({
        fetchedAt: base.toISOString(),
        providers: [
          {
            provider: "codex",
            status: "ok",
            agentIds: ["cli-codex-acp"],
            windows: [
              { windowSeconds: 18_000, leftPercent: 80, resetAt: sameDay.toISOString() },
              { windowSeconds: 86_400, leftPercent: 70, resetAt: tomorrow.toISOString() },
              { windowSeconds: 604_800, leftPercent: 50, resetAt: crossYear.toISOString() }
            ],
            resetCredits: { available: 1, total: 2, nextExpiresAt: crossYear.toISOString() }
          }
        ]
      }),
      new Set(["codex"]),
      base.getTime()
    );
    assert.deepEqual(
      crossYearView.providers[0]?.groups[0]?.rows.map((r) => r.resetText),
      ["15:05 重置", "明天 08:30 重置", "2027-01-07 19:45 重置"]
    );
    assert.equal(crossYearView.providers[0]?.creditsText, "重置次数 1 可用 / 2 总计 · 下次 2027-01-07 19:45 过期");

    const sameYearView = buildUsageCardView(
      state({
        fetchedAt: sameYearFuture.toISOString(),
        providers: [
          {
            provider: "codex",
            status: "ok",
            agentIds: ["cli-codex-acp"],
            windows: [{ windowSeconds: 604_800, leftPercent: 50, resetAt: sameYearLater.toISOString() }]
          }
        ]
      }),
      new Set(),
      sameYearFuture.getTime()
    );
    assert.equal(sameYearView.providers[0]?.summary?.resetText, "12-25 21:05 重置");
  });

  test("card surfaces retryable failure without cache, preserves cached summary on refresh failure, and hides unsupported hosts", () => {
    assert.deepEqual(buildUsageCardView(state(null), new Set(), NOW), EMPTY_USAGE_CARD);
    const signedOut = buildUsageCardView(
      state({ ...SUMMARY, providers: [{ provider: "codex", status: "not_signed_in", agentIds: [], windows: [] }] }),
      new Set(),
      NOW
    );
    assert.deepEqual(signedOut, EMPTY_USAGE_CARD);

    const unsupported = buildUsageCardView(
      { hostId: "h1", summary: null, loading: false, unsupported: true, failed: true },
      new Set(),
      NOW
    );
    assert.deepEqual(unsupported, EMPTY_USAGE_CARD);

    const initialFailed = buildUsageCardView(
      { hostId: "h1", summary: null, loading: false, unsupported: false, failed: true },
      new Set(),
      NOW
    );
    assert.equal(initialFailed.visible, true);
    assert.equal(initialFailed.providers.length, 0);
    assert.equal(initialFailed.error, "暂时无法读取 Agent 用量，请点击刷新重试");

    const cachedWithError = buildUsageCardView(
      { hostId: "h1", summary: SUMMARY, loading: false, unsupported: false, failed: true },
      new Set(),
      NOW
    );
    assert.equal(cachedWithError.visible, true);
    assert.equal(cachedWithError.providers.length, 2);
    assert.equal(cachedWithError.error, "上次刷新失败，当前显示缓存数据");
  });

  test("expired without cache and unavailable providers show notices without expandable windows", () => {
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
      "凭据待刷新，发起对话或在电脑重新登录后更新",
      "暂时无法读取用量"
    ]);
    assert.deepEqual(view.providers.map((provider) => provider.expandable), [false, false]);
  });

  test("expired providers with cached windows keep summary, groups, expandability, and refresh hint", () => {
    const pastReset = new Date(NOW - 30 * 60_000).toISOString();
    const nowDate = new Date(NOW);
    const futureReset = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() + 2,
      17,
      0,
      0,
      0
    );
    const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));
    const expectedFutureReset = `${pad(futureReset.getMonth() + 1)}-${pad(futureReset.getDate())} 17:00 重置`;
    const cachedExpired: UsageSummary = {
      fetchedAt: SUMMARY.fetchedAt,
      providers: [
        {
          provider: "codex",
          status: "expired",
          planType: "plus",
          agentIds: ["cli-codex-acp"],
          windows: [
            { windowSeconds: 18_000, leftPercent: 64, resetAt: pastReset },
            { windowSeconds: 604_800, leftPercent: 12.5, resetAt: futureReset.toISOString() }
          ],
          resetCredits: { available: 1, total: 2 }
        }
      ]
    };
    const expandedView = buildUsageCardView(state(cachedExpired), new Set(["codex"]), NOW);
    const codex = expandedView.providers[0];
    assert.equal(codex?.notice, "凭据待刷新，当前显示上次缓存，发起对话后自动更新");
    assert.equal(codex?.expandable, true);
    assert.equal(codex?.expanded, true);
    assert.equal(codex?.expandHint, "共 2 项");
    assert.equal(codex?.summary?.leftText, "剩余 64%");
    assert.equal(codex?.summary?.resetText, "上次周期已过，待刷新");
    assert.equal(codex?.groups[0]?.rows[1]?.resetText, expectedFutureReset);
    assert.equal(codex?.creditsText, "重置次数 1 可用 / 2 总计");
  });

  test("pill matches the conversation agent to a signed-in or expired provider and formats group prefix", () => {
    const codexPill = buildUsagePillView(state(SUMMARY), "cli-codex-acp", NOW);
    assert.equal(codexPill?.text, "5h 剩 64%");
    assert.equal(codexPill?.tone, "ok");
    assert.equal(codexPill?.loading, false);
    assert.equal(codexPill?.detail.name, "Codex");

    const agyTightestPill = buildUsagePillView(state(SUMMARY), "cli-agy-acp", NOW);
    assert.equal(agyTightestPill?.text, "Claude/GPT 5h 剩 0%");
    assert.equal(agyTightestPill?.tone, "error");

    const agyGeminiPill = buildUsagePillView(state(SUMMARY), "cli-agy-acp", NOW, "Gemini 3.1 Pro");
    assert.equal(agyGeminiPill?.text, "Gemini 5h 剩 90%");
    assert.equal(agyGeminiPill?.tone, "ok");

    const agyWithWeeklyLower: UsageSummary = {
      fetchedAt: SUMMARY.fetchedAt,
      providers: [
        {
          provider: "antigravity",
          status: "ok",
          agentIds: ["cli-agy-acp"],
          windows: [
            { group: "Gemini Models", windowSeconds: 18_000, leftPercent: 90 },
            { group: "Gemini Models", windowSeconds: 604_800, leftPercent: 5 },
            { group: "Claude and GPT models", windowSeconds: 18_000, leftPercent: 80 },
            { group: "Claude and GPT models", windowSeconds: 604_800, leftPercent: 2 }
          ]
        }
      ]
    };
    const agyCard = buildUsageCardView(state(agyWithWeeklyLower), new Set(), NOW);
    assert.equal(agyCard.providers[0]?.summary?.label, "Claude/GPT · 5h");
    assert.equal(agyCard.providers[0]?.summary?.leftText, "剩余 80%");
    assert.equal(buildUsagePillView(state(agyWithWeeklyLower), "cli-agy-acp", NOW)?.text, "Claude/GPT 5h 剩 80%");
    assert.equal(
      buildUsagePillView(state(agyWithWeeklyLower), "cli-agy-acp", NOW, "Gemini 3.1 Pro")?.text,
      "Gemini 5h 剩 90%"
    );

    const noFiveHour: UsageSummary = {
      fetchedAt: SUMMARY.fetchedAt,
      providers: [
        {
          provider: "codex",
          status: "ok",
          agentIds: ["cli-codex-acp"],
          windows: [
            { windowSeconds: 86_400, leftPercent: 80 },
            { windowSeconds: 604_800, leftPercent: 10 }
          ]
        },
        {
          provider: "antigravity",
          status: "ok",
          agentIds: ["cli-agy-acp"],
          windows: [{ windowSeconds: 604_800, leftPercent: 15 }]
        }
      ]
    };
    const fallbackCard = buildUsageCardView(state(noFiveHour), new Set(), NOW);
    assert.equal(fallbackCard.providers[0]?.summary?.label, "24h");
    assert.equal(fallbackCard.providers[0]?.summary?.leftText, "剩余 80%");
    assert.equal(fallbackCard.providers[1]?.summary?.label, "7天");
    assert.equal(buildUsagePillView(state(noFiveHour), "cli-codex-acp", NOW)?.text, "24h 剩 80%");
    assert.equal(buildUsagePillView(state(noFiveHour), "cli-agy-acp", NOW)?.text, "7天 剩 15%");

    assert.equal(buildUsagePillView(state(SUMMARY), "codebuddy-acp", NOW), null);
    assert.equal(buildUsagePillView(state(SUMMARY), undefined, NOW), null);

    const expiredNoCache = { ...SUMMARY, providers: [{ ...SUMMARY.providers[0]!, status: "expired" as const, windows: [] }] };
    const expiredPill = buildUsagePillView(state(expiredNoCache), "cli-codex-acp", NOW);
    assert.equal(expiredPill?.text, "Codex 凭据待刷新");
    assert.equal(expiredPill?.tone, "warn");
    assert.equal(expiredPill?.detail.notice, "凭据待刷新，发起对话或在电脑重新登录后更新");

    const expiredCached: UsageSummary = {
      fetchedAt: SUMMARY.fetchedAt,
      providers: [
        { ...SUMMARY.providers[0]!, status: "expired" },
        { ...SUMMARY.providers[1]!, status: "expired" }
      ]
    };
    const expiredCodexPill = buildUsagePillView(state(expiredCached), "cli-codex-acp", NOW);
    assert.equal(expiredCodexPill?.text, "5h 剩 64% · 待刷新");
    assert.equal(expiredCodexPill?.tone, "warn");
    assert.equal(expiredCodexPill?.detail.notice, "凭据待刷新，当前显示上次缓存，发起对话后自动更新");

    const expiredAgyGeminiPill = buildUsagePillView(state(expiredCached), "cli-agy-acp", NOW, "Gemini 3.1 Pro");
    assert.equal(expiredAgyGeminiPill?.text, "Gemini 5h 剩 90% · 待刷新");
    assert.equal(expiredAgyGeminiPill?.tone, "warn");

    const expiredAgyZeroPill = buildUsagePillView(state(expiredCached), "cli-agy-acp", NOW);
    assert.equal(expiredAgyZeroPill?.text, "Claude/GPT 5h 剩 0% · 待刷新");
    assert.equal(expiredAgyZeroPill?.tone, "error");

    const unavailable = { ...SUMMARY, providers: [{ ...SUMMARY.providers[0]!, status: "unavailable" as const, windows: [] }] };
    assert.equal(buildUsagePillView(state(unavailable), "cli-codex-acp", NOW), null);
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

  test("preserves previous windows on empty expired response, clears on not_signed_in, and uses 10s reuse window", async () => {
    const emptyExpired: UsageSummary = {
      fetchedAt: "2026-12-04T08:05:00.000Z",
      providers: [
        { provider: "codex", status: "expired", agentIds: ["cli-codex-acp"], windows: [] },
        { provider: "antigravity", status: "ok", agentIds: ["cli-agy-acp"], windows: SUMMARY.providers[1]!.windows }
      ]
    };
    const signedOut: UsageSummary = {
      fetchedAt: "2026-12-04T08:10:00.000Z",
      providers: [
        { provider: "codex", status: "not_signed_in", agentIds: ["cli-codex-acp"], windows: [] },
        { provider: "antigravity", status: "ok", agentIds: ["cli-agy-acp"], windows: SUMMARY.providers[1]!.windows }
      ]
    };
    const h = harness([
      { ok: true, value: SUMMARY },
      { ok: true, value: emptyExpired },
      { ok: true, value: SUMMARY },
      { ok: true, value: signedOut }
    ]);

    await h.flow.refresh();
    await h.flow.refresh({ force: true });
    const mergedCodex = h.flow.getState().summary?.providers[0];
    assert.equal(mergedCodex?.status, "expired");
    assert.equal(mergedCodex?.planType, "plus");
    assert.deepEqual(mergedCodex?.windows, SUMMARY.providers[0]!.windows);
    assert.deepEqual(mergedCodex?.resetCredits, SUMMARY.providers[0]!.resetCredits);

    // Within 10s transient reuse window -> cached; after 10s -> refetches without waiting 30s.
    h.advance(9_000);
    await h.flow.refresh();
    assert.equal(h.calls.length, 2);
    h.advance(1_000);
    await h.flow.refresh();
    assert.equal(h.calls.length, 3);
    assert.equal(h.flow.getState().summary?.providers[0]?.status, "ok");

    await h.flow.refresh({ force: true });
    assert.equal(h.flow.getState().summary?.providers[0]?.status, "not_signed_in");
    assert.equal(h.flow.getState().summary?.providers[0]?.windows.length, 0);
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
