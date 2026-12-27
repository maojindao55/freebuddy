import { circle, label, type Context } from "./yearArt";
import { drawSummary, SUMMARY_HEIGHT, type SummaryAssets, type SummaryPoster } from "./yearSummary";

export const POSTER_WIDTH = 1080;
export const POSTER_HEIGHT = 1440;
const SHORT_EXCERPT_LENGTH = 80;
export const LETTER_LIMIT = 500;
const LETTER_TEXT_HEIGHT = 580;

export type YearPoster = SummaryPoster | { style: "letter"; year: number; text: string };

function sentences(source: string) {
  const parts = source.match(/[^。！？!?\r\n]+[。！？!?]*[」』”）】]*/g) ?? [];
  return parts.map(part => part.trim()).filter(Boolean);
}

export function quotePicker(draft = "", selected: string[] = []) {
  const options = Array.from(new Set(sentences(draft)), text => ({ text, checked: selected.includes(text) }));
  const chosen = options.filter(item => item.checked);
  const text = chosen.map(item => item.text).join(" ");
  return { draft, options, text, count: chosen.length, length: Array.from(text).length };
}

export function letterPoster(year: number, text: string): YearPoster | null {
  if (!text.trim() || Array.from(text).length > LETTER_LIMIT) return null;
  return { style: "letter", year, text };
}

export function wrapQuote(text: string, width: number, measure: (line: string) => number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const ch of text.trim().replace(/\s+/g, " ")) {
    if (row && measure(row + ch) > width) {
      const last = Array.from(row).pop()!;
      const move = /[，。？！、；：」』”）》…,.!?]/.test(ch) || /[「『“（《]/.test(last);
      const candidate = move ? row.slice(0, -last.length) : row;
      const clause = candidate.match(/^.*(?:[，。？！；：]|(?=[「『“（《]))/)?.[0];
      const line = clause && measure(clause) >= width * 0.5 ? clause : candidate;
      rows.push(line);
      row = row.slice(line.length);
    }
    row += ch;
  }
  if (row) rows.push(row);
  return rows;
}

function measureQuote(ctx: Context, text: string) {
  const font = '"Songti SC", STSong, serif';
  const maxWidth = 840;
  const space = LETTER_TEXT_HEIGHT;
  let size = 61;
  let rows: string[] = [];
  // Longer extracts use more paper to keep the text readable.
  if (Array.from(text).length > SHORT_EXCERPT_LENGTH) {
    for (size = 46; size >= 30; size -= 2) {
      ctx.font = `${size}px ${font}`;
      rows = wrapQuote(text, maxWidth, row => ctx.measureText(row).width);
      if (rows.length * size * 1.65 <= 3000 || size === 30) break;
    }
    return { rows, size, font, maxWidth, space: Math.max(space, Math.ceil(rows.length * size * 1.65)) };
  }
  let best = -Infinity;
  // Prefer a slightly smaller font over breaking a clause or leaving one
  // word on its own. Stop when no smaller size can improve the result.
  for (let px = size; px >= 29 && px > best; px -= 2) {
    ctx.font = `${px}px ${font}`;
    const lines = wrapQuote(text, maxWidth, row => ctx.measureText(row).width);
    if (lines.length * px * 1.5 > space && px > 29) continue;
    const orphan = lines.length > 1 && ctx.measureText(lines[lines.length - 1]).width < maxWidth * 0.3;
    const midClause = lines.slice(0, -1).some(line => !/[，。？！、；：」』”）》…,.!?\s]$/.test(line));
    const score = px - (orphan ? 16 : 0) - (midClause ? 8 : 0);
    if (score > best) { size = px; rows = lines; best = score; }
  }
  return { rows, size, font, maxWidth, space };
}

function drawQuote(ctx: Context, layout: ReturnType<typeof measureQuote>) {
  const { rows, size, font, maxWidth, space } = layout;
  if (!rows.length) return;
  ctx.font = `${size}px ${font}`;
  const line = Math.min(space / rows.length, size * 1.65);
  const first = 464 + (space - rows.length * line) / 2;
  ctx.fillStyle = "#422f25";
  rows.forEach((row, index) => {
    const y = first + index * line;
    ctx.fillText(row.trim(), 120, y);
    ctx.fillStyle = "#deceb4";
    ctx.fillRect(120, y + 22, maxWidth, 2);
    ctx.fillStyle = "#422f25";
  });
}

export type PosterAssets = SummaryAssets & { avatars?: Record<string, WechatMiniprogram.Image> };

