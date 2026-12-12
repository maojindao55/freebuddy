/**
 * Pure ViewModels & Markdown serializer for Daily Work Brief on the WeChat Mini Program.
 */

import type {
  DailyBriefAgentStat,
  DailyBriefDetail,
  DailyBriefItem,
  DailyBriefItemKind,
  DailyBriefStatus
} from "../protocol/remote.generated";
import type { BriefState } from "./briefFlow";

const WEEKDAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const DONE_PREVIEW_LIMIT = 3;
const KIND_ORDER: Record<DailyBriefItemKind, number> = {
  blocked: 0,
  progress: 1,
  done: 2
};
const KIND_LABELS: Record<DailyBriefItemKind, string> = {
  done: "已完成",
  progress: "进行中",
  blocked: "受阻"
};
const STATUS_LABELS: Record<DailyBriefStatus, string> = {
  idle: "未生成",
  running: "生成中",
  ready: "已生成",
  empty: "无记录",
  error: "生成失败"
};

export interface HomeBriefPreviewItem {
  readonly itemId: string;
  readonly kind: DailyBriefItemKind;
  readonly kindLabel: string;
  readonly title: string;
  readonly next: string;
  readonly meta: string;
  readonly canJump: boolean;
  readonly conversationId: string;
  readonly startMessageId: string;
}

export interface HomeBriefCardView {
  readonly visible: boolean;
  readonly offlineCached: boolean;
  readonly cachedHint: string;
  readonly loading: boolean;
  readonly dateLabel: string;
  readonly localDate: string;
  readonly status: DailyBriefStatus | "none";
  readonly headline: string;
  readonly summaryStats: string;
  readonly followUpCount: number;
  readonly blockedCount: number;
  readonly previewItems: readonly HomeBriefPreviewItem[];
  readonly empty: boolean;
}

export const EMPTY_HOME_BRIEF_CARD: HomeBriefCardView = {
  visible: false,
  offlineCached: false,
  cachedHint: "",
  loading: false,
  dateLabel: "",
  localDate: "",
  status: "none",
  headline: "",
  summaryStats: "",
  followUpCount: 0,
  blockedCount: 0,
  previewItems: [],
  empty: false
};

export interface BriefDatePillView {
  readonly localDate: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly active: boolean;
  readonly status: DailyBriefStatus | "idle";
  readonly headline: string;
  readonly followUpCount: number;
  readonly hasBlocked: boolean;
  readonly running: boolean;
}

export interface BriefItemView {
  readonly itemId: string;
  readonly kind: DailyBriefItemKind;
  readonly kindLabel: string;
  readonly title: string;
  readonly detail: string;
  readonly next: string;
  readonly filesText: string;
  readonly metaText: string;
  readonly canJump: boolean;
  readonly conversationId: string;
  readonly startMessageId: string;
}

export interface BriefPageView {
  readonly activeDate: string;
  readonly activeDateLabel: string;
  readonly todayDate: string;
  readonly yesterdayDate: string;
  readonly unsupported: boolean;
  readonly offlineCached: boolean;
  readonly offlineHint: string;
  readonly datePills: readonly BriefDatePillView[];
  readonly viewMode: "loading" | "idle" | "offline" | "running" | "empty" | "error" | "ready";
  readonly canReload: boolean;
  readonly isGenerating: boolean;
  readonly isRegenerating: boolean;
  readonly canGenerate: boolean;
  readonly generateLabel: string;
  readonly canCopy: boolean;
  readonly headline: string;
  readonly summary: string;
  readonly metrics: readonly { readonly value: string; readonly label: string }[];
  readonly metricsLine: string;
  readonly tokenHint: string;
  readonly hasFootprint: boolean;
  readonly agents: readonly DailyBriefAgentStat[];
  readonly warningText: string;
  readonly errorText: string;
  readonly followUpItems: readonly BriefItemView[];
  readonly doneItems: readonly BriefItemView[];
  readonly doneCount: number;
  readonly extraDoneCount: number;
  readonly doneExpanded: boolean;
  readonly hasSources: boolean;
  readonly sourceLabel: string;
  readonly updatedText: string;
}

