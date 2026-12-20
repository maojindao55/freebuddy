/**
 * Pure presentation model for the Chat page scheduled-send pill and bottom sheets.
 */

import type {
  RemoteId,
  RemoteScheduledSendItem,
  RemoteScheduledSendTriggerKind
} from "../protocol/remote.generated";
import type { UsageState } from "./usageFlow";

export const SCHEDULED_SEND_PRESET_MINUTES = [15, 30, 60, 120, 300] as const;
export const SCHEDULED_SEND_RESET_BUFFER_MS = 60_000;

export type ScheduledPillTone = "default" | "brand" | "warn" | "danger" | "neutral";

export interface ArmedScheduleDraft {
  readonly triggerKind: RemoteScheduledSendTriggerKind;
  readonly delayMs?: number;
  readonly fireAtMs: number;
}

export interface ScheduledSendPillView {
  readonly visible: boolean;
  readonly mode: "idle" | "armed" | "active";
  readonly tone: ScheduledPillTone;
  readonly text: string;
  readonly timePart: string;
  readonly showSpinner: boolean;
  readonly showArrow: boolean;
  readonly showClear: boolean;
  readonly ariaLabel: string;
}

export interface ScheduledSendPresetOption {
  readonly minutes: number;
  readonly label: string;
  readonly timeText: string;
  readonly selected: boolean;
}

export interface ScheduledSendQuotaResetView {
  readonly visible: boolean;
  readonly targetMs: number;
  readonly timeText: string;
  readonly desc: string;
}

export interface ScheduledSendPickerSheetView {
  readonly open: boolean;
  readonly presets: readonly ScheduledSendPresetOption[];
  readonly quotaReset: ScheduledSendQuotaResetView;
  readonly customDate: string;
  readonly customTime: string;
  readonly customMinDate: string;
  readonly customLabel: string;
  readonly customError: string;
  readonly busy: boolean;
  readonly submitLabel: string;
}

export interface ScheduledSendDetailSheetView {
  readonly open: boolean;
  readonly taskId: string;
  readonly status: RemoteScheduledSendItem["status"] | "";
  readonly statusTone: ScheduledPillTone;
  readonly badgeText: string;
  readonly targetTimeText: string;
  readonly content: string;
  readonly attachmentSummary: string;
  readonly errorText: string;
  readonly noteText: string;
  readonly primaryLabel: string;
  readonly canAct: boolean;
  readonly canSendNow: boolean;
  readonly busy: boolean;
}

export interface ChatScheduledSendView {
  readonly pill: ScheduledSendPillView;
  readonly pickerSheet: ScheduledSendPickerSheetView;
  readonly detailSheet: ScheduledSendDetailSheetView;
  readonly composerPlaceholder: string;
}

export const EMPTY_CHAT_SCHEDULED_SEND: ChatScheduledSendView = {
  pill: {
    visible: false,
    mode: "idle",
    tone: "default",
    text: "",
    timePart: "",
    showSpinner: false,
    showArrow: false,
    showClear: false,
    ariaLabel: "定时发送"
  },
  pickerSheet: {
    open: false,
    presets: [],
    quotaReset: { visible: false, targetMs: 0, timeText: "", desc: "" },
    customDate: "",
    customTime: "",
    customMinDate: "",
    customLabel: "",
    customError: "",
    busy: false,
    submitLabel: "按此时间发送"
  },
  detailSheet: {
    open: false,
    taskId: "",
    status: "",
    statusTone: "brand",
    badgeText: "",
    targetTimeText: "",
    content: "",
    attachmentSummary: "",
    errorText: "",
    noteText: "",
    primaryLabel: "立即发送",
    canAct: false,
    canSendNow: false,
    busy: false
  },
  composerPlaceholder: ""
};

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function formatLocalDateInput(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function formatLocalTimeInput(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function parseLocalDateTimeMs(dateStr: string, timeStr: string): number | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(timeStr.trim());
  if (!dateMatch || !timeMatch) return null;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function formatScheduledClock(targetMs: number, nowMs: number, withPrefix = false): string {
  const date = new Date(targetMs);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date(nowMs);
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const targetDay = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const nowDay = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const dayDiff = Math.round((targetDay - nowDay) / 86_400_000);
  if (dayDiff === 0) return withPrefix ? `今天 ${hhmm}` : hhmm;
  if (dayDiff === 1) return `明天 ${hhmm}`;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`;
}

export function formatScheduledCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}:${pad2(minutes)}:${pad2(seconds)}`;
  return `${pad2(minutes)}:${pad2(seconds)}`;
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
    return lower.includes(normalized);
  });
}

