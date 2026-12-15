/**
 * Presentation of `usage.summary` for the Home card and the Chat pill.
 *
 * Wording and thresholds follow the desktop workspace usage cards: a window at or below 20%
 * left is a warning, an exhausted window is an error. Providers the desktop is not signed in to
 * are hidden instead of shown as failures.
 */

import type { RemoteId, UsageProvider, UsageProviderId, UsageWindow } from "../protocol/remote.generated";
import { agentAvatarSrc, inferAgentIconKey } from "../utils/agentAvatar";
import { formatConversationClock } from "../utils/view";
import type { UsageState } from "./usageFlow";

export type UsageTone = "ok" | "warn" | "error";

export interface UsageRowView {
  readonly key: string;
  readonly label: string;
  readonly leftText: string;
  readonly leftPercent: number;
  readonly tone: UsageTone;
  readonly resetText: string;
}

export interface UsageGroupView {
  readonly key: string;
  readonly label: string;
  readonly rows: readonly UsageRowView[];
}

export interface UsageProviderView {
  readonly provider: UsageProviderId;
  readonly name: string;
  readonly iconKey: string;
  readonly iconSrc: string;
  readonly planLabel: string;
  readonly expanded: boolean;
  readonly expandable: boolean;
  readonly expandHint: string;
  /** Non-empty when the provider has a status notice (e.g. pending credential refresh or read failure). */
  readonly notice: string;
  /** The primary summary window (prefers 5h, falling back to shortest window, ties broken by lowest remaining percent), shown while collapsed. */
  readonly summary: UsageRowView | null;
  readonly groups: readonly UsageGroupView[];
  readonly creditsText: string;
}

export interface UsageCardView {
  readonly visible: boolean;
  readonly loading: boolean;
  readonly providers: readonly UsageProviderView[];
  readonly updatedText: string;
  readonly error: string;
}

export interface UsagePillView {
  readonly text: string;
  readonly tone: UsageTone;
  readonly loading: boolean;
  readonly detail: UsageProviderView;
  readonly updatedText: string;
}

export const EMPTY_USAGE_CARD: UsageCardView = { visible: false, loading: false, providers: [], updatedText: "", error: "" };

const PROVIDER_NAMES: Record<UsageProviderId, string> = { codex: "Codex", antigravity: "Antigravity" };
const GROUP_LABELS: Record<string, string> = {
  "Gemini Models": "Gemini 官方模型",
  "Claude and GPT models": "Claude 与第三方模型"
};
const COMPACT_GROUP_LABELS: Record<string, string> = {
  "Gemini Models": "Gemini",
  "Claude and GPT models": "Claude/GPT"
};

function compactGroupLabel(group: string): string {
  return COMPACT_GROUP_LABELS[group] ?? (group.split(/\s+/)[0] || group);
}

function windowLabel(seconds: number): string {
  if (seconds === 604_800) return "每周额度";
  if (seconds === 86_400) return "每日额度";
  if (seconds > 0 && seconds % 3_600 === 0) return `${seconds / 3_600} 小时额度`;
  return "使用额度";
}

function windowShortLabel(seconds: number): string {
  if (seconds === 604_800) return "7天";
  if (seconds === 86_400) return "24h";
  if (seconds > 0 && seconds % 3_600 === 0) return `${seconds / 3_600}h`;
  return "额度";
}

function percentText(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, "");
}

function toneOf(leftPercent: number): UsageTone {
  if (leftPercent <= 0) return "error";
  return leftPercent <= 20 ? "warn" : "ok";
}

function planLabel(planType: string | undefined): string {
  return planType ? planType.charAt(0).toUpperCase() + planType.slice(1) : "";
}

function formatResetClock(value: string | undefined, nowMs: number): string {
  if (!value) return "";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return "";
  const date = new Date(parsed);
  const now = new Date(nowMs);
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const targetStart = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const todayStart = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const dayDiff = Math.round((targetStart - todayStart) / 86_400_000);
  if (dayDiff === 0) return hhmm;
  if (dayDiff === 1) return `明天 ${hhmm}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`;
}

