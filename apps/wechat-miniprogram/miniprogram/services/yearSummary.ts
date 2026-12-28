import { yearLineup, type YearLineup } from "./yearAgents";
import { circle, label, type Context } from "./yearArt";
import type { YearReview } from "./yearReview";

export const SUMMARY_HEIGHT = 2100;
export const SIGNATURE_LIMIT = 12;
export const PHRASE_LIMIT = 18;

export type SummaryAssets = {
  landscape?: WechatMiniprogram.Image;
  metrics?: WechatMiniprogram.Image;
  code?: WechatMiniprogram.Image;
  avatars?: Record<string, WechatMiniprogram.Image>;
};

// No raw session, profile or task data enters the canvas.
export function summaryPoster(report: YearReview) {
  if (!report.messages) return null;
  return {
    style: "summary" as const, year: report.year, through: report.through,
    word: "", phrase: "", text: "", days: report.days,
    months: report.months, longestStreak: report.longestStreak,
    conversations: report.conversations, messages: report.messages, partners: report.partners,
    peakCount: report.peakCount, earlyDays: report.earlyDays,
    ...(report.agentStats ? { lineup: yearLineup(report.agentStats) } : {})
  };
}

export type SummaryPoster = NonNullable<ReturnType<typeof summaryPoster>>;

function fit(ctx: Context, text: string, size: number, width: number, family = "sans-serif") {
  ctx.font = `bold ${size}px ${family}`;
  const measured = ctx.measureText(text).width;
  if (measured > width) ctx.font = `bold ${Math.floor(size * width / measured)}px ${family}`;
}

function header(ctx: Context, poster: SummaryPoster) {
  // An optional signature belongs to this image only. We never look up a profile here.
  const name = poster.text.trim() || (poster.word ? "我的年度一字" : "我的协作足迹");
  const x = poster.word ? 252 : 68;
  if (poster.word) {
    ctx.save();
    ctx.translate(141, 120);
    ctx.rotate(-0.07);
    ctx.fillStyle = "#C84932";
    ctx.fillRect(-78, -78, 156, 156);
    ctx.strokeStyle = "#FFE6B7";
    ctx.lineWidth = 3;
    ctx.strokeRect(-70, -70, 140, 140);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    label(ctx, poster.word, 0, 2, 'bold 116px KaiTi, "Kaiti SC", "Songti SC", serif', "#FFF3D4");
    ctx.restore();
  }
  fit(ctx, name, 52, 500);
  ctx.fillStyle = "#FFFDF4";
  ctx.fillText(name, x, 105);
  const period = "01.01 — " + poster.through;
  if (poster.word) label(ctx, "AI 题字", x, 164, "bold 38px sans-serif", "#FFDC8F");
  label(ctx, period, poster.word ? x + 164 : x, 164, "34px sans-serif", "#D3E3F9");

  const year = String(poster.year);
  fit(ctx, year, 256, 514, 'Didot, "Times New Roman", serif');
  const gold = ctx.createLinearGradient(0, 220, 0, 407);
  gold.addColorStop(0, "#FFFFFF");
  gold.addColorStop(1, "#FFE1A0");
  ctx.fillStyle = gold;
  ctx.fillText(year, 60, 393);
  ctx.save();
  const shade = ctx.createLinearGradient(0, 330, 0, 570);
  shade.addColorStop(0, "rgba(3,13,34,0)");
  shade.addColorStop(0.63, "rgba(3,13,34,0.45)");
  shade.addColorStop(1, "rgba(3,13,34,0)");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 330, 1080, 240);
  ctx.shadowColor = "#06132A";
  ctx.shadowBlur = 16;
  if (poster.word && poster.phrase.trim()) {
    const phrase = poster.phrase.trim();
    fit(ctx, phrase, 56, 944, '"Songti SC", STSong, serif');
    ctx.fillStyle = "#FFF5D9";
    ctx.fillText(phrase, 68, 482);
    label(ctx, "我在 FreeBuddy 的这一年", 70, 548, "bold 34px sans-serif", "#D3E3F9");
  } else {
    label(ctx, "我在 FreeBuddy 的这一年", 68, 502, "bold 48px sans-serif", "#FFFFFF");
  }
  ctx.restore();
}

