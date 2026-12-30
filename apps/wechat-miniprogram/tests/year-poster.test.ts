import assert from "node:assert/strict";
import { test } from "node:test";
import { drawPoster, exportPoster, letterPoster, LETTER_LIMIT, quotePicker, wrapQuote } from "../miniprogram/services/yearPoster";
import type { AppSession } from "../miniprogram/services/appSession";
import { posterAssets } from "../miniprogram/services/yearPosterAssets";
import { YEAR_AGENT_IDS } from "../miniprogram/protocol/remote.generated";
import { yearLineup } from "../miniprogram/services/yearAgents";
import { SUMMARY_HEIGHT, type SummaryPoster } from "../miniprogram/services/yearSummary";

test("the letter poster contains only the selected text and year", () => {
  const text = "只选这一句。";
  assert.deepEqual(letterPoster(2026, text), { style: "letter", year: 2026, text });
});

test("the picker starts empty and includes only checked sentences in source order", () => {
  assert.deepEqual(quotePicker().options, []);
  const source = "  第一句！\nprivate-letter。她说「好了！」\n第一句！";
  const picker = quotePicker(source, ["她说「好了！」", "第一句！"]);
  assert.equal(picker.count, 2);
  assert.equal(picker.text, "第一句！ 她说「好了！」");
  assert.equal(picker.options.length, 3);
  assert.doesNotMatch(JSON.stringify(letterPoster(2026, picker.text)), /private/);
  assert.equal(quotePicker("改过的句子", ["第一句！"]).count, 0);
});

test("empty and oversized selections cannot be rendered or silently truncated", () => {
  assert.equal(letterPoster(2026, "  "), null);
  const sentence = "𠮷".repeat(LETTER_LIMIT);
  const picker = quotePicker(sentence, [sentence]);
  assert.equal(picker.length, LETTER_LIMIT);
  assert.equal(letterPoster(2026, picker.text)?.text, sentence);
  assert.equal(letterPoster(2026, sentence + "。"), null);
});

test("poster images use only bundled avatars and a public code with no user fields, and degrade offline", async () => {
  const paths: string[] = [];
  const canvas = { createImage() {
    return {
      onload() {},
      set src(path: string) {
        paths.push(path);
        this.onload();
      }
    };
  } } as unknown as WechatMiniprogram.Canvas;
  const calls: unknown[] = [];
  const session = {
    api: { async downloadFile(options: unknown) {
      calls.push(options);
      return { statusCode: calls.length === 1 ? 200 : 503, tempFilePath: "/tmp/public-code.png" };
    } },
    environment: { httpBaseUrl: "https://example.com" }
  } as unknown as AppSession;
  const letter = letterPoster(2026, "private-copy")!;
  const ready = await posterAssets(canvas, letter, session, undefined, "/assets/agents/openai.png");
  assert.ok(ready.code);
  assert.ok(ready.avatars?.["/assets/agents/openai.png"]);
  assert.deepEqual(paths, ["/assets/agents/openai.png", "/tmp/public-code.png"]);
  assert.deepEqual(calls, [{ url: "https://example.com/v1/wechat/year-review-code", timeout: 4000 }]);
  assert.equal((await posterAssets(canvas, letter, session)).code, undefined);
  assert.equal((await posterAssets(canvas, letter, null)).code, undefined);
  assert.equal(calls.length, 2);
  assert.equal(paths.length, 2);
  const icon = "/assets/agents/claude.png";
  const byline = await posterAssets(canvas, letter, null, undefined, icon);
  assert.ok(byline.avatars?.[icon]);
  await posterAssets(canvas, letter, null, undefined, "https://example.com/not-an-icon");
  assert.deepEqual(paths, ["/assets/agents/openai.png", "/tmp/public-code.png", icon]);
});

test("quote layout keeps punctuation and mixed text within the printable area", () => {
  const text = "一二三四。\n   五六七八九a𠮷十";
  const lines = wrapQuote(text, 4, line => Array.from(line).length);
  assert.equal(lines.join(""), text.replace(/\s+/g, " "));
  assert.ok(lines.every(line => Array.from(line).length <= 4 && !line.startsWith("。")));
  assert.deepEqual(wrapQuote("    ", 4, line => line.length), []);
  assert.deepEqual(wrapQuote("全剧终，你又续订了。", 6, line => line.length), ["全剧终，", "你又续订了。"]);
});