function letter(ctx: Context, poster: YearPoster, layout: ReturnType<typeof measureQuote>, extra: number) {
  const paper = "#fff7e8";
  const red = "#a44930";
  const bg = ctx.createLinearGradient(0, 0, POSTER_WIDTH, POSTER_HEIGHT + extra);
  bg.addColorStop(0, "#f0c8a1");
  bg.addColorStop(1, "#c96e48");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, POSTER_WIDTH, POSTER_HEIGHT + extra);
  ctx.fillStyle = paper;
  ctx.fillRect(48, 48, 984, 1344 + extra);
  label(ctx, "AI 来信  /  A LETTER FROM AI", 120, 164, "bold 29px serif", red);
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
  drawQuote(ctx, layout);
  label(ctx, `— ${poster.year} · 年度信笺`, 606, 1116 + extra, '38px "Songti SC", STSong, serif', red);
  ctx.fillStyle = "#d8bfa4";
  ctx.fillRect(120, 1202 + extra, 840, 2);
}

export type PosterCredit = { model: string; agent: string; avatar?: string };

function fitCredit(ctx: Context, text: string, limit: number) {
  if (ctx.measureText(text).width <= limit) return text;
  const chars = Array.from(text);
  while (chars.length && ctx.measureText(chars.join("") + "…").width > limit) chars.pop();
  return chars.join("") + "…";
}

function creditLine(ctx: Context, credit: PosterCredit, width: number) {
  const model = credit.model.trim();
  const agent = credit.agent.trim();
  const parts = [agent, model].filter(Boolean);
  const separator = " · ";
  const available = width - (parts.length === 2 ? ctx.measureText(separator).width : 0);
  return parts.map((part, i) => {
    const other = parts[1 - i];
    const limit = other ? available - Math.min(available / 2, ctx.measureText(other).width) : available;
    return fitCredit(ctx, part, limit);
  }).join(separator);
}

function letterByline(ctx: Context, credit: PosterCredit, assets: PosterAssets, baseline: number) {
  const avatar = credit.agent.trim() && credit.avatar ? assets.avatars?.[credit.avatar] : undefined;
  const center = baseline - 14;
  const right = assets.code ? 768 : 960;
  ctx.fillStyle = "#d8bfa4";
  ctx.fillRect(388, center - 23, 2, 46);
  let x = 418;
  if (avatar) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x + 32, center, 32, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(avatar, x, center - 32, 64, 64);
    ctx.restore();
    x += 80;
  }
  ctx.font = "36px sans-serif";
  const names = [credit.agent.trim(), credit.model.trim()].filter(Boolean).join(" · ");
  if (ctx.measureText(names).width > right - x) ctx.font = "30px sans-serif";
  ctx.fillStyle = "#422f25";
  ctx.fillText(creditLine(ctx, credit, right - x), x, baseline);
}

export function drawPoster(canvas: WechatMiniprogram.Canvas, poster: YearPoster, credit: PosterCredit, assets: PosterAssets = {}) {
  canvas.width = POSTER_WIDTH;
  if (poster.style === "summary") {
    canvas.height = SUMMARY_HEIGHT;
    return drawSummary(canvas.getContext("2d"), poster, assets);
  }
  const layout = measureQuote(canvas.getContext("2d"), poster.text);
  const extra = layout.space - LETTER_TEXT_HEIGHT;
  canvas.height = POSTER_HEIGHT + extra;
  const ctx = canvas.getContext("2d");
  letter(ctx, poster, layout, extra);
  const x = 120;
  const hasCredit = !!(credit.agent.trim() || credit.model.trim());
  const baseline = (hasCredit ? 1294 : 1316) + extra;
  label(ctx, "FreeBuddy", x, baseline, hasCredit ? "bold 46px sans-serif" : "bold 49px sans-serif", "#88513e");
  const hint = assets.code ? "微信扫码回顾" : "微信搜一搜 · FreeBuddy";
  if (hasCredit) {
    letterByline(ctx, credit, assets, baseline);
    label(ctx, hint, x, 1352 + extra, "28px sans-serif", "#9a7766");
  } else {
    label(ctx, hint, x + (assets.code ? 358 : 502), baseline - 2, "32px sans-serif", "#88513e");
  }
  if (assets.code) {
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(POSTER_WIDTH - x - 164, 1218 + extra, 164, 164);
    ctx.drawImage(assets.code, POSTER_WIDTH - x - 158, 1224 + extra, 152, 152);
  }
}

export function exportPoster(canvas: WechatMiniprogram.Canvas): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.canvasToTempFilePath({
      canvas, fileType: "png", width: canvas.width, height: canvas.height,
      destWidth: canvas.width, destHeight: canvas.height,
      success: result => resolve(result.tempFilePath), fail: reject
    });
  });
}