// Keep panel geometry aligned with the packaged 9:16 painting. The footer
// below the artwork leaves enough room for a code without covering the scenes.
const panels = [
  { x: 30, y: 599, w: 621, h: 481, bg: "#0C3248" },
  { x: 672, y: 599, w: 378, h: 481, bg: "#FFEEBB" },
  { x: 30, y: 1100, w: 455, h: 425, bg: "#2B2450" },
  { x: 506, y: 1100, w: 544, h: 425, bg: "#D9E8FF" },
  { x: 30, y: 1545, w: 325, h: 346, bg: "#20264B" },
  { x: 377, y: 1545, w: 325, h: 346, bg: "#093D43" },
  { x: 723, y: 1545, w: 327, h: 346, bg: "#10284B" }
];

function formatted(n: number) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function metric(ctx: Context, icons: SummaryAssets["metrics"], index: number, caption: string,
  value: number, unit: string, icon = index, compact = false) {
  const panel = panels[index];
  const small = index >= 4;
  const pad = small ? 32 : 42;
  const x = panel.x + pad;
  const y = panel.y + (small ? 75 : 83);
  const color = index === 1 ? "#163D34" : index === 3 ? "#132D51" : "#FFFFFF";
  const iconSize = small ? 42 : 44;
  if (icons) ctx.drawImage(icons, icon * 64, 0, 64, 64, x, y - iconSize + 6, iconSize, iconSize);
  label(ctx, caption, x + (icons ? iconSize + 14 : 0), y, small ? "bold 37px sans-serif" : "bold 40px sans-serif", color);

  const number = formatted(value);
  const size = compact ? 112 : index < 2 ? 144 : small ? 94 : 116;
  const baseline = panel.y + (compact ? 195 : index < 2 ? 229 : small ? 183 : 208);
  const unitFont = small ? "bold 33px sans-serif" : "bold 38px sans-serif";
  ctx.font = unitFont;
  const room = panel.w - pad * 2 - ctx.measureText(unit).width - 14;
  fit(ctx, number, size, room);
  ctx.fillStyle = color;
  ctx.fillText(number, x - 4, baseline);
  const width = ctx.measureText(number).width;
  label(ctx, unit, x + width + 10, baseline - 2, unitFont, color);
}

type Portrait = { name: string; src: string };

function portrait(ctx: Context, assets: SummaryAssets, item: Portrait, x: number, y: number, size: number) {
  const image = assets.avatars?.[item.src];
  ctx.save();
  ctx.shadowColor = "rgba(3,20,43,0.22)";
  ctx.shadowBlur = 6;
  circle(ctx, x, y, size / 2 + 2, "#FFFFFF");
  ctx.shadowBlur = 0;
  if (image) {
    ctx.beginPath();
    ctx.arc(x, y, size / 2, 0, 2 * Math.PI);
    ctx.clip();
    ctx.drawImage(image, x - size / 2, y - size / 2, size, size);
  } else {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    label(ctx, item.name.slice(0, 2).toUpperCase(), x, y, "bold " + Math.floor(size * 0.42) + "px sans-serif", "#18385C");
  }
  ctx.restore();
}

