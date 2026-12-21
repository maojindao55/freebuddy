import "./fixtures/electron-stub.mjs";
import test from "node:test";
import assert from "node:assert/strict";

let Database;
let bindingAvailable = true;
try {
  Database = (await import("better-sqlite3")).default;
  new Database(":memory:").close();
} catch {
  bindingAvailable = false;
}

async function fixture(t) {
  if (!bindingAvailable) {
    t.skip(
      "better-sqlite3 native binding unavailable; run with the Electron test runner"
    );
    return null;
  }
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  migrate(db);
  setDbForTest(db);

  const briefMod = await import("../dist-electron/cli/dailyWorkBrief.js");
  const providersMod = await import("../dist-electron/cli/providers.js");
  const digestMod = await import("../dist-electron/cli/conversationDigest.js");
  const utils = await import("../dist-electron/cli/scheduledTaskUtils.js");
  const tz = utils.systemTimeZone();

  t.after(() => {
    briefMod.shutdownDailyWorkBrief();
    setDbForTest(null);
    db.close();
  });

  /** ISO timestamp `hours` after local midnight of `localDate`. */
  const at = (localDate, hours) => {
    const bounds = utils.localDayBoundsMs(localDate, tz);
    assert.ok(bounds, "local day bounds should resolve");
    return new Date(bounds.startMs + hours * 60 * 60 * 1000).toISOString();
  };
  const msAt = (localDate, hours) => Date.parse(at(localDate, hours));

  const insertConv = (id, options = {}) => {
    const createdAt = options.createdAt ?? "2026-01-01T00:00:00.000Z";
    db.prepare(
      `INSERT INTO conversations
         (id, title, agent_id, agent_name, adapter, cwd, owner_id, archived, kind, created_at, updated_at)
       VALUES (?, ?, 'cli-codex-acp', ?, 'codex-acp', '/repo/app', ?, 0, 'default', ?, ?)`
    ).run(
      id,
      options.title ?? id,
      options.agentName ?? "Codex",
      options.owner ?? null,
      createdAt,
      createdAt
    );
  };

  const insertMsg = (id, conversationId, role, createdAt, text) => {
    const body = text ?? `${role} ${id}`;
    db.prepare(
      `INSERT INTO conversation_messages
         (id, conversation_id, role, status, content, created_at, updated_at)
       VALUES (?, ?, ?, 'done', ?, ?, ?)`
    ).run(
      id,
      conversationId,
      role,
      role === "user" ? body : JSON.stringify([{ kind: "text", content: body }]),
      createdAt,
      createdAt
    );
  };

  const insertTopic = (
    id,
    conversationId,
    title,
    { status = "done", start, end = start } = {}
  ) => {
    const now = "2026-01-01T00:00:00.000Z";
    db.prepare(
      `INSERT INTO conversation_topics
         (id, conversation_id, sort_order, title, summary, status, source,
          start_message_id, end_message_id, turn_count, keywords_json, files_json,
          created_at, updated_at)
       VALUES (?, ?, 0, ?, ?, ?, 'rule', ?, ?, 1, '[]', ?, ?, ?)`
    ).run(
      id,
      conversationId,
      title,
      `${title} summary`,
      status,
      start,
      end,
      JSON.stringify(["src/app.ts"]),
      now,
      now
    );
  };

  return {
    db,
    at,
    msAt,
    insertConv,
    insertMsg,
    insertTopic,
    ...briefMod,
    ...providersMod,
    ...digestMod
  };
}

const DAY = "2026-04-08";

