import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import Database from "better-sqlite3";
import { runAsCaller } from "../../dist-electron/cli/callerContext.js";
import { migrate, setDbForTest } from "../../dist-electron/cli/db.js";
import { createUser } from "../../dist-electron/cli/users.js";
import { AdminDispatcher } from "../../dist-electron/remote/adminDispatcher.js";
import { SnapshotService } from "../../dist-electron/remote/snapshotService.js";
import { readYearSummary } from "../../dist-electron/remote/yearSummary.js";

const schema = name => JSON.parse(readFileSync(`protocol/remote/v1/${name}.schema.json`, "utf8"));
const validator = new Ajv2020({ strict: false }).addSchema(schema("common"));
const conversations = schema("methods/conversation");
validator.addSchema(conversations);
const validResult = validator.compile({ $ref: conversations.$id + "#/$defs/conversation.yearSummary.result" });
const params = { year: 2026, asOf: "2026-12-28T12:00:00.000Z", timeZone: "Asia/Shanghai" };

function store(t) {
  const db = new Database(":memory:");
  migrate(db);
  setDbForTest(db);
  t.after(() => { setDbForTest(null); db.close(); });
  const { user } = createUser({ username: "owner", password: "password123", isOwner: true });
  const insertChat = db.prepare(`INSERT INTO conversations
    (id, title, agent_id, agent_name, adapter, archived, created_at, updated_at, owner_id)
    VALUES (?, 'private title', 'cli-codex-acp', 'private alias', 'codex', ?, ?, ?, ?)`);
  const insertMessage = db.prepare(`INSERT INTO conversation_messages
    (id, conversation_id, role, status, content, agent_id, created_at, updated_at, task_id, adapter)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let seq = 0;
  const dispatcher = new AdminDispatcher("host", new SnapshotService(() => { throw new Error("must not page snapshots"); }));
  return {
    chat(id, at = params.asOf, archived = 0) { insertChat.run(id, archived, at, at, user.id); },
    add(id, at, role = "user", agent = null, text = "private text", { task = null, status = "done", adapter = null } = {}) {
      insertMessage.run("msg" + ++seq, id, role, status, text, agent, at, at, task, adapter);
    },
    task(id, agent) {
      db.prepare(`INSERT INTO cli_tasks (id, agent_id, agent_name, adapter, status, prompt, created_at, updated_at)
        VALUES (?, ?, 'private alias', 'private adapter', 'done', 'private prompt', ?, ?)`).run(id, agent, params.asOf, params.asOf);
    },
    async request(extra = {}) {
      const response = await dispatcher.dispatch({
        v: 1, type: "rpc.request", id: "annual", hostId: "host", sentAt: params.asOf,
        payload: { method: "conversation.yearSummary", params: { ...params, ...extra } }
      });
      return response.payload;
    }
  };
}

test("yearSummary counts the full year beyond 1,000 recent chats and 240 messages in an active chat", async t => {
  const { chat, add, request } = store(t);
  const first = "2025-12-31T16:00:00.000Z"; // midnight on Jan 1 on the phone
  chat("old", first);
  add("old", "2025-12-31T15:59:59.999Z");
  add("old", first);
  add("old", first, "assistant");
  chat("long");
  for (let month = 1; month <= 12; month++) {
    add("long", `2026-${String(month).padStart(2, "0")}-02T02:00:00.000Z`);
  }
  for (let i = 0; i < 300; i++) add("long", params.asOf);
  for (let i = 0; i < 1001; i++) {
    chat("recent" + i);
    add("recent" + i, params.asOf);
  }
  add("long", "2026-12-28T12:00:00.001Z"); // after the requested snapshot
  add("long", params.asOf, "system");
  chat("archived", first, 1);
  add("archived", first);
  const response = await request();
  assert.equal(response.ok, true);
  assert.ok(validResult(response.result), JSON.stringify(validResult.errors));
  assert.deepEqual(response.result, {
    conversations: 1003, messages: 1314, days: 14, months: [2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2],
    longestStreak: 2, earlyDays: 1, peakCount: 1301, partners: 1
  });
  assert.equal((await runAsCaller("other", () => readYearSummary(params))).messages, 0);
});

test("previous years use local dates, not chat update time, across leap day and daylight saving", async t => {
  const { chat, add, request } = store(t);
  chat("a");
  chat("b");
  for (const at of [
    "2024-01-01T04:59:59.999Z", "2024-01-01T05:00:00.000Z",
    "2024-02-29T04:59:00.000Z", "2024-02-29T06:00:00.000Z", "2024-03-01T11:00:00.000Z",
    "2024-03-09T11:00:00.000Z", "2024-03-10T10:00:00.000Z", "2024-03-11T10:00:00.000Z",
    "2024-03-12T10:00:00.000Z", "2025-01-01T04:59:59.999Z", "2025-01-01T05:00:00.000Z"
  ]) add("a", at);
  add("b", "2024-02-29T07:00:00.000Z");
  add("a", "2025-01-01T05:00:00.000Z", "assistant");
  const { result } = await request({ year: 2024, timeZone: "America/New_York" });
  assert.deepEqual(result, {
    conversations: 2, messages: 10, days: 9, months: [1, 2, 5, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    longestStreak: 4, earlyDays: 2, peakCount: 2, partners: 0
  });
});

test("partners require an identifiable visible reply and a user message in the same year and chat", async t => {
  const { chat, add, request } = store(t);
  chat("a");
  chat("b");
  add("a", params.asOf);
  for (const id of ["cli-codex-acp", "cli-codex-alt", "cli-claude-agent-acp", "cli-agy-acp",
    "cli-kimi-acp", "cli-qoder-acp", "cli-butlerbuddy", "unrecognized"]) add("a", params.asOf, "assistant", id);
  add("a", params.asOf, "assistant", "cli-pi", "  ");
  add("a", params.asOf, "assistant", "cli-deepseek", '[{"kind":"tool","content":"private"}]');
  add("b", params.asOf, "assistant", "cli-opencode");
  assert.equal((await request({ timeZone: "+08:00" })).result.partners, 6);
});

test("yearSummary rejects invalid parameters and empty data returns twelve zeroes", async t => {
  const { request } = store(t);
  for (const extra of [{ year: 1999 }, { year: 2026.5 }, { year: "2026" }, { timeZone: "invalid" },
    { timeZone: "" }, { asOf: "2026-12-01" }, { owner: "another" }]) {
    assert.equal((await request(extra)).error.code, "invalid_request");
  }
  assert.deepEqual((await request()).result, {
    conversations: 0, messages: 0, days: 0, months: Array(12).fill(0),
    longestStreak: 0, earlyDays: 0, peakCount: 0, partners: 0
  });
});


function replyWithModel(currentValue, currentLabel) {
  return JSON.stringify([
    { kind: "text", role: "assistant", content: "private reply" },
    { kind: "config-options", options: [
      { id: "provider", currentValue: "private provider" },
      { id: "model", currentValue, currentLabel, values: [{ id: "unused-model", name: "private account" }] }
    ] }
  ]);
}

test("Agent stats group actual completed tasks, retain month boundaries, and publish only brand aggregates", async t => {
  const { chat, add, request, task } = store(t);
  const first = "2025-12-31T16:00:00.000Z";
  const second = "2026-01-31T16:00:00.000Z";
  for (const id of ["one", "two", "empty", "old"]) chat(id, first, id === "old" ? 1 : 0);
  add("one", first);
  add("one", second);
  add("two", second);
  add("old", first);
  const codex = replyWithModel("private-provider/gpt-5.4", "private alias");
  const gemini = replyWithModel("gemini-3.8-flash");
  add("one", first, "assistant", "cli-codex-acp", codex, { task: "first" });
  add("one", first, "assistant", "cli-codex-acp", codex, { task: "first" });
  add("one", second, "assistant", "cli-agy-acp", gemini, { task: "second" });
  add("one", second, "assistant", "cli-agy-acp", gemini, { task: "third" });
  task("task_author", "cli-claude-agent-acp");
  add("two", second, "assistant", null, replyWithModel("auto", "GPT-5.4"), { task: "task_author" });
  add("two", second, "assistant", "private-alias", "legacy text", { task: "historic", adapter: "claude-agent-acp" });
  // Exclude failed / cancelled / ongoing / out of scope replies, internal AI, and unknown families.
  for (const status of ["killed", "failed", "running"]) {
    add("two", second, "assistant", "cli-pi", gemini, { status, task: status });
  }
  for (const id of ["cli-butlerbuddy", "cli-onboarding-guide"]) {
    add("one", first, "assistant", id, gemini, { task: id, adapter: "codex-acp" });
  }
  add("one", first, "assistant", "private-unknown", codex, { task: "unknown" });
  add("one", "2025-12-31T15:59:59.999Z", "assistant", "cli-cursor", codex, { task: "prior" });
  add("one", "2026-12-28T12:00:00.001Z", "assistant", "cli-cursor", codex, { task: "new" });
  for (const id of ["empty", "old"]) add(id, first, "assistant", "cli-opencode", codex, { task: id });

  const { result } = await request();
  assert.ok(validResult(result), JSON.stringify(validResult.errors));
  assert.doesNotMatch(JSON.stringify(result), /private|unused|task_author|agent_id|cli-/);
  assert.equal(result.messages, 3);
  const { agents, ...summary } = result.agentStats;
  assert.deepEqual(Object.fromEntries(agents.map(a => [a.id, a.months])), {
    codex: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    antigravity: [0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    claude: [0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  });
  assert.deepEqual(summary, {
    sharedConversations: 1,
    identifiedTurns: 3,
    favoriteModel: { names: ["Gemini 3.8 Flash"], turns: 2 },
    favoritePair: { id: "antigravity", model: "Gemini 3.8 Flash", turns: 2 }
  });
  assert.equal((await runAsCaller("another", () => readYearSummary(params))).agentStats, undefined);
});

test("monthly and yearly rankings preserve ties, and model-less history never invents a winner", async t => {
  const { chat, add, request } = store(t);
  chat("a");
  add("a", params.asOf);
  for (const [i, value] of ["default", "private-model-name", "unknown", ""].entries()) {
    add("a", params.asOf, "assistant", "cli-codex", replyWithModel(value), { task: "legacy-" + i });
  }
  add("a", params.asOf, "assistant", "cli-codex", "not-json", { task: "malformed" });
  let stats = (await request()).result.agentStats;
  assert.equal(stats.agents[0].months[11], 5);
  assert.equal(stats.identifiedTurns, 0);
  assert.equal(stats.favoriteModel, undefined);
  assert.equal(stats.favoritePair, undefined);
  for (const [i, model] of ["gpt-5.4", "GPT-5.4[effort=high]", "claude-opus-4-6", "Claude Opus 4.6"].entries()) {
    add("a", params.asOf, "assistant", "cli-qoder", replyWithModel(model), { task: String(i) });
  }
  add("a", params.asOf, "assistant", "cli-qoder", replyWithModel("auto"), { task: "fifth" });
  stats = (await request()).result.agentStats;
  assert.deepEqual(stats.agents.map(a => a.months[11]), [5, 5]);
  assert.equal(stats.identifiedTurns, 4);
  assert.deepEqual(stats.favoriteModel, { names: ["Claude Opus 4.6", "GPT-5.4"], turns: 2 });
  assert.equal(stats.favoritePair, undefined);
});
