import assert from "node:assert/strict";
import { test } from "node:test";
import type { ButlerState } from "../miniprogram/services/butlerFlow";
import { letterAgent, letterFromReply, letterPreview, recoverLetterStatus, toggleLetterQuote } from "../miniprogram/services/yearLetter";
import type { TaskSummary } from "../miniprogram/protocol/remote.generated";
import { letterPoster, LETTER_LIMIT } from "../miniprogram/services/yearPoster";

const message = {
  messageId: "answer", conversationId: "letter-chat", runId: "run-letter", role: "assistant",
  content: "亲爱的你，\n**你听见自己的声音了。**\n——你的 AI", createdAt: "2026-12-27T09:00:00Z"
};

function read(content: string) {
  const result = letterFromReply([{ ...message, content }], "letter-chat", "run-letter", "finished");
  assert.ok(result && result !== "incomplete");
  return result;
}

test("only a complete assistant message for the acknowledged letter can be extracted", () => {
  const get = (patch: object) => letterFromReply([{ ...message, ...patch }], "letter-chat", "run-letter", "finished");
  for (const patch of [{ runId: undefined }, { runId: "other" }, { conversationId: "other" },
    { role: "user" }, { role: "system" }, { createdAt: null }, { content: " \n" }]) {
    assert.equal(get(patch), null);
  }
  assert.equal(get({ truncated: true }), "incomplete");
  assert.equal(get({ content: "一些文字\n\nError: private error" }), "incomplete");
  for (const status of ["failed", "running", "stopped"] as const) {
    assert.equal(letterFromReply([message], "letter-chat", "run-letter", status), null);
  }
  const reconnect = (content: string) => letterFromReply([{ ...message, content }], "letter-chat", "run-letter", undefined);
  assert.equal(reconnect("亲爱的你，\n我只写了一半。"), null);
  assert.equal(reconnect("这段话还没写完，我是你的 AI"), null);
  assert.equal(reconnect(message.content), null);
  assert.equal(read(message.content).lines.at(-1), "——你的 AI");
  assert.equal(read("愿你常有好奇心。\n明年见，老朋友").lines.at(-1), "明年见，老朋友");
});

test("a missing live run can only be confirmed by its own completed letter task", async () => {
  const task: TaskSummary = {
    taskId: message.runId, conversationId: message.conversationId, status: "completed",
    title: "写信", updatedAt: message.createdAt
  };
  const recover = (patch: Partial<TaskSummary>) => recoverLetterStatus({
    async listTasks() { return { ok: true, value: { items: [{ ...task, ...patch }], nextCursor: null } }; }
  }, message.conversationId, message.runId);
  assert.equal(await recover({}), "finished");
  assert.equal(await recover({ taskId: "other" }), undefined);
  assert.equal(await recover({ conversationId: "other" }), undefined);
  assert.equal(await recover({ status: "running" }), "running");
  assert.equal(await recover({ status: "failed" }), "failed");
  assert.equal(await recover({ status: "cancelled" }), "stopped");
});

test("a natural opening survives streaming and selection even when a greeting appears later", () => {
  const opening = "二月的那个晚上，你只问了我一句话。";
  const body = opening + "\n\n亲爱的你，\n**我还记得那个问题。**";
  assert.equal(letterPreview(body), body.replace(/\*\*/g, ""));
  const letter = read(body);
  assert.equal(letter.lines[0], opening);
  assert.equal(toggleLetterQuote(letter, 0).text, opening);
  assert.deepEqual(letter.highlights, [2]);
  assert.equal(letterPreview("我先查阅过往记录。\n\n" + opening), opening);
  assert.equal(read("先查找片段。\n\n" + opening).lines[0], opening);
});

test("highlights point to unselected original sentences and work in either reading order", () => {
  const letter = read("我先查阅过往记录。\n\n亲爱的你，\r\n**你好好想过这件事。**我记得你说：“不赶时间！”\n**明年也记得留白**。\n——你的 AI");
  assert.deepEqual(letter.lines, ["亲爱的你，", "你好好想过这件事。", "我记得你说：“不赶时间！”", "明年也记得留白。", "——你的 AI"]);
  assert.deepEqual(letter.highlights, [1, 3]);
  assert.deepEqual(letter.paragraphs.map(p => p.indices), [[0], [1, 2], [3], [4]]);
  assert.equal(letter.text, "");
  assert.equal(letter.count, 0);
  assert.equal(toggleLetterQuote(letter, -1), letter);
  const picked = toggleLetterQuote(toggleLetterQuote(letter, letter.highlights[1]), 2);
  assert.equal(picked.text, "我记得你说：“不赶时间！” 明年也记得留白。");
  assert.equal(picked.count, 2);
  assert.equal(picked.checked[3], true);
  assert.equal(toggleLetterQuote(picked, 3).text, "我记得你说：“不赶时间！”");
  assert.equal(letter.checked[3], false);
});

test("plain replies without suggested quotes remain selectable, including repeated sentences", () => {
  const phrase = "你把第 3.5 版留给了自己。";
  const letter = read(phrase + phrase + "\nKeep going. Take care!");
  assert.deepEqual(letter.lines, [phrase, phrase, "Keep going.", "Take care!"]);
  assert.deepEqual(letter.highlights, [0, 2, 3]);
  assert.deepEqual(toggleLetterQuote(letter, 1).checked, [false, true, false, false]);
  const short = read("谢谢。");
  assert.deepEqual(short.highlights, []);
  assert.equal(toggleLetterQuote(short, 0).text, "谢谢。");
});

test("long passages split at clauses without dropping characters or splitting surrogate pairs", () => {
  const first = "🌱".repeat(44) + "，";
  const last = "你".repeat(LETTER_LIMIT + 4) + "。";
  const letter = read(first + last);
  assert.deepEqual(letter.lines, [first, "你".repeat(LETTER_LIMIT), "你你你你。"]);
  const two = toggleLetterQuote(toggleLetterQuote(letter, 0), 1);
  assert.equal(two.length, 45 + 1 + LETTER_LIMIT);
  assert.equal(letterPoster(2026, two.text), null);
  assert.equal(letterPoster(2026, toggleLetterQuote(two, 0).text)?.text, letter.lines[1]);
});

test("the writer is the selected Butler runtime on this host and only uses a bundled icon", () => {
  const state = {
    hostId: "pc", agentId: "cli-butlerbuddy", agentName: "ButlerBuddy",
    runtime: { key: "claude-agent-acp", options: [{ key: "codex-acp", label: "Codex" },
      { key: "claude-agent-acp", label: "ClaudeCode" }] }
  } as ButlerState;
  assert.deepEqual(letterAgent(state, "pc", "cli-butlerbuddy"), { agent: "ClaudeCode", avatar: "/assets/agents/claude.png" });
  assert.deepEqual(letterAgent(state, "other", "cli-butlerbuddy"), { agent: "", avatar: "" });
  assert.deepEqual(letterAgent(state, "pc", "another-agent"), { agent: "", avatar: "" });
  assert.deepEqual(letterAgent({ ...state, runtime: undefined }, "pc", "cli-butlerbuddy"),
    { agent: "ButlerBuddy", avatar: "/assets/agents/bilibili.png" });
});