function roster(ctx: Context, assets: SummaryAssets, team: YearLineup) {
  const { agents } = team;
  ctx.save();
  ctx.textAlign = "center";
  const cx = 861;
  label(ctx, "我的 AI 阵容", cx, 678, "bold 42px sans-serif", "#163D34");
  const n = String(agents.length);
  ctx.font = "bold 114px sans-serif";
  const right = cx + ctx.measureText(n).width / 2 - 24;
  ctx.textAlign = "right";
  ctx.fillText(n, right, 788);
  ctx.textAlign = "left";
  label(ctx, "位", right + 10, 781, "bold 40px sans-serif", "#163D34");

  // A centered last row keeps small rosters as deliberate as the full wall.
  const columns = agents.length <= 6 ? 3 : agents.length <= 12 ? 4 : 5;
  const rows = Math.ceil(agents.length / columns);
  const gap = Math.min(314 / columns, 208 / rows);
  const size = agents.length === 1 ? 108 : gap - 10;
  agents.forEach((agent, i) => {
    const row = Math.floor(i / columns);
    const length = Math.min(columns, agents.length - row * columns);
    const x = cx + (i % columns - (length - 1) / 2) * gap;
    const y = 900 + (row - (rows - 1) / 2) * gap;
    portrait(ctx, assets, agent, x, y, size);
  });
  ctx.restore();
}

function favorite(ctx: Context, assets: SummaryAssets, index: 2 | 3, entries: (Portrait & { turns: number })[],
  identified: number) {
  const panel = panels[index];
  const x = panel.x + 36;
  const width = panel.w - 72;
  const color = index === 2 ? "#FFFFFF" : "#132D51";
  const unit = index === 2 ? "位" : "款";
  const tied = entries.length > 1;
  const caption = index === 2 ? "主力 Agent" : "常用模型";
  const name = tied ? entries.length + " " + unit + "并列第一" : entries[0].name;
  ctx.save();
  const icons = entries.slice(0, 3);
  const iconSpace = tied ? 64 + 44 * (icons.length - 1) : 84;
  fit(ctx, caption, 41, width - iconSpace - 12);
  ctx.fillStyle = color;
  ctx.fillText(caption, x, 1181);
  icons.reverse().forEach((item, i) =>
    portrait(ctx, assets, item, panel.x + panel.w - 70 - i * 44, 1172, tied ? 58 : 82));
  fit(ctx, name, 72, width);
  ctx.fillStyle = color;
  ctx.fillText(name, x, 1290);
  const turns = (tied ? "各 " : "") + formatted(entries[0].turns) + " 轮";
  const sub = index === 3 ? "  /  已识别 " + formatted(identified) + " 轮" : "";
  fit(ctx, turns + sub, index === 3 ? 36 : 46, width);
  ctx.fillStyle = index === 2 ? "#FFDFB2" : "#21405D";
  ctx.fillText(turns + sub, x, 1359);
  ctx.restore();
}

function monthBars(ctx: Context, poster: SummaryPoster, assets: SummaryAssets) {
  const { months, lineup } = poster;
  const peak = Math.max(...months);
  ctx.save();
  ctx.lineCap = "round";
  ctx.textAlign = "center";
  const bottom = 999;
  const height = lineup ? 116 : 138;
  months.forEach((days, i) => {
    const x = 85 + i * 46.4;
    const high = days > 0 && days === peak;
    const winners = lineup?.monthly[i].icons;
    if (winners?.length === 1) portrait(ctx, assets, winners[0], x, 845, 37);
    else if (winners?.length === 2) {
      portrait(ctx, assets, winners[0], x, 824, 31);
      portrait(ctx, assets, winners[1], x, 859, 31);
    } else if (winners && winners.length > 2) {
      circle(ctx, x, 845, 20, "#FFE9AC");
      label(ctx, String(winners.length), x, 854, "bold 25px sans-serif", "#112B46");
    }
    ctx.lineWidth = 24;
    ctx.strokeStyle = "rgba(211,236,255,0.13)";
    ctx.beginPath();
    ctx.moveTo(x, bottom - 12);
    ctx.lineTo(x, bottom - height + 12);
    ctx.stroke();
    if (days) {
      // Keep a fixed 31-day scale, including when a single day is the peak.
      const fill = height * days / 31;
      const tint = ctx.createLinearGradient(0, bottom - fill, 0, bottom);
      tint.addColorStop(0, high ? "#FFF2CE" : "#B6F6F0");
      tint.addColorStop(1, high ? "#FFB753" : "#57A4E3");
      ctx.strokeStyle = tint;
      ctx.beginPath();
      if (fill < 24) {
        ctx.lineWidth = fill;
        ctx.moveTo(x - 12 + fill / 2, bottom - fill / 2);
        ctx.lineTo(x + 12 - fill / 2, bottom - fill / 2);
      } else {
        ctx.moveTo(x, bottom - 12);
        ctx.lineTo(x, bottom - fill + 12);
      }
      ctx.stroke();
    }
    label(ctx, String(i + 1), x, 1043, "bold 29px sans-serif", high ? "#FFCE77" : "#C3D9EB");
  });
  ctx.restore();
}