/** Picks earliest future reset time (preferring exhausted windows) + 1 min buffer. */
export function pickQuotaResetTargetMs(
  usageState: UsageState,
  agentId: RemoteId | undefined,
  modelName: string | undefined,
  nowMs: number
): number | null {
  const summary = usageState.summary;
  if (!summary || !agentId) return null;
  const provider = summary.providers.find(
    (item) => (item.status === "ok" || item.status === "expired") && item.agentIds.includes(agentId)
  );
  if (!provider) return null;
  const groups = Array.from(new Set(provider.windows.map((w) => w.group).filter((g): g is string => Boolean(g))));
  const matchedGroup = groups.length > 1 && modelName ? matchGroupName(groups, modelName) : undefined;
  const scoped = matchedGroup
    ? provider.windows.filter((w) => w.group === matchedGroup)
    : provider.windows;
  const poolSource = scoped.length > 0 ? scoped : provider.windows;
  const candidates = poolSource
    .map((w) => ({
      resetMs: w.resetAt ? Date.parse(w.resetAt) : Number.NaN,
      exhausted: w.leftPercent <= 0
    }))
    .filter((entry) => Number.isFinite(entry.resetMs) && entry.resetMs > nowMs);
  if (candidates.length === 0) return null;
  const exhausted = candidates.filter((entry) => entry.exhausted);
  const pool = exhausted.length > 0 ? exhausted : candidates;
  const earliest = Math.min(...pool.map((entry) => entry.resetMs));
  return earliest + SCHEDULED_SEND_RESET_BUFFER_MS;
}

function presetLabel(minutes: number): string {
  return minutes >= 60 ? `${minutes / 60} 小时后` : `${minutes} 分钟后`;
}