test("rule synthesis keeps only the day's topics and falls back to turns", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  f.insertConv("conv-a", { title: "Ship digest" });
  // A topic finished the previous day must not leak into this day's brief.
  f.insertMsg("u0", "conv-a", "user", f.at(DAY, -5));
  f.insertMsg("a0", "conv-a", "assistant", f.at(DAY, -5));
  f.insertTopic("topic-old", "conv-a", "Yesterday work", { start: "u0", end: "a0" });
  f.insertMsg("u1", "conv-a", "user", f.at(DAY, 1));
  f.insertMsg("a1", "conv-a", "assistant", f.at(DAY, 1));
  f.insertTopic("topic-1", "conv-a", "Finish digest rail", { start: "u1", end: "a1" });

  f.insertConv("conv-b", { title: "Fix remote", agentName: "Claude" });
  f.insertMsg("u2", "conv-b", "user", f.at(DAY, 2));
  f.insertTopic("topic-2", "conv-b", "Relay timeout", {
    status: "blocked",
    start: "u2"
  });

  // No digest topics yet: the brief must still describe the raw turn.
  f.insertConv("conv-c", { title: "Login page" });
  f.insertMsg("u3", "conv-c", "user", f.at(DAY, 3), "Fix the login redirect loop");
  f.insertMsg("a3", "conv-c", "assistant", f.at(DAY, 3), "Patched the guard; redirect now stops.");

  f.insertConv("conv-old", { title: "Old" });
  f.insertMsg("u9", "conv-old", "user", f.at(DAY, -1));

  const brief = await f.generateDailyWorkBrief({ localDate: DAY, force: true });

  assert.equal(brief.localDate, DAY);
  assert.equal(brief.status, "ready");
  assert.equal(brief.source, "rule");
  assert.equal(brief.warning, "no_provider");
  assert.equal(brief.conversationCount, 3);
  assert.deepEqual(
    {
      requestCount: brief.metrics.requestCount,
      conversationCount: brief.metrics.conversationCount
    },
    { requestCount: 3, conversationCount: 3 }
  );
  assert.deepEqual(brief.metrics.agents, [
    { name: "Codex", requestCount: 2 },
    { name: "Claude", requestCount: 1 }
  ]);

  assert.ok(!brief.items.some((item) => item.topicId === "topic-old"));
  const doneItem = brief.items.find((item) => item.topicId === "topic-1");
  assert.ok(doneItem);
  assert.equal(doneItem.kind, "done");
  assert.equal(doneItem.startMessageId, "u1");
  assert.equal(
    brief.items.find((item) => item.topicId === "topic-2")?.kind,
    "blocked"
  );
  const turnItem = brief.items.find((item) => item.conversationId === "conv-c");
  assert.ok(turnItem, "turn fallback item should exist");
  assert.equal(turnItem.title, "Fix the login redirect loop");
  assert.equal(turnItem.startMessageId, "u3");
  assert.match(turnItem.detail, /redirect now stops/);

  assert.deepEqual(
    f.resolveDailyWorkBriefJump({ conversationId: "conv-a", topicId: "topic-1" }),
    { conversationId: "conv-a", messageId: "u1" }
  );

  const loaded = f.getDailyWorkBrief(DAY);
  assert.equal(loaded?.id, brief.id);
  assert.equal(f.listDailyWorkBriefs()[0]?.localDate, DAY);
});

test("skips regenerate when ready unless forced, and rejects future dates", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  f.insertConv("conv-a", { title: "Once" });
  f.insertMsg("u1", "conv-a", "user", f.at(DAY, 1));
  f.insertTopic("topic-1", "conv-a", "One item", { start: "u1" });

  const first = await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  const second = await f.generateDailyWorkBrief({ localDate: DAY });
  assert.equal(second.updatedAt, first.updatedAt);

  const forced = await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  assert.ok(forced.updatedAt >= first.updatedAt);

  f.setDailyWorkBriefNowForTest(() => f.msAt(DAY, 12));
  await assert.rejects(
    f.generateDailyWorkBrief({ localDate: "2026-04-09" }),
    /future/
  );
});

test("empty days are marked empty and never notify", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  const notifications = [];
  f.bindDailyWorkBriefDesktopNotify((payload) => notifications.push(payload));

  const brief = await f.generateDailyWorkBrief({
    localDate: "2026-01-01",
    force: true,
    trigger: "schedule"
  });
  assert.equal(brief.status, "empty");
  assert.equal(brief.items.length, 0);
  assert.equal(brief.metrics.requestCount, 0);
  assert.equal(brief.warning, undefined);
  assert.equal(notifications.length, 0);
});