test("a summary draws the monthly calendar, fits large numbers and exports its full height", async t => {
  const globals = globalThis as unknown as { wx?: unknown };
  const original = globals.wx;
  t.after(() => { globals.wx = original; });
  const poster: SummaryPoster = {
    style: "summary", year: 2024, through: "12.31", word: "拓", phrase: "你把一个人的草稿，变成了大家的工具。", text: "",
    days: 366, months: [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31],
    conversations: 200, messages: 48000, longestStreak: 366, partners: 7, peakCount: 12345, earlyDays: 100
  };
  const labels: string[] = [];
  const images: string[] = [];
  const ctx = new Proxy({
    font: "",
    measureText(text: string) { return { width: text.length * Number(this.font.match(/(\d+)px/)?.[1]) }; },
    fillText(text: string, x: number, y: number) {
      assert.ok(x >= 0 && x < 1080 && y >= 0 && y < SUMMARY_HEIGHT);
      if (text === poster.phrase) {
        assert.ok(y > 400 && y < 535);
        assert.ok(x + this.measureText(text).width <= 1012);
      }
      labels.push(text);
    },
    drawImage(image: { src: string }) { images.push(image.src); },
    createLinearGradient: () => ({ addColorStop() {} })
  }, { get(target, key) { return Reflect.get(target, key) ?? (() => {}); } });
  const canvas = {
    getContext: () => ctx,
    createImage: () => ({
      path: "", onload() {},
      get src() { return this.path; },
      set src(path: string) { this.path = path; this.onload(); }
    })
  } as unknown as WechatMiniprogram.Canvas;
  const assets = await posterAssets(canvas, poster, null);
  assert.ok(assets.landscape && assets.metrics);
  const credit = { model: "private-model", agent: "private-agent" };
  drawPoster(canvas, poster, credit, assets);
  assert.equal(images[0], "/assets/year-review/night.jpg");
  assert.equal(images.filter(src => src === "/assets/year-review/metrics.png").length, 7);
  assert.ok(labels.includes("48,000") && labels.includes("12,345"));
  assert.ok(labels.includes("拓") && labels.includes("一个字总结我这一年") && labels.includes("AI 题字") && labels.includes("AI 搭档"));
  assert.ok(labels.includes(poster.phrase));
  assert.match(labels.join(""), /统计未归档会话/);
  assert.ok(labels.includes("微信搜一搜 · FreeBuddy"));
  assert.doesNotMatch(labels.join(""), /private-/);
  labels.length = 0;
  drawPoster(canvas, { ...poster, partners: 0, word: "", text: "新署名" }, credit);
  assert.ok(labels.includes("新署名") && labels.includes("活跃月份"));
  assert.doesNotMatch(labels.join(""), /AI 题字|拓|AI 搭档/);
  assert.ok(!labels.includes(poster.phrase));
  labels.length = 0;
  drawPoster(canvas, { ...poster, phrase: "" }, credit);
  assert.ok(labels.includes("拓") && labels.includes("我在 FreeBuddy 的这一年"));
  assert.ok(!labels.includes(poster.phrase));
  assert.equal(canvas.width, 1080);
  assert.equal(canvas.height, 2100);
  globals.wx = { canvasToTempFilePath(options: WechatMiniprogram.CanvasToTempFilePathOption) {
    assert.equal(options.height, 2100);
    assert.equal(options.destHeight, 2100);
    assert.equal(options.destWidth, 1080);
    options.success?.({ tempFilePath: "summary.png", errMsg: "ok" });
  } };
  assert.equal(await exportPoster(canvas), "summary.png");
});

test("both poster footers clip the square code to a circle with room for the WeChat mark", () => {
  const code = {} as WechatMiniprogram.Image;
  const summary: SummaryPoster = {
    style: "summary", year: 2026, through: "12.29", word: "", phrase: "", text: "",
    days: 1, months: [1], conversations: 1, messages: 1, longestStreak: 1, partners: 1, peakCount: 1, earlyDays: 0
  };
  for (const poster of [summary, letterPoster(2026, "年度来信。")!]) {
    let radius = 0;
    let center: number[] = [];
    let clipped = false;
    let drawn = false;
    const ctx = new Proxy({
      measureText: () => ({ width: 20 }),
      createLinearGradient: () => ({ addColorStop() {} }),
      arc(x: number, y: number, r: number) { center = [x, y]; radius = r; },
      clip() { clipped = true; },
      restore() { clipped = false; },
      drawImage(image: unknown, x: number, y: number, w: number, h: number) {
        assert.equal(image, code);
        assert.ok(clipped);
        assert.deepEqual(center, [x + w / 2, y + h / 2]);
        assert.equal(w, poster.style === "summary" ? 140 : 152);
        assert.equal(h, w);
        assert.ok(radius >= w / 2 + 6 && radius < Math.hypot(w, h) / 2);
        drawn = true;
      }
    }, { get(target, key) { return Reflect.get(target, key) ?? (() => {}); } });
    const canvas = { getContext: () => ctx } as unknown as WechatMiniprogram.Canvas;
    drawPoster(canvas, poster, { model: "", agent: "" }, { code });
    assert.ok(drawn && !clipped);
  }
});

