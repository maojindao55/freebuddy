import assert from "node:assert/strict";
import { test } from "node:test";
import { drawPoster, exportPoster, makePoster, quotePicker, wrapQuote } from "../miniprogram/services/yearPoster";

const sample = {
  ready: true, name: "续集总导演", joke: "你又续订了一季。", days: 23, messages: 435, conversations: 56,
  phrase: "private-command", chat: "private-chat", topics: ["private-project"], letter: "private-letter"
};

test("poster data is allowlisted and the letter never inherits a report or chat", () => {
  const text = "只选这一句。";
  assert.equal(makePoster("roast", 2026, null, text), null);
  assert.equal(makePoster("roast", 2026, { ...sample, ready: false }, text), null);
  assert.deepEqual(makePoster("roast", 2026, sample, text), {
    style: "roast", year: 2026, name: sample.name, text, days: 23, messages: 435, conversations: 56
  });
  const letter = makePoster("letter", 2026, sample, text);
  assert.deepEqual(letter, makePoster("letter", 2026, null, text));
  assert.doesNotMatch(JSON.stringify(letter), /private|续订|总导演/);
});

test("the picker starts empty and includes only checked sentences in source order", () => {
  const roast = quotePicker("roast", sample);
  assert.equal(roast.count, 0);
  assert.equal(roast.text, "");
  assert.ok(roast.options.some(item => item.text === sample.joke));
  assert.doesNotMatch(JSON.stringify(roast), /private/);
  const source = "  第一句！\nprivate-letter。她说「好了！」\n第一句！";
  const picker = quotePicker("letter", sample, source, ["她说「好了！」", "第一句！"]);
  assert.equal(picker.count, 2);
  assert.equal(picker.text, "第一句！ 她说「好了！」");
  assert.equal(picker.options.filter(item => !item.example).length, 3);
  const poster = makePoster("letter", 2026, sample, picker.text);
  assert.doesNotMatch(JSON.stringify(poster), /private|续订|总导演|愿下一年/);
  assert.equal(quotePicker("letter", null, "改过的句子", ["第一句！"]).count, 0);
});

test("empty and oversized selections cannot be rendered or silently truncated", () => {
  for (const style of ["letter", "roast"] as const) {
    assert.equal(makePoster(style, 2026, sample, "  "), null);
    const sentence = "𠮷".repeat(80);
    const picker = quotePicker(style, sample, sentence, [sentence]);
    assert.equal(picker.length, 80);
    assert.equal(makePoster(style, 2026, sample, picker.text)?.text, sentence);
    assert.equal(makePoster(style, 2026, sample, sentence + "。"), null);
  }
});

test("quote layout keeps punctuation and mixed text within the printable area", () => {
  const text = "一二三四。\n   五六七八九a𠮷十";
  const lines = wrapQuote(text, 4, line => Array.from(line).length);
  assert.equal(lines.join(""), text.replace(/\s+/g, " "));
  assert.ok(lines.every(line => Array.from(line).length <= 4 && !line.startsWith("。")));
  assert.deepEqual(wrapQuote("    ", 4, line => line.length), []);
  assert.deepEqual(wrapQuote("全剧终，你又续订了。", 6, line => line.length), ["全剧终，", "你又续订了。"]);
});

test("both styles render long text and export full-resolution PNGs", async t => {
  const globals = globalThis as unknown as { wx?: unknown };
  const original = globals.wx;
  t.after(() => { globals.wx = original; });
  const labels: string[] = [];
  const baselines: number[] = [];
  const ctx = new Proxy({
    font: "",
    measureText(text: string) { return { width: text.length * parseFloat(this.font) }; },
    fillText(text: string, _x: number, y: number) {
      if (text.startsWith("海")) baselines.push(y);
      labels.push(text);
    },
    createLinearGradient: () => ({ addColorStop() {} })
  }, { get(target, key) { return Reflect.get(target, key) ?? (() => {}); } });
  const canvas = { getContext: () => ctx } as unknown as WechatMiniprogram.Canvas;
  for (const style of ["roast", "letter"] as const) {
    labels.length = 0;
    baselines.length = 0;
    const poster = makePoster(style, 2026, sample, "海".repeat(80))!;
    drawPoster(canvas, poster, { model: "  ", agent: "" });
    assert.ok(!labels.some(text => /模型 |Agent /.test(text)));
    assert.ok(baselines.length > 1);
    assert.ok(baselines.every(y => y < (style === "roast" ? 925 : 1060)));
    assert.equal(canvas.width, 1080);
    assert.equal(canvas.height, 1440);
    assert.ok(labels.includes("FreeBuddy"));
    assert.ok(labels.join("").includes(poster.text));
    assert.equal(labels.includes(sample.name), style === "roast");
    for (const [model, agent, expected] of [
      [" Sample ", "", "模型 Sample"], ["", "Buddy", "Agent Buddy"],
      ["Sample", "Buddy", "模型 Sample  ·  Agent Buddy"]
    ]) {
      labels.length = 0;
      drawPoster(canvas, poster, { model, agent });
      assert.ok(labels.includes(expected));
    }
    labels.length = 0;
    drawPoster(canvas, poster, { model: "模".repeat(48), agent: "管".repeat(48) });
    const line = labels.find(label => label.startsWith("模型 "))!;
    assert.match(line, /模…  ·  Agent 管+…$/);
    assert.ok(line.length * 25 <= (style === "letter" ? 840 : 900));
  }
  globals.wx = { canvasToTempFilePath(options: WechatMiniprogram.CanvasToTempFilePathOption) {
    assert.equal(options.canvas, canvas);
    assert.equal(options.fileType, "png");
    assert.equal(options.destWidth, 1080);
    assert.equal(options.destHeight, 1440);
    options.success?.({ tempFilePath: "preview.png", errMsg: "ok" });
  } };
  assert.equal(await exportPoster(canvas), "preview.png");
});
