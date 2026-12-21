export type DailyWorkBriefStatus =
  | "idle"
  | "running"
  | "ready"
  | "empty"
  | "error";

export type DailyWorkBriefSource = "rule" | "llm";

export type DailyWorkBriefItemKind = "done" | "progress" | "blocked";

export interface DailyWorkBriefItem {
  id: string;
  kind: DailyWorkBriefItemKind;
  title: string;
  detail: string;
  /** Suggested next step for unfinished items. */
  next?: string;
  conversationId?: string;
  conversationTitle?: string;
  agentName?: string;
  /** Conversation topic id when the item maps to a stored digest topic. */
  topicId?: string;
  /** Message to scroll to when opening the conversation. */
  startMessageId?: string;
  files: string[];
}

export interface DailyWorkBriefMetrics {
  /** User requests (turns) started that day. */
  requestCount: number;
  conversationCount: number;
  /** Distinct files edited that day. */
  fileCount: number;
  /** Summed from per-run metrics; includes cached context, so it dwarfs output. */
  inputTokens: number;
  outputTokens: number;
  agents: Array<{ name: string; requestCount: number }>;
}

/**
 * Why the brief fell back to rule aggregation:
 * - no_provider: no BYOK provider configured
 * - llm_failed: provider call or parsing failed (see `warningDetail`)
 */
export type DailyWorkBriefWarning = "no_provider" | "llm_failed";

export interface DailyWorkBrief {
  id: string;
  /** Empty string means the local desktop owner. */
  ownerId: string;
  localDate: string;
  status: DailyWorkBriefStatus;
  source: DailyWorkBriefSource;
  headline: string;
  summary: string;
  items: DailyWorkBriefItem[];
  metrics: DailyWorkBriefMetrics;
  conversationCount: number;
  warning?: DailyWorkBriefWarning;
  warningDetail?: string;
  error?: string;
  notifiedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type DailyWorkBriefScope = "yesterday" | "today";

export interface DailyWorkBriefConfig {
  enabled: boolean;
  /**
   * yesterday: at `timeLocal`, summarize the previous day.
   * today: at `timeLocal`, summarize the current day so far.
   */
  scope: DailyWorkBriefScope;
  timeLocal: string;
  notify: boolean;
}

export interface DailyWorkBriefConfigState {
  config: DailyWorkBriefConfig;
  availability: {
    hasAvailableProvider: boolean;
    resolvedProviderId?: string;
    resolvedProviderName?: string;
    resolvedModel?: string;
  };
}

export interface DailyWorkBriefChangedEvent {
  localDate: string;
  status: DailyWorkBriefStatus;
  source: DailyWorkBriefSource;
  updatedAt: string;
}

export type ConversationShareTopicStatus =
  | "done"
  | "open"
  | "blocked"
  | "abandoned";

export interface ConversationShareTopic {
  id: string;
  title: string;
  status: ConversationShareTopicStatus;
  turns: number;
}

export interface ConversationShareSummary {
  conversationId: string;
  title: string;
  agentName: string;
  adapter: string;
  model?: string;
  seconds: number;
  tokens: number;
  turns: number;
  files: number;
  source: "llm" | "rule";
  topics: ConversationShareTopic[];
}
