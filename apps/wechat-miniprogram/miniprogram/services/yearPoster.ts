import type { YearReview } from "./yearReview";

export const POSTER_WIDTH = 1080;
export const POSTER_HEIGHT = 1440;
export const QUOTE_LIMIT = 80;

type ReviewSample = Pick<YearReview, "ready" | "name" | "joke" | "days" | "messages" | "conversations">;
export type YearPoster = {
  year: number;
  text: string;
} & ({ style: "letter" } | { style: "roast"; name: string; days: number; messages: number; conversations: number });

function sentences(source: string) {
  const parts = source.match(/[^。！？!?\r\n]+[。！？!?]*[」』”）】]*/g) ?? [];
  return parts.map(part => part.trim()).filter(Boolean);
}

export function quotePicker(style: YearPoster["style"], report: ReviewSample | null, draft = "", selected: string[] = []) {
  const suggestions = style === "letter" ? [
    "有些答案，是在走了很远之后，回头看才发现，原来自己早就选好了。",
    "你不必把每一天都过成一份成绩单。",
    "愿下一年，仍有时间听听自己。"
  ] : report?.ready ? [`陪你聊了 ${report.days} 天，AI 终于忍不住了。`, ...sentences(report.joke)] : [];
  const custom = new Set(sentences(draft));
  const options = Array.from(new Set([...custom, ...suggestions]), text => ({
    text, checked: selected.includes(text), example: style === "letter" && !custom.has(text)
  }));
  const chosen = options.filter(item => item.checked);
  const text = chosen.map(item => item.text).join(" ");
  return { draft, options, text, count: chosen.length, length: Array.from(text).length };
}

export function makePoster(style: YearPoster["style"], year: number, report: ReviewSample | null, text: string): YearPoster | null {
  if (!text.trim() || Array.from(text).length > QUOTE_LIMIT) return null;
  if (style === "letter") return { style, year, text };
  if (!report?.ready) return null;
  const { name, days, messages, conversations } = report;
  return { style, year, name, text, days, messages, conversations };
}

type Context = WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D;

export function wrapQuote(text: string, width: number, measure: (line: string) => number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const ch of text.trim().replace(/\s+/g, " ")) {
    if (row && measure(row + ch) > width) {
      const last = Array.from(row).pop()!;
      const move = /[，。？！、；：」』”）》…,.!?]/.test(ch) || /[「『“（《]/.test(last);
      const candidate = move ? row.slice(0, -last.length) : row;
      const clause = candidate.match(/^.*(?:[，。？！；：]|(?=[「『“（《]))/)?.[0];
      const line = clause && measure(clause) >= width * 0.6 ? clause : candidate;
      rows.push(line);
      row = row.slice(line.length);
    }
    row += ch;
  }
  if (row) rows.push(row);
  return rows;
}

function label(ctx: Context, value: string, x: number, y: number, font: string, color: string) {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.fillText(value, x, y);
}

function circle(ctx: Context, x: number, y: number, radius: number, color: string) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

function quote(ctx: Context, text: string, letter: boolean) {
  const font = letter ? '"Songti SC", STSong, serif' : 'sans-serif';
  const maxWidth = letter ? 840 : 900;
  const space = letter ? 580 : 370;
  let size = letter ? 61 : 55;
  let rows: string[];
  do {
    ctx.font = `${size}px ${font}`;
    rows = wrapQuote(text, maxWidth, row => ctx.measureText(row).width);
    if (rows.length * size * 1.5 <= space) break;
    size -= 2;
  } while (size >= 29);
  if (!rows.length) return;
  const line = Math.min(space / rows.length, size * 1.65);
  const first = (letter ? 464 : 554) + (space - rows.length * line) / 2;
  ctx.fillStyle = letter ? "#422f25" : "#fafbea";
  rows.forEach((row, index) => {
    const y = first + index * line;
    ctx.fillText(row.trim(), letter ? 120 : 90, y);
    if (letter) {
      ctx.fillStyle = "#deceb4";
      ctx.fillRect(120, y + 22, maxWidth, 2);
      ctx.fillStyle = "#422f25";
    }
  });
}

function roast(ctx: Context, poster: YearPoster & { style: "roast" }) {
  const ink = "#151535";
  const lime = "#dfff68";
  const violet = "#aea1ff";
  ctx.fillStyle = ink;
  ctx.fillRect(0, 0, POSTER_WIDTH, POSTER_HEIGHT);
  ctx.fillStyle = lime;
  ctx.fillRect(0, 0, POSTER_WIDTH, 425);
  label(ctx, `我的 ${poster.year}  /  AI 年终总结`, 84, 108, "bold 46px sans-serif", ink);
  label(ctx, "这一年，AI 眼里的我是", 84, 215, "40px sans-serif", ink);
  label(ctx, poster.name, 76, 361, "bold 116px sans-serif", ink);

  ctx.save();
  ctx.translate(890, 220);
  ctx.rotate(0.23);
  ctx.beginPath();
  for (let i = 0; i < 32; i++) {
    const r = i % 2 ? 135 : 177;
    const theta = Math.PI * i / 16;
    ctx.lineTo(Math.cos(theta) * r, Math.sin(theta) * r);
  }
  ctx.closePath();
  ctx.fillStyle = violet;
  ctx.fill();
  ctx.strokeStyle = ink;
  ctx.lineWidth = 7;
  ctx.stroke();
  ctx.lineWidth = 16;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(-65, -50);
  ctx.lineTo(-34, -24);
  ctx.lineTo(-65, 2);
  ctx.moveTo(-20, 10);
  ctx.lineTo(19, 10);
  ctx.stroke();
  circle(ctx, 60, -27, 15, ink);
  ctx.beginPath();
  ctx.arc(0, 0, 79, 0.21 * Math.PI, 0.79 * Math.PI);
  ctx.stroke();
  ctx.restore();

  quote(ctx, poster.text, false);
  ctx.fillStyle = violet;
  ctx.fillRect(90, 925, 900, 3);
  [poster.days, poster.conversations, poster.messages].forEach((value, i) => {
    const x = 90 + 302 * i;
    label(ctx, String(value), x, 1056, "bold 82px sans-serif", lime);
    label(ctx, ["活跃天数", "会话数", "用户消息"][i], x, 1116, "34px sans-serif", violet);
  });
  label(ctx, "* 本地生成 · 仅统计本次读取的会话", 90, 1190, "26px sans-serif", violet);
}