export function localDateKeyFromMs(ms: number = Date.now()): string {
  const date = new Date(ms);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function shiftBriefDate(localDate: string, days: number): string {
  const [y, m, d] = localDate.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + days, 12));
  const sy = shifted.getUTCFullYear();
  const sm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const sd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${sy}-${sm}-${sd}`;
}

export function formatBriefDateLabel(localDate: string, todayDate: string): string {
  const yesterdayDate = shiftBriefDate(todayDate, -1);
  if (localDate === todayDate) return "今天";
  if (localDate === yesterdayDate) return "昨天";
  const [y, m, d] = localDate.split("-").map(Number);
  const weekday = WEEKDAY_NAMES[new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()];
  const year = localDate.slice(0, 4) === todayDate.slice(0, 4) ? "" : `${y}年`;
  return `${year}${m}月${d}日 ${weekday}`;
}

function shortDateLabel(localDate: string, todayDate: string): string {
  const yesterdayDate = shiftBriefDate(todayDate, -1);
  if (localDate === todayDate) return "今天";
  if (localDate === yesterdayDate) return "昨天";
  const [, m, d] = localDate.split("-").map(Number);
  return `${m}/${d}`;
}

export function sortBriefFollowUpItems(items: readonly DailyBriefItem[]): DailyBriefItem[] {
  return items
    .filter((item) => item.kind !== "done")
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

export function formatBriefTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.floor(value));
}

export function formatBriefUpdatedTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hour = String(d.getHours()).padStart(2, "0");
  const minute = String(d.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hour}:${minute}`;
}

function toBriefItemView(item: DailyBriefItem): BriefItemView {
  const visibleFiles = item.files.slice(0, 3);
  const extraFiles = item.files.length - visibleFiles.length;
  const filesText =
    extraFiles > 0 ? `${visibleFiles.join(", ")} +${extraFiles}` : visibleFiles.join(", ");
  const metaText = [item.conversationTitle, item.agentName].filter(Boolean).join(" · ");
  const canJump = Boolean(item.conversationId);
  return {
    itemId: item.itemId,
    kind: item.kind,
    kindLabel: KIND_LABELS[item.kind],
    title: item.title,
    detail: item.detail,
    next: item.next ?? "",
    filesText,
    metaText,
    canJump,
    conversationId: item.conversationId ?? "",
    startMessageId: item.startMessageId ?? ""
  };
}

export function buildHomeBriefCardView(
  state: BriefState,
  context: {
    readonly hasHost: boolean;
    readonly isOnline: boolean;
    readonly canWrite: boolean;
    readonly todayDate: string;
  }
): HomeBriefCardView {
  if (!context.hasHost || state.unsupported) {
    return EMPTY_HOME_BRIEF_CARD;
  }

  const latest = state.list[0] ?? null;
  const offlineCached = !context.isOnline && (latest !== null || Object.keys(state.details).length > 0);
  const cachedHint = offlineCached && state.cachedAtMs
    ? `离线缓存 · ${formatBriefUpdatedTime(new Date(state.cachedAtMs).toISOString())}`
    : offlineCached
      ? "电脑离线 · 显示缓存"
      : "";

  if (!context.isOnline && !offlineCached) {
    return EMPTY_HOME_BRIEF_CARD;
  }

  if (latest === null) {
    if (state.loadingList) {
      return {
        ...EMPTY_HOME_BRIEF_CARD,
        visible: true,
        loading: true
      };
    }
    if (state.listFailed) {
      return EMPTY_HOME_BRIEF_CARD;
    }
    return {
      ...EMPTY_HOME_BRIEF_CARD,
      visible: true,
      localDate: context.todayDate,
      dateLabel: "今天",
      headline: "还没有生成每日工作简报",
      summaryStats: context.canWrite ? "点击查看历史或生成今日简报" : "当前为只读模式，可查看历史简报",
      empty: true
    };
  }

  const detail = state.details[latest.localDate] ?? null;
  const followUpCount = detail
    ? detail.items.filter((item) => item.kind !== "done").length
    : latest.followUpCount;
  const blockedCount = detail
    ? detail.items.filter((item) => item.kind === "blocked").length
    : latest.blockedCount;
  const convCount = detail ? detail.metrics.conversationCount : latest.conversationCount;

  const previewItems: HomeBriefPreviewItem[] = detail
    ? sortBriefFollowUpItems(detail.items)
        .slice(0, 2)
        .map((item) => ({
          itemId: item.itemId,
          kind: item.kind,
          kindLabel: KIND_LABELS[item.kind],
          title: item.title,
          next: item.next ?? "",
          meta: [item.conversationTitle, item.agentName].filter(Boolean).join(" · "),
          canJump: Boolean(item.conversationId),
          conversationId: item.conversationId ?? "",
          startMessageId: item.startMessageId ?? ""
        }))
    : [];

  let headline = latest.headline;
  if (!headline) {
    headline =
      latest.status === "empty"
        ? "这一天没有 FreeBuddy 会话记录"
        : STATUS_LABELS[latest.status];
  }

  const statsParts: string[] = [];
  if (convCount > 0) statsParts.push(`${convCount} 个会话`);
  if (followUpCount > 0) {
    statsParts.push(`${followUpCount} 项待跟进`);
  } else if (latest.status === "ready" && convCount > 0) {
    statsParts.push("已全部收尾");
  }

  return {
    visible: true,
    offlineCached,
    cachedHint,
    loading: state.loadingList && !latest,
    dateLabel: formatBriefDateLabel(latest.localDate, context.todayDate),
    localDate: latest.localDate,
    status: latest.status,
    headline,
    summaryStats: statsParts.join(" · "),
    followUpCount,
    blockedCount,
    previewItems,
    empty: false
  };
}