export function buildScheduledSendView(input: {
  readonly canSend: boolean;
  readonly unsupported: boolean;
  readonly entry: RemoteScheduledSendItem | null;
  readonly busy: boolean;
  readonly armed: ArmedScheduleDraft | null;
  readonly pickerOpen: boolean;
  readonly detailOpen: boolean;
  readonly customDate: string;
  readonly customTime: string;
  readonly customError: string;
  readonly hasDraft: boolean;
  readonly nowMs: number;
  readonly usageState: UsageState;
  readonly agentId?: RemoteId;
  readonly modelName?: string;
}): ChatScheduledSendView {
  if (input.unsupported) {
    return EMPTY_CHAT_SCHEDULED_SEND;
  }

  const entry = input.entry;
  const visible = entry !== null || input.canSend;
  if (!visible) {
    return EMPTY_CHAT_SCHEDULED_SEND;
  }

  let pill: ScheduledSendPillView;
  let composerPlaceholder = "";

  if (entry !== null) {
    const fireMs = Date.parse(entry.fireAt);
    const clock = Number.isFinite(fireMs) ? formatScheduledClock(fireMs, input.nowMs) : "";
    const countdown = Number.isFinite(fireMs) ? formatScheduledCountdown(fireMs - input.nowMs) : "";
    switch (entry.status) {
      case "waiting":
        pill = {
          visible: true,
          mode: "active",
          tone: "warn",
          text: "等待回复后发送",
          timePart: "",
          showSpinner: false,
          showArrow: true,
          showClear: false,
          ariaLabel: "等待当前回复结束后发送，点击查看详情"
        };
        break;
      case "sending":
        pill = {
          visible: true,
          mode: "active",
          tone: "neutral",
          text: "定时发送中…",
          timePart: "",
          showSpinner: true,
          showArrow: false,
          showClear: false,
          ariaLabel: "定时消息正在发送"
        };
        break;
      case "failed":
        pill = {
          visible: true,
          mode: "active",
          tone: "danger",
          text: "定时发送失败 · 查看",
          timePart: "",
          showSpinner: false,
          showArrow: false,
          showClear: false,
          ariaLabel: "定时发送失败，点击查看或重试"
        };
        break;
      case "missed":
        pill = {
          visible: true,
          mode: "active",
          tone: "warn",
          text: "定时已错过 · 查看",
          timePart: "",
          showSpinner: false,
          showArrow: false,
          showClear: false,
          ariaLabel: "定时消息已错过，点击查看或重试"
        };
        break;
      default:
        pill = {
          visible: true,
          mode: "active",
          tone: "brand",
          text: clock ? `${clock} 发 · ${countdown}` : `定时 · ${countdown}`,
          timePart: clock,
          showSpinner: false,
          showArrow: true,
          showClear: false,
          ariaLabel: `已计划 ${clock} 发送，点击管理`
        };
    }
  } else if (input.armed !== null) {
    const armedClock = formatScheduledClock(input.armed.fireAtMs, input.nowMs);
    pill = {
      visible: true,
      mode: "armed",
      tone: "brand",
      text: `${armedClock} 定时发`,
      timePart: armedClock,
      showSpinner: false,
      showArrow: false,
      showClear: true,
      ariaLabel: `已选中 ${armedClock} 定时发送，点击更换或点右侧取消`
    };
    composerPlaceholder = `输入将在 ${armedClock} 发送的消息…`;
  } else {
    pill = {
      visible: true,
      mode: "idle",
      tone: input.pickerOpen ? "brand" : "default",
      text: "定时发送",
      timePart: "",
      showSpinner: false,
      showArrow: false,
      showClear: false,
      ariaLabel: "设置定时发送"
    };
  }

  const quotaTargetMs = pickQuotaResetTargetMs(input.usageState, input.agentId, input.modelName, input.nowMs);
  const quotaReset: ScheduledSendQuotaResetView = quotaTargetMs !== null
    ? {
        visible: true,
        targetMs: quotaTargetMs,
        timeText: formatScheduledClock(quotaTargetMs, input.nowMs, true),
        desc: `预计${formatScheduledClock(quotaTargetMs, input.nowMs, true)} 发出（含 1 分钟缓冲）`
      }
    : { visible: false, targetMs: 0, timeText: "", desc: "" };

  const presets: ScheduledSendPresetOption[] = SCHEDULED_SEND_PRESET_MINUTES.map((minutes) => {
    const targetMs = input.nowMs + minutes * 60_000;
    const isSelected = input.armed?.triggerKind === "delay" && input.armed.delayMs === minutes * 60_000;
    return {
      minutes,
      label: presetLabel(minutes),
      timeText: formatScheduledClock(targetMs, input.nowMs),
      selected: isSelected
    };
  });

  const parsedCustom = parseLocalDateTimeMs(input.customDate, input.customTime);
  const pickerSheet: ScheduledSendPickerSheetView = {
    open: input.canSend && input.pickerOpen && entry === null,
    presets,
    quotaReset,
    customDate: input.customDate,
    customTime: input.customTime,
    customMinDate: formatLocalDateInput(input.nowMs),
    customLabel: parsedCustom !== null ? formatScheduledClock(parsedCustom, input.nowMs, true) : `${input.customDate} ${input.customTime}`,
    customError: input.customError,
    busy: input.busy,
    submitLabel: input.hasDraft ? "按此时刻提交定时" : "设为此发送时间"
  };

  let detailSheet = EMPTY_CHAT_SCHEDULED_SEND.detailSheet;
  if (entry !== null && input.detailOpen) {
    const fireMs = Date.parse(entry.fireAt);
    const targetTimeText = Number.isFinite(fireMs) ? formatScheduledClock(fireMs, input.nowMs, true) : "";
    const countdown = Number.isFinite(fireMs) ? formatScheduledCountdown(fireMs - input.nowMs) : "";
    let statusTone: ScheduledPillTone = "brand";
    let badgeText = countdown ? `${countdown} 后发送` : "待发送";
    let primaryLabel = "立即发送";
    switch (entry.status) {
      case "waiting":
        statusTone = "warn";
        badgeText = "等待当前回复结束";
        break;
      case "sending":
        statusTone = "neutral";
        badgeText = "正在发送…";
        break;
      case "failed":
        statusTone = "danger";
        badgeText = "发送失败";
        primaryLabel = "重试发送";
        break;
      case "missed":
        statusTone = "warn";
        badgeText = "已错过发送时间";
        primaryLabel = "立即补发";
        break;
    }
    const attachmentCount = entry.attachments?.length ?? 0;
    const attachmentSummary = attachmentCount > 0
      ? `含 ${attachmentCount} 个附件：${entry.attachments!.map((a) => a.name).join("、")}`
      : "";
    const canAct = input.canSend && entry.status !== "sending" && !input.busy;
    detailSheet = {
      open: true,
      taskId: entry.taskId,
      status: entry.status,
      statusTone,
      badgeText,
      targetTimeText,
      content: entry.content,
      attachmentSummary,
      errorText: entry.error ?? "",
      noteText: "需保持电脑在线且未休眠；若当时会话仍在回复会自动顺延",
      primaryLabel,
      canAct,
      canSendNow: canAct,
      busy: input.busy
    };
  }

  return {
    pill,
    pickerSheet,
    detailSheet,
    composerPlaceholder
  };
}