function rowOf(window: UsageWindow, index: number, nowMs: number, expired = false): UsageRowView {
  let resetText = "";
  if (window.resetAt) {
    const parsed = Date.parse(window.resetAt);
    if (expired && !Number.isNaN(parsed) && parsed <= nowMs) {
      resetText = "上次周期已过，待刷新";
    } else {
      const resetClock = formatResetClock(window.resetAt, nowMs);
      resetText = resetClock ? `${resetClock} 重置` : "";
    }
  }
  return {
    key: `${window.group ?? ""}:${window.windowSeconds}:${index}`,
    label: windowLabel(window.windowSeconds),
    leftText: `剩余 ${percentText(window.leftPercent)}%`,
    leftPercent: window.leftPercent,
    tone: toneOf(window.leftPercent),
    resetText
  };
}

const FIVE_HOUR_SECONDS = 18_000;

function pickPrimaryWindow<T>(items: readonly T[], windowOf: (item: T) => UsageWindow): T | null {
  if (items.length === 0) return null;
  const fiveHour = items.filter((item) => windowOf(item).windowSeconds === FIVE_HOUR_SECONDS);
  let pool: readonly T[] = fiveHour;
  if (pool.length === 0) {
    const positiveSeconds = items.map((item) => windowOf(item).windowSeconds).filter((seconds) => seconds > 0);
    if (positiveSeconds.length > 0) {
      const shortestSeconds = Math.min(...positiveSeconds);
      pool = items.filter((item) => windowOf(item).windowSeconds === shortestSeconds);
    } else {
      pool = items;
    }
  }
  return pool.reduce<T | null>(
    (best, item) => (best === null || windowOf(item).leftPercent < windowOf(best).leftPercent ? item : best),
    null
  );
}

function providerView(
  provider: UsageProvider,
  requestedExpanded: boolean,
  nowMs: number,
  failedAgentIcons?: ReadonlySet<string>
): UsageProviderView {
  const isExpired = provider.status === "expired";
  const rows = provider.windows.map((window, index) => ({ window, row: rowOf(window, index, nowMs, isExpired) }));
  const groups: { key: string; label: string; rows: UsageRowView[] }[] = [];
  for (const { window, row } of rows) {
    const key = window.group ?? "";
    let group = groups.find((item) => item.key === key);
    if (!group) {
      group = { key, label: key ? GROUP_LABELS[key] ?? key : "", rows: [] };
      groups.push(group);
    }
    group.rows.push(row);
  }
  const primary = pickPrimaryWindow(rows, (item) => item.window);
  const groupLabel = primary?.window.group && groups.length > 1 ? `${compactGroupLabel(primary.window.group)} · ` : "";
  const summary = primary
    ? { ...primary.row, label: `${groupLabel}${windowShortLabel(primary.window.windowSeconds)}` }
    : null;
  const credits = provider.resetCredits;
  const expiryClock = formatResetClock(credits?.nextExpiresAt, nowMs);
  const creditsExpiry = expiryClock ? ` · 下次 ${expiryClock} 过期` : "";
  const creditsText = credits ? `重置次数 ${credits.available} 可用 / ${credits.total} 总计${creditsExpiry}` : "";
  const hasCachedExpired = isExpired && rows.length > 0;
  let notice = "";
  if (hasCachedExpired) notice = "凭据待刷新，当前显示上次缓存，发起对话后自动更新";
  else if (isExpired) notice = "凭据待刷新，发起对话或在电脑重新登录后更新";
  else if (provider.status !== "ok") notice = "暂时无法读取用量";
  else if (rows.length === 0) notice = "暂无用量数据";
  const expandable = (provider.status === "ok" || hasCachedExpired) && (rows.length > 0 || creditsText.length > 0);
  const expanded = expandable && requestedExpanded;
  const expandHint = !expandable ? "" : rows.length > 1 ? `共 ${rows.length} 项` : creditsText ? "含重置次数" : "";
  const iconKey = inferAgentIconKey(provider.provider) ?? "";
  const iconSrc = iconKey && !failedAgentIcons?.has(iconKey) ? agentAvatarSrc(iconKey) : "";
  return {
    provider: provider.provider,
    name: PROVIDER_NAMES[provider.provider],
    iconKey,
    iconSrc,
    planLabel: planLabel(provider.planType),
    expanded,
    expandable,
    expandHint,
    notice,
    summary,
    groups,
    creditsText
  };
}