export function buildBriefPageView(
  state: BriefState,
  context: {
    readonly activeDate: string;
    readonly doneExpanded?: boolean;
    readonly todayDate: string;
    readonly isOnline: boolean;
    readonly canWrite: boolean;
    readonly hasHost: boolean;
  }
): BriefPageView {
  const yesterdayDate = shiftBriefDate(context.todayDate, -1);
  const listByDate = new Map(state.list.map((item) => [item.localDate, item]));

  const pillDates = new Set<string>([context.todayDate, yesterdayDate, context.activeDate]);
  for (const item of state.list) {
    pillDates.add(item.localDate);
  }
  const sortedDates = [...pillDates]
    .filter((d) => d <= context.todayDate)
    .sort((a, b) => b.localeCompare(a));

  const datePills: BriefDatePillView[] = sortedDates.map((localDate) => {
    const summary = listByDate.get(localDate);
    const detail = state.details[localDate];
    const running = state.generatingDate === localDate || (detail?.status ?? summary?.status) === "running";
    const status = (detail?.status ?? summary?.status ?? "idle") as DailyBriefStatus | "idle";
    const followUpCount = detail
      ? detail.items.filter((item) => item.kind !== "done").length
      : (summary?.followUpCount ?? 0);
    const hasBlocked = detail
      ? detail.items.some((item) => item.kind === "blocked")
      : (summary?.blockedCount ?? 0) > 0;
    return {
      localDate,
      label: formatBriefDateLabel(localDate, context.todayDate),
      shortLabel: shortDateLabel(localDate, context.todayDate),
      active: localDate === context.activeDate,
      status,
      headline: detail?.headline ?? summary?.headline ?? "",
      followUpCount,
      hasBlocked,
      running
    };
  });

  const detail = state.details[context.activeDate] ?? null;
  const summary = listByDate.get(context.activeDate) ?? null;
  const isGenerating = context.isOnline && (
    state.generatingDate === context.activeDate || (detail?.status ?? summary?.status) === "running"
  );
  const hasBriefContent = Boolean(
    detail && (detail.headline || detail.summary || detail.items.length > 0)
  );
  const offlineCached = !context.isOnline && Boolean(
    detail && (detail.status === "ready" || (detail.status === "running" && hasBriefContent))
  );
  const offlineHint = offlineCached && detail
    ? `当前显示离线缓存，更新于 ${formatBriefUpdatedTime(detail.updatedAt)}`
    : "";

  const detailError = context.isOnline && state.detailError?.localDate === context.activeDate
    ? state.detailError.message || "读取简报失败，请重新加载。"
    : "";
  const isLoading =
    (state.loadingDate === context.activeDate || (state.loadingList && !detail && !isGenerating)) &&
    context.isOnline &&
    !detailError;

  let viewMode: BriefPageView["viewMode"] = "idle";
  if (!context.isOnline && !offlineCached) {
    viewMode = "offline";
  } else if (detailError && !hasBriefContent) {
    viewMode = "error";
  } else if (isLoading && (!detail || detail.status === "idle")) {
    viewMode = "loading";
  } else if (detail) {
    if (detail.status === "error") viewMode = "error";
    else if (detail.status === "empty") viewMode = "empty";
    else if (detail.status === "idle") viewMode = isGenerating ? "running" : "idle";
    else if (detail.status === "running" && !hasBriefContent) viewMode = "running";
    else viewMode = "ready";
  } else if (isGenerating) {
    viewMode = "running";
  } else if (summary) {
    if (summary.status === "error") viewMode = "error";
    else if (summary.status === "empty") viewMode = "empty";
    else if (summary.status === "running") viewMode = "running";
    else if (summary.status === "ready") viewMode = "error";
  }

  const isRegenerating = isGenerating && hasBriefContent && viewMode === "ready";
  const readFailed = Boolean(detailError) ||
    (viewMode === "error" && !detail && summary?.status === "ready");
  const canReload = context.hasHost && context.isOnline && !state.unsupported && readFailed;
  const canGenerate = context.hasHost && context.isOnline && context.canWrite &&
    !state.unsupported && !readFailed && !isLoading && context.activeDate <= context.todayDate;
  const generateLabel = isGenerating
    ? "正在生成…"
    : viewMode === "idle" ? "生成简报" : "重新生成";
  const canCopy = viewMode === "ready" && Boolean(detail);

  const metrics = detail
    ? [
        { value: String(detail.metrics.conversationCount), label: "个会话" },
        { value: String(detail.metrics.requestCount), label: "次请求" },
        { value: String(detail.metrics.fileCount), label: "个文件改动" }
      ]
    : [];
  const metricsLine = metrics.map((item) => `${item.value} ${item.label}`).join(" · ");

  const tokenHint =
    detail && (detail.metrics.inputTokens > 0 || detail.metrics.outputTokens > 0)
      ? `Token 输入 ${formatBriefTokens(detail.metrics.inputTokens)} · 输出 ${formatBriefTokens(detail.metrics.outputTokens)}`
      : "";
  const agents = detail?.metrics.agents ?? [];
  const hasFootprint = Boolean(tokenHint || agents.length > 0);

  const warningText =
    detail?.warning === "no_provider"
      ? "桌面端未配置可用模型服务商，当前为规则汇总。"
      : detail?.warning === "llm_failed"
        ? "AI 汇总失败，已自动回退为规则汇总。"
        : "";

  const followUpItems = detail ? sortBriefFollowUpItems(detail.items).map(toBriefItemView) : [];
  const doneItems = detail
    ? detail.items.filter((item) => item.kind === "done").map(toBriefItemView)
    : [];
  const extraDoneCount = Math.max(0, doneItems.length - DONE_PREVIEW_LIMIT);
  const doneExpanded = extraDoneCount > 0 && context.doneExpanded === true;

  const errorText = readFailed
    ? detailError || "未能读取简报正文，请重新加载。"
    : viewMode === "error" ? "该日简报生成失败，请稍后重试或检查桌面端模型配置。" : "";

  return {
    activeDate: context.activeDate,
    activeDateLabel: formatBriefDateLabel(context.activeDate, context.todayDate),
    todayDate: context.todayDate,
    yesterdayDate,
    unsupported: state.unsupported,
    offlineCached,
    offlineHint,
    datePills,
    viewMode,
    canReload,
    isGenerating,
    isRegenerating,
    canGenerate,
    generateLabel,
    canCopy,
    headline: detail?.headline ?? summary?.headline ?? "",
    summary: detail?.summary ?? "",
    metrics,
    metricsLine,
    tokenHint,
    hasFootprint,
    agents,
    warningText,
    errorText,
    followUpItems,
    doneItems: doneExpanded ? doneItems : doneItems.slice(0, DONE_PREVIEW_LIMIT),
    doneCount: doneItems.length,
    extraDoneCount,
    doneExpanded,
    hasSources: hasFootprint || [...followUpItems, ...doneItems].some((item) => item.filesText || item.metaText),
    sourceLabel: detail ? (detail.source === "llm" ? "AI 汇总" : "规则汇总") : "",
    updatedText: detail ? formatBriefUpdatedTime(detail.updatedAt) : ""
  };
}

