import type {
  DailyWorkBrief,
  DailyWorkBriefItem,
  DailyWorkBriefItemKind
} from "@/services/cli/types";

export interface DailyBriefDateNavEntry {
  localDate: string;
  brief: DailyWorkBrief | null;
}

export interface BriefReadingPosition {
  date: string;
  itemId: string;
  scrollTop: number;
  doneExpanded: boolean;
  warningExpanded: boolean;
  settingsOpen: boolean;
}

export interface DailyBriefRequest {
  key: number;
  date?: string;
  restore?: BriefReadingPosition;
}

export type OpenBriefConversation = (
  conversationId: string,
  messageId?: string,
  position?: BriefReadingPosition
) => void;

export interface DailyBriefMarkdownLabels {
  dateLabel: string;
  followUpSection: string;
  doneSection: string;
  kindLabel: (kind: DailyWorkBriefItemKind) => string;
  nextStep: (next: string) => string;
  metricsLine: string;
}

const FOLLOW_UP_ORDER: Record<DailyWorkBriefItemKind, number> = {
  blocked: 0,
  progress: 1,
  done: 2
};

/**
 * Filter unfinished items and place blocked work ahead of in-progress work.
 */
export function sortFollowUpItems(
  items: readonly DailyWorkBriefItem[]
): DailyWorkBriefItem[] {
  return items
    .filter((item) => item.kind !== "done")
    .sort((a, b) => FOLLOW_UP_ORDER[a.kind] - FOLLOW_UP_ORDER[b.kind]);
}

/**
 * Build the sidebar date list once data has loaded, keeping ungenerated dates
 * sorted chronologically and hiding empty placeholder rows when there is no history.
 */
export function buildDateNavEntries(
  briefs: readonly DailyWorkBrief[],
  activeDate: string,
  options: { loaded: boolean; isActiveRunning: boolean; activeBrief?: DailyWorkBrief | null }
): DailyBriefDateNavEntry[] {
  if (!options.loaded) return [];
  const entries: DailyBriefDateNavEntry[] = briefs.map((brief) => ({
    localDate: brief.localDate,
    brief
  }));
  const hasActive = entries.some((entry) => entry.localDate === activeDate);
  const activeBrief = options.activeBrief?.localDate === activeDate ? options.activeBrief : null;
  if (!hasActive && (entries.length > 0 || options.isActiveRunning || activeBrief)) {
    entries.push({ localDate: activeDate, brief: activeBrief });
    entries.sort((a, b) => b.localDate.localeCompare(a.localDate));
  }
  return entries;
}

function formatMarkdownItem(
  item: DailyWorkBriefItem,
  labels: DailyBriefMarkdownLabels
): string[] {
  const detail = item.detail ? `: ${item.detail}` : "";
  const lines = [
    `- **[${labels.kindLabel(item.kind)}] ${item.title}**${detail}`
  ];
  if (item.next) {
    lines.push(`  - ${labels.nextStep(item.next)}`);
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

/**
 * Serialize a daily brief into clean Markdown for standups or notes.
 */
export function formatBriefMarkdown(
  brief: DailyWorkBrief,
  labels: DailyBriefMarkdownLabels
): string {
  const lines: string[] = [`# ${labels.dateLabel} (${brief.localDate})`];
  if (brief.headline) {
    lines.push("", `## ${brief.headline}`);
  }
  if (brief.summary) {
    lines.push("", brief.summary);
  }
  if (labels.metricsLine) {
    lines.push("", `> ${labels.metricsLine}`);
  }

  const followUp = sortFollowUpItems(brief.items);
  if (followUp.length > 0) {
    lines.push("", `### ${labels.followUpSection}`, "");
    for (const item of followUp) {
      lines.push(...formatMarkdownItem(item, labels));
    }
  }

  const done = brief.items.filter((item) => item.kind === "done");
  if (done.length > 0) {
    lines.push("", `### ${labels.doneSection}`, "");
    for (const item of done) {
      lines.push(...formatMarkdownItem(item, labels));
    }
  }

  return lines.join("\n");
}

export interface DailyBriefPlainTextLabels extends DailyBriefMarkdownLabels {
  plainHeader: string;
}

/**
 * Serialize a daily brief into chat-friendly plain text without Markdown punctuation.
 */
export function formatBriefPlainText(
  brief: DailyWorkBrief,
  labels: DailyBriefPlainTextLabels,
  mode: "full" | "short" = "full"
): string {
  const short = mode === "short";
  const lines: string[] = [labels.plainHeader];
  if (brief.headline) {
    lines.push(brief.headline);
  }
  if (brief.summary && (!short || !brief.headline || !brief.items.length)) {
    lines.push("", brief.summary);
  }

  const followUp = sortFollowUpItems(brief.items);
  if (followUp.length > 0) {
    lines.push("", labels.followUpSection);
    followUp.forEach((item, index) => {
      lines.push(
        `${index + 1}. [${labels.kindLabel(item.kind)}] ${item.title}`
      );
      if (item.detail && (!short || !item.next)) {
        lines.push(`   ${item.detail}`);
      }
      if (item.next) {
        lines.push(`   → ${labels.nextStep(item.next)}`);
      }
    });
  }

  const done = brief.items.filter((item) => item.kind === "done");
  if (done.length > 0) {
    lines.push("", labels.doneSection);
    for (const item of done) {
      lines.push(
        !short && item.detail ? `• ${item.title} — ${item.detail}` : `• ${item.title}`
      );
    }
  }

  if (!short && labels.metricsLine) {
    lines.push("", `— ${labels.metricsLine}`);
  }

  return lines.join("\n");
}