test("scheduled runs notify once; manual runs never notify", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  f.insertConv("conv-a", { title: "Notify" });
  f.insertMsg("u1", "conv-a", "user", f.at(DAY, 1));
  f.insertTopic("topic-1", "conv-a", "Notify item", { start: "u1" });

  const notifications = [];
  f.bindDailyWorkBriefDesktopNotify((payload) => notifications.push(payload));

  await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  assert.equal(notifications.length, 0);

  const scheduled = await f.generateDailyWorkBrief({
    localDate: DAY,
    force: true,
    trigger: "schedule"
  });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].localDate, DAY);
  assert.ok(scheduled.notifiedAt);

  await f.generateDailyWorkBrief({ localDate: DAY, force: true, trigger: "schedule" });
  assert.equal(notifications.length, 1);
});

test("desktop notifications use friendly Today/Yesterday titles in both languages", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  const settingsMod = await import("../dist-electron/cli/settings.js");
  const today = "2026-04-09";
  f.setDailyWorkBriefNowForTest(() => f.msAt(today, 9));

  f.insertConv("conv-y", { title: "Yesterday work" });
  f.insertMsg("u1", "conv-y", "user", f.at(DAY, 2));
  f.insertTopic("topic-y", "conv-y", "Yesterday item", { start: "u1" });

  f.insertConv("conv-t", { title: "Today work" });
  f.insertMsg("u2", "conv-t", "user", f.at(today, 2));
  f.insertTopic("topic-t", "conv-t", "Today item", { start: "u2" });

  const notifications = [];
  f.bindDailyWorkBriefDesktopNotify((payload) => notifications.push(payload));

  settingsMod.setSetting("language", "en");
  await f.generateDailyWorkBrief({ localDate: DAY, force: true, trigger: "schedule" });
  await f.generateDailyWorkBrief({ localDate: today, force: true, trigger: "schedule" });
  assert.equal(notifications[0].title, "Yesterday's work brief");
  assert.equal(notifications[1].title, "Today's work brief");

  f.db.prepare("UPDATE daily_work_briefs SET notified_at = NULL").run();
  settingsMod.setSetting("language", "zh-CN");
  await f.generateDailyWorkBrief({ localDate: DAY, force: true, trigger: "schedule" });
  await f.generateDailyWorkBrief({ localDate: today, force: true, trigger: "schedule" });
  assert.equal(notifications[2].title, "昨日工作简报");
  assert.equal(notifications[3].title, "今日工作简报");
});

test("scheduler targets the right date for each scope and refreshes partial briefs", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  const today = "2026-04-09";
  f.setDailyWorkBriefConfig({ enabled: true, scope: "yesterday", timeLocal: "09:00" });
  assert.equal(f.scheduledBriefTarget(f.msAt(today, 8)), null);
  assert.equal(f.scheduledBriefTarget(f.msAt(today, 10)), DAY);

  // Generated mid-day yesterday: incomplete, so the scheduler refreshes it.
  f.setDailyWorkBriefNowForTest(() => f.msAt(DAY, 15));
  await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  assert.equal(f.scheduledBriefTarget(f.msAt(today, 10)), DAY);

  f.setDailyWorkBriefNowForTest(() => f.msAt(today, 9.5));
  await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  assert.equal(f.scheduledBriefTarget(f.msAt(today, 10)), null);

  f.setDailyWorkBriefConfig({ scope: "today", timeLocal: "21:00" });
  // Before tonight's slot, yesterday's evening brief already exists from the morning run.
  assert.equal(f.scheduledBriefTarget(f.msAt(today, 10)), null);
  assert.equal(f.scheduledBriefTarget(f.msAt(today, 22)), today);

  f.setDailyWorkBriefConfig({ enabled: false });
  assert.equal(f.scheduledBriefTarget(f.msAt(today, 22)), null);
});

