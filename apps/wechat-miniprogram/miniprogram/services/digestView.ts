/**
 * Presentation of `conversation.digest` for the chat left-edge micro tick-rail,
 * right floating scrub preview card, and half-screen Bottom Sheet.
 */

import type {
  ConversationDigestSummary,
  ConversationTopicStatus
} from "../protocol/remote.generated";
import { previewText } from "../utils/view";
import type { DigestEntry } from "./digestFlow";

export const MIN_TOPICS_TO_SHOW = 2;
export const MAX_VISIBLE_TICKS = 12;

export type DigestTickScale = "normal" | "near" | "active";

export interface DigestTickView {
  readonly topicIndex: number;
  readonly topicId: string;
  readonly status: ConversationTopicStatus;
  readonly isActive: boolean;
  readonly scale: DigestTickScale;
}

export interface DigestPreviewView {
  readonly topicId: string;
  readonly indexLabel: string;
  readonly title: string;
  readonly summary: string;
  readonly status: ConversationTopicStatus;
  readonly statusLabel: string;
  readonly turnLabel: string;
  readonly filesText: string;
}

export interface DigestTopicView {
  readonly topicId: string;
  readonly index: number;
  readonly title: string;
  readonly summary: string;
  readonly status: ConversationTopicStatus;
  readonly statusLabel: string;
  readonly turnLabel: string;
  readonly filesText: string;
  readonly startMessageId: string;
  readonly isCurrent: boolean;
  readonly inWindow: boolean;
}

export interface DigestRailView {
  readonly visible: boolean;
  readonly totalTopics: number;
  readonly scrubbing: boolean;
  readonly ticks: readonly DigestTickView[];
  readonly preview: DigestPreviewView | null;
}

export interface DigestSheetView {
  readonly open: boolean;
  readonly loading: boolean;
  readonly title: string;
  readonly count: number;
  readonly sourceLabel: string;
  readonly isLlm: boolean;
  readonly isBusy: boolean;
  readonly hint: string;
  readonly jumpingTopicId: string;
  readonly topics: readonly DigestTopicView[];
}

export const EMPTY_DIGEST_RAIL: DigestRailView = {
  visible: false,
  totalTopics: 0,
  scrubbing: false,
  ticks: [],
  preview: null
};

export const EMPTY_DIGEST_SHEET: DigestSheetView = {
  open: false,
  loading: false,
  title: "需求目录",
  count: 0,
  sourceLabel: "本地目录",
  isLlm: false,
  isBusy: false,
  hint: "",
  jumpingTopicId: "",
  topics: []
};

const STATUS_LABELS: Record<ConversationTopicStatus, string> = {
  open: "进行中",
  done: "已完成",
  blocked: "阻塞",
  abandoned: "已放弃"
};

function formatFilesText(files: readonly string[]): string {
  if (files.length === 0) return "";
  const cleaned = files
    .map((file) => previewText(file, 64))
    .filter(Boolean);
  if (cleaned.length === 0) return "";
  const head = cleaned.slice(0, 2).join(", ");
  return cleaned.length > 2 ? `${head} +${cleaned.length - 2}` : head;
}

export function sampleTickIndices(total: number, maxTicks = MAX_VISIBLE_TICKS): number[] {
  if (total <= 0) return [];
  if (total <= maxTicks) {
    return Array.from({ length: total }, (_, idx) => idx);
  }
  const indices: number[] = [];
  for (let i = 0; i < maxTicks; i += 1) {
    indices.push(Math.round((i * (total - 1)) / (maxTicks - 1)));
  }
  return indices;
}

function closestTickPosition(tickIndices: readonly number[], targetIndex: number): number {
  let bestPos = 0;
  let bestDist = Infinity;
  for (let pos = 0; pos < tickIndices.length; pos += 1) {
    const dist = Math.abs(tickIndices[pos] - targetIndex);
    if (dist < bestDist) {
      bestDist = dist;
      bestPos = pos;
    }
  }
  return bestPos;
}

function hintForDigest(digest: ConversationDigestSummary | null): string {
  if (!digest || digest.status !== "error" || !digest.error) return "";
  return digest.error === "no_provider"
    ? "桌面端未配置总结模型，当前展示本地轮次目录"
    : "上次整理未完成，当前展示已有目录";
}