test("the Agent poster uses bundled icons, handles missing images, ties and unidentified models", async () => {
  const lineup = yearLineup({
    agents: YEAR_AGENT_IDS.map(id => ({ id, months: [10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] })),
    sharedConversations: 8, identifiedTurns: 60,
    favoriteModel: { names: ["Gemini 3.8 Flash", "GLM-5.2"], turns: 30 }
  });
  assert.equal(lineup.leaders.length, YEAR_AGENT_IDS.length);
  assert.equal(lineup.badge, "AI 收藏家");
  assert.equal(lineup.pair, null);
  const poster: SummaryPoster = {
    style: "summary", year: 2026, through: "12.28", word: "拓", phrase: "把想法变成了作品。", text: "",
    days: 26, months: [26, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], conversations: 16, messages: 260,
    longestStreak: 17, partners: 16, peakCount: 28, earlyDays: 3, lineup
  };
  const paths: string[] = [];
  const labels: string[] = [];
  const images: string[] = [];
  const ctx = new Proxy({
    measureText: (text: string) => ({ width: text.length * 27 }),
    fillText: (text: string) => labels.push(text),
    drawImage: (image: { path: string }) => images.push(image.path),
    createLinearGradient: () => ({ addColorStop() {} })
  }, { get(target, key) { return Reflect.get(target, key) ?? (() => {}); } });
  const canvas = {
    getContext: () => ctx,
    createImage: () => ({
      path: "", onload() {}, onerror() {},
      set src(path: string) {
        this.path = path;
        paths.push(path);
        if (path.endsWith("codex.png")) this.onerror();
        else this.onload();
      }
    })
  } as unknown as WechatMiniprogram.Canvas;
  const assets = await posterAssets(canvas, poster, null);
  assert.ok(paths.every(path => path.startsWith("/assets/")));
  assert.equal(new Set(paths).size, paths.length);
  drawPoster(canvas, poster, { model: "", agent: "" }, assets);
  assert.ok(images.includes("/assets/agents/antigravity.png") && images.includes("/assets/agents/gemini.png"));
  assert.ok(labels.includes("CO") && labels.includes("我的 AI 阵容"));
  assert.ok(labels.includes("16 位并列第一") && labels.includes("2 款并列第一"));
  assert.ok(labels.includes("多 AI 协作") && labels.includes("主力 Agent") && labels.includes("常用模型"));
  assert.ok(labels.includes("拓") && labels.includes(poster.phrase) && labels.includes("我在 FreeBuddy 的这一年"));
  labels.length = 0;
  const single = yearLineup({ agents: [{ id: "codex", months: poster.months }], sharedConversations: 0, identifiedTurns: 0 });
  drawPoster(canvas, { ...poster, lineup: single }, { model: "", agent: "" });
  assert.ok(labels.includes("Codex") && labels.includes("完成轮次"));
  assert.ok(!labels.includes("常用模型") && !labels.includes("多 AI 协作"));
  assert.ok(labels.includes("活跃月份"));
});