test("LLM synthesis links items to known topics and falls back on bad output", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  f.insertConv("conv-a", { title: "Billing" });
  f.insertMsg("u1", "conv-a", "user", f.at(DAY, 1));
  f.insertMsg("a1", "conv-a", "assistant", f.at(DAY, 1));
  f.insertTopic("topic-1", "conv-a", "CSV export", { status: "open", start: "u1", end: "a1" });

  const provider = f.upsertProvider({
    name: "BriefMock",
    protocol: "openai-chat",
    baseUrl: "https://api.example.com",
    apiKey: "sk-brief-1234",
    models: [{ id: "gpt-4o-mini" }]
  });
  f.setConversationDigestConfig({ providerId: provider.id });

  let reply = {
    headline: "Pushed CSV export forward",
    summary: "Billing CSV export mostly done.",
    items: [
      {
        kind: "progress",
        title: "CSV export",
        detail: "Columns mapped, encoding pending.",
        next: "Fix UTF-8 BOM for Excel",
        conversationId: "conv-a",
        topicId: "topic-1"
      },
      { kind: "done", title: "Ghost item", conversationId: "conv-missing" }
    ]
  };
  f.setDailyWorkBriefFetchForTest(async () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }),
      { status: 200, headers: { "content-type": "application/json" } }
    )
  );

  const brief = await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  assert.equal(brief.source, "llm");
  assert.equal(brief.warning, undefined);
  assert.equal(brief.headline, "Pushed CSV export forward");
  const linked = brief.items.find((item) => item.topicId === "topic-1");
  assert.ok(linked);
  assert.equal(linked.conversationId, "conv-a");
  assert.equal(linked.startMessageId, "u1");
  assert.equal(linked.next, "Fix UTF-8 BOM for Excel");
  const ghost = brief.items.find((item) => item.title === "Ghost item");
  assert.ok(ghost);
  assert.equal(ghost.conversationId, undefined);

  reply = { headline: "nothing", items: [] };
  const fallback = await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  assert.equal(fallback.source, "rule");
  assert.equal(fallback.status, "ready");
  assert.equal(fallback.warning, "llm_failed");
  assert.match(fallback.warningDetail ?? "", /no usable items/);
});

test("token metrics take the largest snapshot per run and ignore other days", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  const assistantWithUsage = (id, createdAt, snapshots) => {
    f.db.prepare(
      `INSERT INTO conversation_messages
         (id, conversation_id, role, status, content, created_at, updated_at)
       VALUES (?, 'conv-a', 'assistant', 'done', ?, ?, ?)`
    ).run(
      id,
      JSON.stringify([
        { kind: "text", content: "done" },
        ...snapshots.map((runMetrics) => ({ kind: "usage", runMetrics })),
        { kind: "usage", contextUsed: 999999, contextSize: 1000000 }
      ]),
      createdAt,
      createdAt
    );
  };

  f.insertConv("conv-a", { title: "Tokens" });
  f.insertMsg("u1", "conv-a", "user", f.at(DAY, 1));
  assistantWithUsage("a1", f.at(DAY, 1), [
    { runId: "run-1", status: "running", inputTokens: 100, outputTokens: 10 },
    { runId: "run-1", status: "done", inputTokens: 300, outputTokens: 40 },
    { runId: "run-1", status: "preparing" }
  ]);
  f.insertMsg("u2", "conv-a", "user", f.at(DAY, 2));
  assistantWithUsage("a2", f.at(DAY, 2), [
    { runId: "run-2", status: "done", inputTokens: 1000, outputTokens: 60 }
  ]);
  f.insertMsg("u0", "conv-a", "user", f.at(DAY, -3));
  assistantWithUsage("a0", f.at(DAY, -3), [
    { runId: "run-0", status: "done", inputTokens: 5000, outputTokens: 500 }
  ]);

  const brief = await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  assert.equal(brief.metrics.inputTokens, 1300);
  assert.equal(brief.metrics.outputTokens, 100);
  assert.equal(f.getDailyWorkBrief(DAY)?.metrics.outputTokens, 100);
});