function formatMarkdownItem(item: DailyBriefItem): string[] {
  const detail = item.detail ? `：${item.detail}` : "";
  const lines = [`- **[${KIND_LABELS[item.kind]}] ${item.title}**${detail}`];
  if (item.next) {
    lines.push(`  - 下一步：${item.next}`);
  }
  const metaParts = [
    item.files.length > 0 ? item.files.join(", ") : "",
    item.conversationTitle ?? "",
    item.agentName ?? ""
  ].filter(Boolean);
  if (metaParts.length > 0) {
    lines.push(`  - ${metaParts.join(" · ")}`);
  }
  return lines;
}

export function formatRemoteBriefMarkdown(detail: DailyBriefDetail, todayDate: string): string {
  const dateLabel = formatBriefDateLabel(detail.localDate, todayDate);
  const lines: string[] = [`# ${dateLabel} (${detail.localDate})`];
  if (detail.headline) {
    lines.push("", `## ${detail.headline}`);
  }
  if (detail.summary) {
    lines.push("", detail.summary);
  }
  const metricParts = [
    `${detail.metrics.conversationCount} 个会话`,
    `${detail.metrics.requestCount} 次请求`,
    `${detail.metrics.fileCount} 个文件改动`,
    detail.metrics.inputTokens > 0 || detail.metrics.outputTokens > 0
      ? `Token 输入 ${formatBriefTokens(detail.metrics.inputTokens)} · 输出 ${formatBriefTokens(detail.metrics.outputTokens)}`
      : ""
  ].filter(Boolean);
  if (metricParts.length > 0) {
    lines.push("", `> ${metricParts.join(" · ")}`);
  }

  const followUp = sortBriefFollowUpItems(detail.items);
  if (followUp.length > 0) {
    lines.push("", "### 待跟进", "");
    for (const item of followUp) {
      lines.push(...formatMarkdownItem(item));
    }
  }

  const done = detail.items.filter((item) => item.kind === "done");
  if (done.length > 0) {
    lines.push("", "### 已完成", "");
    for (const item of done) {
      lines.push(...formatMarkdownItem(item));
    }
  }

  return lines.join("\n");
}