function updatedText(fetchedAt: string, nowMs: number): string {
  const parsed = Date.parse(fetchedAt);
  if (Number.isNaN(parsed)) return "";
  const minutes = Math.floor(Math.max(0, nowMs - parsed) / 60_000);
  if (minutes < 1) return "刚刚更新";
  if (minutes < 60) return `${minutes} 分钟前更新`;
  return `${formatConversationClock(fetchedAt, nowMs)} 更新`;
}

function matchGroupName(groupNames: readonly string[], modelName: string): string | undefined {
  const lower = modelName.trim().toLowerCase();
  if (!lower) return undefined;
  if (/gemini/.test(lower) && groupNames.includes("Gemini Models")) return "Gemini Models";
  if (/(claude|gpt|\bo[134]\b)/.test(lower) && groupNames.includes("Claude and GPT models")) {
    return "Claude and GPT models";
  }
  return groupNames.find((name) => {
    const normalized = name.toLowerCase();
    if (lower.includes(normalized)) return true;
    return normalized
      .split(/\s+/)
      .some((word) => word.length >= 3 && word !== "models" && word !== "and" && word !== "the" && lower.includes(word));
  });
}

export function buildUsageCardView(
  state: UsageState,
  expanded: ReadonlySet<UsageProviderId>,
  nowMs: number = Date.now(),
  failedAgentIcons?: ReadonlySet<string>
): UsageCardView {
  const summary = state.summary;
  if (!summary) {
    if (state.failed && !state.unsupported) {
      return {
        visible: true,
        loading: state.loading,
        providers: [],
        updatedText: "",
        error: "暂时无法读取 Agent 用量，请点击刷新重试"
      };
    }
    return EMPTY_USAGE_CARD;
  }
  const providers = summary.providers
    .filter((provider) => provider.status !== "not_signed_in")
    .map((provider) => providerView(provider, expanded.has(provider.provider), nowMs, failedAgentIcons));
  return providers.length === 0
    ? EMPTY_USAGE_CARD
    : {
        visible: true,
        loading: state.loading,
        providers,
        updatedText: updatedText(summary.fetchedAt, nowMs),
        error: state.failed ? "上次刷新失败，当前显示缓存数据" : ""
      };
}

/** The pill appears for a conversation whose agent draws from a signed-in or expired provider. */
export function buildUsagePillView(
  state: UsageState,
  agentId: RemoteId | undefined,
  nowMs: number = Date.now(),
  modelName?: string,
  failedAgentIcons?: ReadonlySet<string>
): UsagePillView | null {
  const summary = state.summary;
  if (!summary || !agentId) return null;
  const provider = summary.providers.find(
    (item) => (item.status === "ok" || item.status === "expired") && item.agentIds.includes(agentId)
  );
  if (!provider) return null;
  const detail = providerView(provider, true, nowMs, failedAgentIcons);
  const updated = updatedText(summary.fetchedAt, nowMs);
  const groupNames = detail.groups.map((group) => group.key).filter(Boolean);
  const matchedGroup = detail.groups.length > 1 && modelName ? matchGroupName(groupNames, modelName) : undefined;
  const candidateWindows = matchedGroup
    ? provider.windows.filter((window) => window.group === matchedGroup)
    : provider.windows;
  const primary = pickPrimaryWindow(
    candidateWindows.length > 0 ? candidateWindows : provider.windows,
    (window) => window
  );
  if (provider.status === "expired") {
    if (!primary) {
      return {
        text: `${detail.name} 凭据待刷新`,
        tone: "warn",
        loading: state.loading,
        detail,
        updatedText: updated
      };
    }
    const prefix = detail.groups.length > 1 && primary.group ? `${compactGroupLabel(primary.group)} ` : "";
    return {
      text: `${prefix}${windowShortLabel(primary.windowSeconds)} 剩 ${percentText(primary.leftPercent)}% · 待刷新`,
      tone: primary.leftPercent <= 0 ? "error" : "warn",
      loading: state.loading,
      detail,
      updatedText: updated
    };
  }
  if (!primary) return null;
  const prefix = detail.groups.length > 1 && primary.group ? `${compactGroupLabel(primary.group)} ` : "";
  return {
    text: `${prefix}${windowShortLabel(primary.windowSeconds)} 剩 ${percentText(primary.leftPercent)}%`,
    tone: toneOf(primary.leftPercent),
    loading: state.loading,
    detail,
    updatedText: updated
  };
}