test("LLM synthesis falls back to the next provider when one fails", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  f.insertConv("conv-a", { title: "Fallback" });
  f.insertMsg("u1", "conv-a", "user", f.at(DAY, 1));
  f.insertTopic("topic-1", "conv-a", "Fallback topic", { start: "u1" });

  f.upsertProvider({
    name: "Broken",
    protocol: "openai-chat",
    baseUrl: "https://broken.example.com",
    apiKey: "sk-broken-1234",
    models: [{ id: "gpt-4o-mini" }]
  });
  f.upsertProvider({
    name: "Healthy",
    protocol: "openai-chat",
    baseUrl: "https://healthy.example.com",
    apiKey: "sk-healthy-1234",
    models: [{ id: "gpt-4o-mini" }]
  });

  const hosts = [];
  f.setDailyWorkBriefFetchForTest(async (url) => {
    const host = new URL(String(url)).host;
    hosts.push(host);
    if (host === "broken.example.com") {
      return new Response("upstream down", { status: 502 });
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                headline: "Recovered via backup",
                items: [{ kind: "done", title: "Fallback topic", topicId: "topic-1" }]
              })
            }
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  });

  const brief = await f.generateDailyWorkBrief({ localDate: DAY, force: true });
  assert.equal(brief.source, "llm");
  assert.equal(brief.warning, undefined);
  assert.equal(brief.headline, "Recovered via backup");
  assert.ok(hosts.includes("broken.example.com"));
  assert.equal(hosts.at(-1), "healthy.example.com");
});

test("config round-trips scope, time and flags", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  assert.deepEqual(f.getDailyWorkBriefConfig(), {
    enabled: true,
    scope: "yesterday",
    timeLocal: "09:00",
    notify: true
  });

  const next = f.setDailyWorkBriefConfig({
    enabled: false,
    scope: "today",
    timeLocal: "20:30",
    notify: false
  });
  assert.deepEqual(next.config, {
    enabled: false,
    scope: "today",
    timeLocal: "20:30",
    notify: false
  });
  assert.deepEqual(f.getDailyWorkBriefConfig(), next.config);

  const ignored = f.setDailyWorkBriefConfig({ scope: "weekly", timeLocal: "25:00" });
  assert.equal(ignored.config.scope, "today");
  assert.equal(ignored.config.timeLocal, "20:30");
});