export function drawSummary(ctx: Context, poster: SummaryPoster, assets: SummaryAssets) {
  ctx.fillStyle = "#051027";
  ctx.fillRect(0, 0, 1080, SUMMARY_HEIGHT);
  if (assets.landscape) ctx.drawImage(assets.landscape, 0, 0, 1080, 1920);
  else {
    // A device that fails to decode the painting can still export all its data.
    for (const { x, y, w, h, bg } of panels) {
      ctx.fillStyle = bg;
      ctx.fillRect(x, y, w, h);
    }
  }
  header(ctx, poster);
  const icons = assets.metrics;
  const team = poster.lineup;
  metric(ctx, icons, 0, "累计活跃", poster.days, "天", 0, !!team);
  monthBars(ctx, poster, assets);
  if (team) {
    roster(ctx, assets, team);
    favorite(ctx, assets, 2, team.leaders, team.identifiedTurns);
    if (team.models.length) favorite(ctx, assets, 3, team.models, team.identifiedTurns);
    else metric(ctx, icons, 3, "完成轮次", team.turns, "轮", 3);
    metric(ctx, icons, 4, "参与会话", poster.conversations, "个", 2);
    metric(ctx, icons, 5, "发出消息", poster.messages, "条", 3);
    if (team.sharedConversations) metric(ctx, icons, 6, "多 AI 协作", team.sharedConversations, "个会话", 4);
    else if (team.models.length) metric(ctx, icons, 6, "完成轮次", team.turns, "轮", 4);
    else metric(ctx, icons, 6, "活跃月份", poster.months.filter(Boolean).length, "个", 7);
  } else {
    // Legacy reports and years without attributable tasks still have valid user activity.
    metric(ctx, icons, 1, "最长连聊", poster.longestStreak, "天");
    metric(ctx, icons, 2, "参与会话", poster.conversations, "个");
    metric(ctx, icons, 3, "发出消息", poster.messages, "条");
    if (poster.partners) metric(ctx, icons, 4, "AI 搭档", poster.partners, "位");
    else metric(ctx, icons, 4, "活跃月份", poster.months.filter(Boolean).length, "个", 7);
    metric(ctx, icons, 5, "单日峰值", poster.peakCount, "条");
    metric(ctx, icons, 6, "凌晨活跃", poster.earlyDays, "天");
  }

  label(ctx, "AI 会送你哪个字？", 52, 1995, "bold 43px sans-serif", "#FFF8E8");
  label(ctx, "统计未归档会话 · 按本地日期计算", 54, 2051, "28px sans-serif", "#B3C7DE");
  if (assets.code) {
    label(ctx, "微信扫码回顾", 646, 1993, "bold 33px sans-serif", "#FFDC8F");
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(884, 1924, 152, 152);
    ctx.drawImage(assets.code, 890, 1930, 140, 140);
  } else label(ctx, "微信搜一搜 · FreeBuddy", 654, 1992, "bold 32px sans-serif", "#FFDC8F");
}