export function formatRemoteBriefPlainText(
  detail: DailyBriefDetail,
  todayDate: string,
  mode: "short" | "full" = "full"
): string {
  const short = mode === "short";
  const dateLabel = formatBriefDateLabel(detail.localDate, todayDate);
  const lines: string[] = [`【每日工作简报】${dateLabel}（${detail.localDate}）`];
  if (detail.headline) {
    lines.push(detail.headline);
  }
  if (detail.summary && (!short || !detail.headline || !detail.items.length)) {
    lines.push("", detail.summary);
  }

  const followUp = sortBriefFollowUpItems(detail.items);
  if (followUp.length > 0) {
    lines.push("", "待跟进");
    followUp.forEach((item, index) => {
      lines.push(`${index + 1}. [${KIND_LABELS[item.kind]}] ${item.title}`);
      if (item.detail && (!short || !item.next)) {
        lines.push(`   ${item.detail}`);
      }
      if (item.next) {
        lines.push(`   → 下一步：${item.next}`);
      }
    });
  }

  const done = detail.items.filter((item) => item.kind === "done");
  if (done.length > 0) {
    lines.push("", "已完成");
    for (const item of done) {
      lines.push(!short && item.detail ? `• ${item.title} — ${item.detail}` : `• ${item.title}`);
    }
  }

  if (short) return lines.join("\n");

  const metricParts = [
    `${detail.metrics.conversationCount} 个会话`,
    `${detail.metrics.requestCount} 次请求`,
    `${detail.metrics.fileCount} 个文件改动`,
    detail.metrics.inputTokens > 0 || detail.metrics.outputTokens > 0
      ? `Token 输入 ${formatBriefTokens(detail.metrics.inputTokens)} · 输出 ${formatBriefTokens(detail.metrics.outputTokens)}`
      : ""
  ].filter(Boolean);
  if (metricParts.length > 0) {
    lines.push("", `— ${metricParts.join(" · ")}`);
  }

  return lines.join("\n");
}