test("letter excerpts fit the paper and export full-resolution PNGs", async t => {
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
  const poster = letterPoster(2026, "海".repeat(80))!;
  drawPoster(canvas, poster, { model: "  ", agent: "" });
  assert.ok(!labels.some(text => /模型 |Agent /.test(text)));
  assert.ok(baselines.length > 1);
  assert.ok(baselines.every(y => y < 1060));
  assert.equal(canvas.width, 1080);
  assert.equal(canvas.height, 1440);
  assert.ok(labels.includes("FreeBuddy"));
  assert.ok(labels.join("").includes(poster.text));
  for (const [model, agent] of [[" Sample ", ""], ["", "Buddy"], ["Sample", "Buddy"]]) {
    labels.length = 0;
    drawPoster(canvas, poster, { model, agent });
    assert.ok(labels.includes([agent, model.trim()].filter(Boolean).join(" · ")));
  }
  labels.length = 0;
  drawPoster(canvas, poster, { model: "模".repeat(48), agent: "管".repeat(48) });
  const line = labels.find(label => label.startsWith("管"))!;
  assert.match(line, /管… · 模+…$/);
  assert.ok(line.length * 30 <= 542);
  globals.wx = { canvasToTempFilePath(options: WechatMiniprogram.CanvasToTempFilePathOption) {
    assert.equal(options.canvas, canvas);
    assert.equal(options.fileType, "png");
    assert.equal(options.destWidth, 1080);
    assert.equal(options.destHeight, 1440);
    options.success?.({ tempFilePath: "preview.png", errMsg: "ok" });
  } };
  assert.equal(await exportPoster(canvas), "preview.png");
});

test("500 selected characters expand the paper, keep the writer and code below the text, and export at the preview height", async t => {
  const globals = globalThis as unknown as { wx?: unknown };
  const original = globals.wx;
  t.after(() => { globals.wx = original; });
  const lines: { value: string; x: number; y: number; width: number }[] = [];
  const images: { image: unknown; x: number; y: number; w: number; h: number }[] = [];
  const ctx = new Proxy({
    font: "",
    measureText(text: string) {
      const units = Array.from(text).reduce((sum, c) => sum + (c.charCodeAt(0) < 128 ? 0.55 : 1), 0);
      return { width: units * Number(this.font.match(/(\d+)px/)?.[1]) };
    },
    fillText(value: string, x: number, y: number) { lines.push({ value, x, y, width: this.measureText(value).width }); },
    drawImage(image: unknown, x: number, y: number, w: number, h: number) { images.push({ image, x, y, w, h }); },
    createLinearGradient: () => ({ addColorStop() {} })
  }, { get(target, key) { return Reflect.get(target, key) ?? (() => {}); } });
  const canvas = { getContext: () => ctx } as unknown as WechatMiniprogram.Canvas;
  const avatar = "/assets/agents/openai.png";
  const portrait = {} as WechatMiniprogram.Image;
  const code = {} as WechatMiniprogram.Image;
  const assets = { avatars: { [avatar]: portrait }, code };
  const poster = letterPoster(2026, "岁".repeat(500))!;
  drawPoster(canvas, poster, { model: "Model A", agent: "Codex", avatar }, assets);
  assert.equal(canvas.width, 1080);
  assert.ok(canvas.height > 1440 && canvas.height < 4000);
  const body = lines.filter(line => line.value.startsWith("岁"));
  assert.equal(body.map(item => item.value).join(""), poster.text);
  const brand = lines.find(line => line.value === "FreeBuddy")!;
  const writer = lines.find(line => line.value === "Codex · Model A")!;
  assert.equal(writer.y, brand.y);
  assert.deepEqual(images.map(item => item.image), [portrait, code]);
  assert.ok(images[0].y > body[body.length - 1].y);
  assert.ok(brand.x + brand.width < images[0].x);
  assert.ok(images[0].y < brand.y && images[0].y + images[0].h > brand.y);
  assert.ok(images[0].x + images[0].w < writer.x);
  assert.ok(writer.x + writer.width < images[1].x);
  assert.ok(images[1].y + images[1].h < canvas.height);
  globals.wx = { canvasToTempFilePath(options: WechatMiniprogram.CanvasToTempFilePathOption) {
    assert.equal(options.destHeight, canvas.height);
    assert.equal(options.height, canvas.height);
    options.success?.({ tempFilePath: "letter.png", errMsg: "ok" });
  } };
  assert.equal(await exportPoster(canvas), "letter.png");
  images.length = 0;
  lines.length = 0;
  drawPoster(canvas, { ...poster, text: "短句。" }, { agent: "管".repeat(48), model: "模".repeat(48), avatar }, assets);
  const long = lines.find(line => line.value.startsWith("管"))!;
  assert.match(long.value, /管… · 模+…$/);
  assert.equal(long.y, lines.find(line => line.value === "FreeBuddy")!.y);
  assert.ok(long.x + long.width < images[1].x);
  images.length = 0;
  drawPoster(canvas, { ...poster, text: "短句。" }, { agent: "", model: "", avatar }, assets);
  assert.equal(canvas.height, 1440);
  assert.deepEqual(images.map(item => item.image), [code]);
});