function letter(ctx: Context, poster: YearPoster) {
  const paper = "#fff7e8";
  const red = "#a44930";
  const bg = ctx.createLinearGradient(0, 0, 1080, 1440);
  bg.addColorStop(0, "#f0c8a1");
  bg.addColorStop(1, "#c96e48");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, POSTER_WIDTH, POSTER_HEIGHT);
  ctx.fillStyle = paper;
  ctx.fillRect(48, 48, 984, 1344);
  label(ctx, "AI 年终来信  /  A LETTER TO MYSELF", 120, 164, "bold 29px serif", red);
  label(ctx, `写给 ${poster.year} 年的我`, 112, 286, 'bold 72px "Songti SC", STSong, serif', "#422f25");

  ctx.save();
  ctx.translate(865, 229);
  ctx.rotate(0.13);
  ctx.fillStyle = "#e6be98";
  ctx.fillRect(-97, -120, 194, 240);
  for (let i = -108; i < 120; i += 24) {
    circle(ctx, -97, i, 6, paper);
    circle(ctx, 97, i, 6, paper);
  }
  for (let i = -84; i < 96; i += 24) {
    circle(ctx, i, -120, 6, paper);
    circle(ctx, i, 120, 6, paper);
  }
  ctx.fillStyle = "#ffe5b8";
  ctx.fillRect(-78, -102, 156, 204);
  circle(ctx, 13, -35, 39, "#e77847");
  ctx.fillStyle = "#88513e";
  ctx.beginPath();
  ctx.moveTo(-78, -18);
  ctx.quadraticCurveTo(-12, 36, 78, -10);
  ctx.lineTo(78, 102);
  ctx.lineTo(-78, 102);
  ctx.fill();
  label(ctx, String(poster.year), -46, 77, "bold 39px serif", paper);
  ctx.restore();
  quote(ctx, poster.text, true);
  label(ctx, `— ${poster.year} · 年度信笺`, 606, 1116, '38px "Songti SC", STSong, serif', red);
  ctx.fillStyle = "#d8bfa4";
  ctx.fillRect(120, 1202, 840, 2);
}

export type PosterCredit = { model: string; agent: string };

function creditLine(ctx: Context, credit: PosterCredit, width: number) {
  const model = credit.model.trim();
  const agent = credit.agent.trim();
  const parts = [model && `模型 ${model}`, agent && `Agent ${agent}`].filter(Boolean);
  const separator = "  ·  ";
  const available = width - (parts.length === 2 ? ctx.measureText(separator).width : 0);
  return parts.map((part, i) => {
    const other = parts[1 - i];
    const limit = other ? available - Math.min(available / 2, ctx.measureText(other).width) : available;
    if (ctx.measureText(part).width <= limit) return part;
    const chars = Array.from(part);
    while (chars.length && ctx.measureText(chars.join("") + "…").width > limit) chars.pop();
    return chars.join("") + "…";
  }).join(separator);
}

export function drawPoster(canvas: WechatMiniprogram.Canvas, poster: YearPoster, credit: PosterCredit) {
  canvas.width = POSTER_WIDTH;
  canvas.height = POSTER_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (poster.style === "roast") roast(ctx, poster);
  else letter(ctx, poster);
  const isLetter = poster.style === "letter";
  const color = isLetter ? "#88513e" : "#fafbea";
  const x = isLetter ? 120 : 90;
  ctx.font = "25px sans-serif";
  const line = creditLine(ctx, credit, POSTER_WIDTH - 2 * x);
  const baseline = line ? 1294 : 1316;
  if (line) {
    ctx.fillStyle = isLetter ? "#9a7766" : "#a4a2c7";
    ctx.fillText(line, x, 1346);
  }
  label(ctx, "FreeBuddy", x, baseline, "bold 49px sans-serif", color);
  label(ctx, "微信搜一搜 · FreeBuddy", x + 502, baseline - 2, "32px sans-serif", color);
}

export function exportPoster(canvas: WechatMiniprogram.Canvas): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.canvasToTempFilePath({
      canvas, fileType: "png", width: POSTER_WIDTH, height: POSTER_HEIGHT,
      destWidth: POSTER_WIDTH, destHeight: POSTER_HEIGHT,
      success: result => resolve(result.tempFilePath), fail: reject
    });
  });
}
