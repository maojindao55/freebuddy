/**
 * Presentation of `usage.summary` for the Home card and the Chat pill.
 *
 * Wording and thresholds follow the desktop workspace usage cards: a window at or below 20%
 * left is a warning, an exhausted window is an error. Providers the desktop is not signed in to
 * are hidden instead of shown as failures.
 */

import type { RemoteId, UsageProvider, UsageProviderId, UsageWindow } from "../protocol/remote.generated";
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
  readonly planLabel: string;
  readonly expanded: boolean;
  /** Non-empty when the provider has no usable windows (expired login, read failure). */
  readonly notice: string;
  /** The most constrained window, shown while collapsed and in the chat pill. */
  readonly summary: UsageRowView | null;
  readonly groups: readonly UsageGroupView[];
  readonly creditsText: string;
}

export interface UsageCardView {
  readonly visible: boolean;
  readonly providers: readonly UsageProviderView[];
  readonly updatedText: string;
}

export interface UsagePillView {
  readonly text: string;
  readonly tone: UsageTone;
  readonly detail: UsageProviderView;
  readonly updatedText: string;
}

export const EMPTY_USAGE_CARD: UsageCardView = { visible: false, providers: [], updatedText: "" };

const PROVIDER_NAMES: Record<UsageProviderId, string> = { codex: "Codex", antigravity: "Antigravity" };
const GROUP_LABELS: Record<string, string> = {
  "Gemini Models": "Gemini 官方模型",
  "Claude and GPT models": "Claude 与第三方模型"
};

function windowLabel(seconds: number): string {
  if (seconds === 604_800) return "每周额度";
  if (seconds === 86_400) return "每日额度";
  if (seconds > 0 && seconds % 3_600 === 0) return `${seconds / 3_600} 小时额度`;
  return "使用额度";
}

function windowShortLabel(seconds: number): string {
  if (seconds === 604_800) return "本周";
  if (seconds === 86_400) return "今日";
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

function rowOf(window: UsageWindow, index: number, nowMs: number): UsageRowView {
  return {
    key: `${window.group ?? ""}:${window.windowSeconds}:${index}`,
    label: windowLabel(window.windowSeconds),
    leftText: `剩余 ${percentText(window.leftPercent)}%`,
    leftPercent: window.leftPercent,
    tone: toneOf(window.leftPercent),
    resetText: window.resetAt ? `${formatConversationClock(window.resetAt, nowMs)} 重置` : ""
  };
}

function providerView(provider: UsageProvider, expanded: boolean, nowMs: number): UsageProviderView {
  const rows = provider.windows.map((window, index) => ({ window, row: rowOf(window, index, nowMs) }));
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
  const tightest = rows.reduce<{ window: UsageWindow; row: UsageRowView } | null>(
    (best, item) => (best === null || item.window.leftPercent < best.window.leftPercent ? item : best),
    null
  );
  const summary = tightest && groups.length > 1 && tightest.window.group
    ? { ...tightest.row, label: `${GROUP_LABELS[tightest.window.group] ?? tightest.window.group} · ${tightest.row.label}` }
    : tightest?.row ?? null;
  const credits = provider.resetCredits;
  const creditsExpiry = credits?.nextExpiresAt ? ` · 下次 ${formatConversationClock(credits.nextExpiresAt, nowMs)} 过期` : "";
  let notice = "";
  if (provider.status === "expired") notice = "登录已过期，请在电脑上重新登录";
  else if (provider.status !== "ok") notice = "暂时无法读取用量";
  else if (rows.length === 0) notice = "暂无用量数据";
  return {
    provider: provider.provider,
    name: PROVIDER_NAMES[provider.provider],
    planLabel: planLabel(provider.planType),
    expanded,
    notice,
    summary,
    groups,
    creditsText: credits ? `重置次数 ${credits.available} 可用 / ${credits.total} 总计${creditsExpiry}` : ""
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

export function buildUsageCardView(
  state: UsageState,
  expanded: ReadonlySet<UsageProviderId>,
  nowMs: number = Date.now()
): UsageCardView {
  const summary = state.summary;
  if (!summary) return EMPTY_USAGE_CARD;
  const providers = summary.providers
    .filter((provider) => provider.status !== "not_signed_in")
    .map((provider) => providerView(provider, expanded.has(provider.provider), nowMs));
  return providers.length === 0
    ? EMPTY_USAGE_CARD
    : { visible: true, providers, updatedText: updatedText(summary.fetchedAt, nowMs) };
}

/** The pill only appears for a conversation whose agent draws from a signed-in provider. */
export function buildUsagePillView(
  state: UsageState,
  agentId: RemoteId | undefined,
  nowMs: number = Date.now()
): UsagePillView | null {
  const summary = state.summary;
  if (!summary || !agentId) return null;
  const provider = summary.providers.find((item) => item.status === "ok" && item.agentIds.includes(agentId));
  if (!provider) return null;
  const detail = providerView(provider, true, nowMs);
  const tightest = provider.windows.reduce<UsageWindow | null>(
    (best, window) => (best === null || window.leftPercent < best.leftPercent ? window : best),
    null
  );
  if (!tightest || !detail.summary) return null;
  return {
    text: `${windowShortLabel(tightest.windowSeconds)} 剩 ${percentText(tightest.leftPercent)}%`,
    tone: detail.summary.tone,
    detail,
    updatedText: updatedText(summary.fetchedAt, nowMs)
  };
}