export interface DigestViewInput {
  readonly entry: DigestEntry;
  readonly sheetOpen: boolean;
  readonly activeTopicIndex: number | null;
  readonly scrubTopicIndex: number | null;
  readonly jumpingTopicId: string;
  readonly loadedMessageIds: ReadonlySet<string>;
}

export function buildDigestView(input: DigestViewInput): {
  readonly digestRail: DigestRailView;
  readonly digestSheet: DigestSheetView;
} {
  const digest = input.entry.unsupported ? null : input.entry.digest;
  const rawTopics = digest?.topics ?? [];
  const total = rawTopics.length;
  const visible = total >= MIN_TOPICS_TO_SHOW;

  if (total === 0) {
    return {
      digestRail: EMPTY_DIGEST_RAIL,
      digestSheet: EMPTY_DIGEST_SHEET
    };
  }

  const currentTopicIndex =
    input.activeTopicIndex !== null &&
    input.activeTopicIndex >= 0 &&
    input.activeTopicIndex < total
      ? input.activeTopicIndex
      : total - 1;

  const scrubIndex =
    visible &&
    input.scrubTopicIndex !== null &&
    input.scrubTopicIndex >= 0 &&
    input.scrubTopicIndex < total
      ? input.scrubTopicIndex
      : null;

  const topicViews: DigestTopicView[] = rawTopics.map((topic, index) => {
    const title = previewText(topic.title, 120) || `需求 #${index + 1}`;
    const rawSummary = previewText(topic.summary, 200);
    const summary = rawSummary && rawSummary !== title ? rawSummary : "";
    return {
      topicId: topic.topicId,
      index,
      title,
      summary,
      status: topic.status,
      statusLabel: STATUS_LABELS[topic.status] ?? "进行中",
      turnLabel: topic.turnCount > 1 ? `${topic.turnCount} 轮` : "",
      filesText: formatFilesText(topic.files),
      startMessageId: topic.startMessageId,
      isCurrent: index === currentTopicIndex,
      inWindow: input.loadedMessageIds.has(topic.startMessageId)
    };
  });

  let digestRail: DigestRailView = EMPTY_DIGEST_RAIL;
  if (visible) {
    const tickIndices = sampleTickIndices(total, MAX_VISIBLE_TICKS);
    const highlightTarget = scrubIndex !== null ? scrubIndex : currentTopicIndex;
    const highlightPos = closestTickPosition(tickIndices, highlightTarget);

    const ticks: DigestTickView[] = tickIndices.map((topicIndex, pos) => {
      const topic = rawTopics[topicIndex];
      const dist = Math.abs(pos - highlightPos);
      const scale: DigestTickScale =
        scrubIndex === null ? "normal" : dist === 0 ? "active" : dist === 1 ? "near" : "normal";
      return {
        topicIndex,
        topicId: topic.topicId,
        status: topic.status,
        isActive: pos === highlightPos,
        scale
      };
    });

    const previewTopic = scrubIndex !== null ? topicViews[scrubIndex] : null;
    const preview: DigestPreviewView | null = previewTopic
      ? {
          topicId: previewTopic.topicId,
          indexLabel: `${scrubIndex! + 1} / ${total}`,
          title: previewTopic.title,
          summary: previewTopic.summary,
          status: previewTopic.status,
          statusLabel: previewTopic.statusLabel,
          turnLabel: previewTopic.turnLabel,
          filesText: previewTopic.filesText
        }
      : null;

    digestRail = {
      visible: true,
      totalTopics: total,
      scrubbing: scrubIndex !== null,
      ticks,
      preview
    };
  }

  const isLlm = digest?.source === "llm";
  const digestSheet: DigestSheetView = {
    open: input.sheetOpen && visible,
    loading: input.entry.loading,
    title: "需求目录",
    count: total,
    sourceLabel: isLlm ? "Butler 整理" : "本地目录",
    isLlm,
    isBusy: digest?.status === "running" || digest?.status === "queued",
    hint: hintForDigest(digest),
    jumpingTopicId: input.jumpingTopicId,
    topics: topicViews
  };

  return { digestRail, digestSheet };
}