test("getConversationShareSummary extracts outline, metrics, fallback duration and handles missing", async (t) => {
  const f = await fixture(t);
  if (!f) return;

  assert.equal(f.getConversationShareSummary("missing-conv"), null);

  // Conversation with LLM digest + trailing rule turn + runMetrics snapshots.
  f.insertConv("c-share", { title: "Offline cycling map", agentName: "Claude Code" });
  f.db.prepare(`UPDATE conversations SET adapter = 'claude-agent-acp' WHERE id = 'c-share'`).run();
  f.insertMsg("u1", "c-share", "user", f.at(DAY, 1), "Parse GPX tracks");
  f.db.prepare(
    `INSERT INTO conversation_messages
       (id, conversation_id, role, status, content, created_at, updated_at)
     VALUES (?, ?, 'assistant', 'done', ?, ?, ?)`
  ).run(
    "a1",
    "c-share",
    JSON.stringify([
      {
        kind: "config-options",
        options: [
          {
            id: "model",
            category: "model",
            currentValue: "claude-sonnet-4-5",
            values: [
              { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
              { id: "claude-opus-4-1", name: "Claude Opus 4.1" }
            ]
          }
        ]
      },
      { kind: "file-edit", path: "/repo/gpx.ts", action: "create" },
      { kind: "file-edit", path: "/repo/gpx.ts", action: "update" },
      { kind: "usage", runMetrics: { runId: "r1", inputTokens: 1000, outputTokens: 200, elapsedMs: 12000 } },
      { kind: "usage", runMetrics: { runId: "r1", inputTokens: 2500, outputTokens: 500, elapsedMs: 30000 } }
    ]),
    f.at(DAY, 1.01),
    f.at(DAY, 1.02)
  );
  f.insertMsg("u2", "c-share", "user", f.at(DAY, 2), "Add elevation chart");
  f.db.prepare(
    `INSERT INTO conversation_messages
       (id, conversation_id, role, status, content, created_at, updated_at)
     VALUES (?, ?, 'assistant', 'done', ?, ?, ?)`
  ).run(
    "a2",
    "c-share",
    JSON.stringify([
      { kind: "file-edit", path: "/repo/chart.ts", action: "create" },
      { kind: "usage", runMetrics: { runId: "r2", inputTokens: 1500, outputTokens: 500, elapsedMs: 45000 } }
    ]),
    f.at(DAY, 2.01),
    f.at(DAY, 2.02)
  );
  f.db.prepare(
    `INSERT INTO conversation_messages
       (id, conversation_id, role, status, content, created_at, updated_at)
     VALUES (?, ?, 'user', 'done', ?, ?, ?)`
  ).run("u3", "c-share", "Tune hairpin threshold", f.at(DAY, 3), f.at(DAY, 3));
  f.db.prepare(
    `INSERT INTO conversation_messages
       (id, conversation_id, role, status, content, created_at, updated_at)
     VALUES (?, ?, 'assistant', 'done', ?, ?, ?)`
  ).run(
    "a3",
    "c-share",
    JSON.stringify([{ kind: "text", role: "assistant", content: "Done tuning" }]),
    f.at(DAY, 3.01),
    f.at(DAY, 3.02)
  );

  const a2Seq = f.db.prepare(`SELECT rowid AS seq FROM conversation_messages WHERE id = 'a2'`).get().seq;

  f.insertTopic("t1", "c-share", "GPX parser", { status: "done", start: "u1", end: "a1" });
  f.insertTopic("t2", "c-share", "Elevation chart", { status: "open", start: "u2", end: "a2" });
  f.db.prepare(`UPDATE conversation_topics SET sort_order = 1, source = 'llm', turn_count = 2 WHERE id = 't2'`).run();
  f.db.prepare(`UPDATE conversation_topics SET source = 'llm', turn_count = 1 WHERE id = 't1'`).run();
  f.db.prepare(
    `INSERT INTO conversation_digest_state
       (conversation_id, source, status, last_message_id, last_message_seq, updated_at)
     VALUES (?, 'llm', 'ready', 'a2', ?, ?)`
  ).run("c-share", a2Seq, f.at(DAY, 2.02));

  const share = f.getConversationShareSummary("c-share");
  assert.ok(share);
  assert.equal(share.title, "Offline cycling map");
  assert.equal(share.agentName, "Claude Code");
  assert.equal(share.adapter, "claude-agent-acp");
  assert.equal(share.model, "Claude Sonnet 4.5");
  assert.equal(share.source, "llm");
  assert.equal(share.tokens, 5000);
  assert.equal(share.seconds, 75);
  assert.equal(share.turns, 3);
  assert.equal(share.files, 2);
  assert.equal(share.topics.length, 3);
  assert.equal(share.topics[0].title, "GPX parser");
  assert.equal(share.topics[0].status, "done");
  assert.equal(share.topics[1].title, "Elevation chart");
  assert.equal(share.topics[1].status, "open");
  assert.match(share.topics[2].title, /hairpin/i);

  // Fallback duration when runMetrics.elapsedMs is absent + model from overrides.
  f.insertConv("c-fallback", { title: "Fallback timer", agentName: "Codex" });
  f.db.prepare(
    `UPDATE conversations SET adapter = 'codex-acp', config_option_overrides = ? WHERE id = 'c-fallback'`
  ).run(JSON.stringify({ model: "gpt-5.4" }));
  f.insertMsg("uf1", "c-fallback", "user", "2026-04-08T01:00:00.000Z", "Quick fix");
  f.db.prepare(
    `INSERT INTO conversation_messages
       (id, conversation_id, role, status, content, created_at, updated_at)
     VALUES ('af1', 'c-fallback', 'assistant', 'done', '[]',
             '2026-04-08T01:00:00.000Z', '2026-04-08T01:02:05.000Z')`
  ).run();
  const fallback = f.getConversationShareSummary("c-fallback");
  assert.ok(fallback);
  assert.equal(fallback.adapter, "codex-acp");
  assert.equal(fallback.model, "gpt-5.4");
  assert.equal(fallback.seconds, 125);
  assert.equal(fallback.tokens, 0);
  assert.equal(fallback.source, "rule");
});
