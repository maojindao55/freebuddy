/**
 * Mini-program page view models.
 *
 * Pages are intentionally dumb: they render the object these builders return and forward taps to
 * a controller. Everything that decides "what does this state mean to the operator" — tone,
 * labels, empty/loading/offline/terminal messaging, whether an action is even offered — lives
 * here, where it is a pure function of the store state and can be unit-tested without WeChat.
 *
 * Chat text is bounded and rendered through native text nodes or inert Markdown blocks.
 * Write controls derive their availability from the App-owned write gate.
 */

import type { ConversationListState } from "../stores/conversationStore";
import type { ConnectionState } from "../stores/connectionStore";
import type { HostState } from "../stores/hostStore";
import type { MessageStoreState, MessageThreadState } from "../stores/messageStore";
import type { RunStoreState, TrackedDecision, TrackedRun } from "../stores/runStore";
import type {
  AgentPresentation,
  AgentSummary,
  AttachmentKind,
  ConversationUnreadKind,
  MessageAttachment,
  MessageSummary,
  ProjectSummary,
  RemoteId
} from "../protocol/remote.generated";
import { MAX_MESSAGE_ATTACHMENTS } from "../protocol/remote.generated";
import type { ConnectionStatus } from "../services/relaySocket";
import type { DraftAttachmentItem, SendPhase, SendState } from "../services/sendFlow";
import type { DecisionActionState, StopActionState } from "../services/actionFlow";
import { compareConversationsByActivity, conversationActivityTimestamp } from "../utils/order";
import { displayConversationTitle, formatClock, formatConversationClock, previewText, shortId, type Tone } from "../utils/view";
import { parseMarkdown, type MarkdownBlock } from "../utils/markdown";
import { agentAvatarSrc, inferAgentIconKey } from "../utils/agentAvatar";
import { BUTLER_AGENT_ID, BUTLER_ICON_KEY, type ButlerWorkbenchTab } from "./butlerView";

export { displayConversationTitle };

/** Routes are constants so a page cannot navigate to an arbitrary path. */
export const ROUTES = {
  login: "/pages/index/index",
  pairing: "/pages/pairing/pairing",
  home: "/pages/home/home",
  brief: "/pages/brief/brief",
  butler: "/pages/butler/butler",
  conversations: "/pages/conversations/conversations",
  settings: "/pages/settings/settings",
  computers: "/pages/computers/computers",
  chat: "/pages/chat/chat"
} as const;

export type RouteName = keyof typeof ROUTES;

export const MAX_ROUTE_ID_CHARS = 128;
const BRIEF_DATE_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

export function routeTo(name: RouteName): string {
  return ROUTES[name];
}

export function briefRoute(localDate?: string): string {
  if (typeof localDate === "string" && BRIEF_DATE_PATTERN.test(localDate)) {
    return `${ROUTES.brief}?date=${encodeURIComponent(localDate)}`;
  }
  return ROUTES.brief;
}

export function butlerRoute(tab?: ButlerWorkbenchTab, dispatchId?: RemoteId): string {
  const params: string[] = [];
  if (tab === "chats" || tab === "inbox" || tab === "dispatches" || tab === "memory") {
    params.push(`tab=${encodeURIComponent(tab)}`);
  }
  if (typeof dispatchId === "string" && dispatchId.length > 0 && dispatchId.length <= MAX_ROUTE_ID_CHARS) {
    params.push(`dispatchId=${encodeURIComponent(dispatchId)}`);
  }
  return params.length > 0 ? `${ROUTES.butler}?${params.join("&")}` : ROUTES.butler;
}

export function chatRoute(conversationId: RemoteId, messageId?: RemoteId): string {
  const base = `${ROUTES.chat}?conversationId=${encodeURIComponent(conversationId)}`;
  if (typeof messageId === "string" && messageId.length > 0 && messageId.length <= MAX_ROUTE_ID_CHARS) {
    return `${base}&messageId=${encodeURIComponent(messageId)}`;
  }
  return base;
}

function readBoundedQueryId(query: Record<string, unknown> | undefined, key: string): RemoteId | null {
  const raw = query?.[key];
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  // WeChat decodes query values, but a router that did not would leave `%xx` escapes behind; undo
  // them defensively and fall back to the raw value if it is not valid percent-encoding.
  let value = raw;
  if (/%[0-9A-Fa-f]{2}/.test(raw)) {
    try {
      value = decodeURIComponent(raw);
    } catch {
      value = raw;
    }
  }
  if (value.length === 0 || value.length > MAX_ROUTE_ID_CHARS) {
    return null;
  }
  return value;
}

/**
 * Reads the conversation id out of a page query. Bounded and type-checked, so a hand-typed or
 * truncated query cannot become an RPC parameter the protocol would reject anyway.
 */
export function readConversationId(query: Record<string, unknown> | undefined): RemoteId | null {
  return readBoundedQueryId(query, "conversationId");
}

/** Reads an optional message anchor id from a chat deep-link query. */
export function readMessageId(query: Record<string, unknown> | undefined): RemoteId | null {
  return readBoundedQueryId(query, "messageId");
}

/** Reads an optional YYYY-MM-DD localDate from a daily brief page query. */
export function readBriefDate(query: Record<string, unknown> | undefined): string | null {
  const value = readBoundedQueryId(query, "date");
  return value && BRIEF_DATE_PATTERN.test(value) ? value : null;
}

/** Reads an optional active tab from a Butler workbench query. */
export function readButlerTab(query: Record<string, unknown> | undefined): ButlerWorkbenchTab | null {
  const value = readBoundedQueryId(query, "tab");
  return value === "chats" || value === "inbox" || value === "dispatches" || value === "memory" ? value : null;
}

/** Reads an optional dispatchId from a Butler workbench query (auto-opens Worktree inspector). */
export function readButlerDispatchId(query: Record<string, unknown> | undefined): RemoteId | null {
  return readBoundedQueryId(query, "dispatchId");
}

/** True when the transport can actually carry a read right now. */
export function canReadConnection(status: ConnectionStatus): boolean {
  return status === "online";
}

export interface ConnectionBanner {
  readonly status: ConnectionStatus;
  readonly tone: Tone;
  readonly label: string;
  readonly detail: string;
  /** Offers an explicit retry: only meaningful for transient states. */
  readonly canReconnect: boolean;
  /** The operator must supply/refresh a credential before anything else can work. */
  readonly needsCredential: boolean;
  /** Terminal states stop automatic retrying, so the UI must say so. */
  readonly terminal: boolean;
  /** Transient states float over the page so a flapping connection never shifts the layout. */
  readonly floating: boolean;
}

const CONNECTING_LABEL = "正在连接…";

export function buildConnectionBanner(state: ConnectionState): ConnectionBanner {
  const banner = connectionBannerFor(state);
  return { ...banner, floating: !banner.terminal };
}

function connectionBannerFor(state: ConnectionState): Omit<ConnectionBanner, "floating"> {
  const base = { status: state.status, detail: state.reasonMessage } as const;
  switch (state.status) {
    case "online":
      return {
        ...base,
        tone: "ok",
        label: "已连接",
        detail: state.resyncRequired ? "连接正常，正在重新获取快照" : "实时连接正常",
        canReconnect: false,
        needsCredential: false,
        terminal: false
      };
    // A weak network cycles backoff → connecting → authenticating within seconds; one label and
    // tone for all three keeps the banner from flickering between wordings and colours.
    case "connecting":
    case "authenticating":
      return { ...base, tone: "neutral", label: CONNECTING_LABEL, detail: "", canReconnect: false, needsCredential: false, terminal: false };
    case "backoff":
      return {
        ...base,
        tone: "neutral",
        label: CONNECTING_LABEL,
        detail:
          state.nextRetryInMs === null
            ? state.reasonMessage
            : `${state.reasonMessage}（约 ${Math.max(1, Math.ceil(state.nextRetryInMs / 1000))} 秒后重试）`,
        canReconnect: true,
        needsCredential: false,
        terminal: false
      };
    case "offline":
      return { ...base, tone: "error", label: "已离线", canReconnect: true, needsCredential: false, terminal: false };
    case "signedOut":
      return { ...base, tone: "neutral", label: "未连接", canReconnect: false, needsCredential: true, terminal: true };
    case "forbidden":
      return { ...base, tone: "error", label: "凭证被拒绝", canReconnect: false, needsCredential: true, terminal: true };
    case "incompatible":
      return { ...base, tone: "error", label: "协议版本不兼容", canReconnect: false, needsCredential: false, terminal: true };
    default:
      return { ...base, tone: "neutral", label: "状态未知", canReconnect: false, needsCredential: false, terminal: false };
  }
}

export interface HomeMetricView {
  readonly label: string;
  readonly value: string;
  readonly active?: boolean;
}

export interface HomeRowView {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
}

export interface HomeTaskRowView extends HomeRowView {
  readonly conversationId: string | null;
  readonly canOpen: boolean;
  readonly route: string;
}

/** A pending decision row; the action fields are inert unless `HomeView.canWrite` is true. */
export interface HomeDecisionRowView extends HomeRowView {
  readonly kind: "permission" | "authentication";
  readonly conversationId: string;
  readonly canRespond: boolean;
  readonly canConfirm: boolean;
  readonly submitting: boolean;
  readonly unknown: boolean;
  readonly actionHint: string;
}

export interface ConversationAgentView {
  readonly name: string;
  readonly iconKey?: string;
  readonly iconSrc: string;
}

export interface HomeRunRowView extends HomeRowView {
  readonly conversationId: string;
  readonly route: string;
  readonly projectName: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly isRunning: boolean;
  readonly hasPendingDecision: boolean;
  readonly agent: ConversationAgentView;
}

export interface HomeUnreadRowView extends HomeRowView {
  readonly conversationId: string;
  readonly route: string;
  readonly projectName: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly unreadKind: ConversationUnreadKind;
  readonly unreadLabel: string;
  readonly hasPendingDecision: boolean;
  readonly agent: ConversationAgentView;
}

export interface HomeRecentRowView extends HomeRowView {
  readonly conversationId: string;
  readonly route: string;
  readonly projectName: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly agent: ConversationAgentView;
}

export interface HomeView {
  readonly banner: ConnectionBanner;
  readonly environment: string;
  readonly hasHost: boolean;
  readonly hostTitle: string;
  readonly hostSubtitle: string;
  readonly hostTone: Tone;
  readonly remoteEnabled: boolean;
  readonly metrics: readonly HomeMetricView[];
  readonly projects: readonly HomeRowView[];
  readonly pendingDecisions: readonly HomeDecisionRowView[];
  readonly activeTasks: readonly HomeTaskRowView[];
  readonly activeRuns: readonly HomeRunRowView[];
  readonly unreadConversations: readonly HomeUnreadRowView[];
  readonly recentConversations: readonly HomeRecentRowView[];
  readonly conversationsLoading: boolean;
  readonly conversationsError: string | null;
  readonly showConversationGuide: boolean;
  readonly hasPendingDecisions: boolean;
  /** True only when the App write gate is open (signed-in WeChat admin or local-send DEV). */
  readonly canWrite: boolean;
  readonly credentialNotice: string;
  readonly isDevConnection: boolean;
  readonly isDemoConnection: boolean;
  /** The host the operator selected (pairing claim or explicit DEV target); empty when none. */
  readonly selectedHostId: string;
  /** WeChat administrators can always jump to pairing when unlinked or switching hosts. */
  readonly canOpenPairing: boolean;
  /** Whether the selected host can be removed using the WeChat session. */
  readonly canRevokeHost: boolean;
}

export interface HomeViewInput {
  readonly connection: ConnectionState;
  readonly host: HostState;
  readonly conversations?: ConversationListState;
  readonly runs?: RunStoreState;
  readonly messages?: MessageStoreState;
  readonly failedAgentIcons?: ReadonlySet<string>;
  readonly nowMs?: number;
  readonly environmentName: string;
  /** Where the current credential came from; DEV and demo are never presented as a WeChat login. */
  readonly credentialSource: "wechat_code" | "dev_operator_token" | "demo" | "none";
  /** `AdminConnection.getHostId()`: the selected target, not the snapshot's echoed host. */
  readonly selectedHostId: RemoteId | null;
  /** App write gate; omitted means read-only. */
  readonly canWrite?: boolean;
  /** Per-decision action state from the App-owned action flow. */
  readonly decisionState?: (decisionId: RemoteId) => DecisionActionState | null;
}

export const READ_ONLY_NOTICE =
  "只读视图：本阶段不提供发送消息、停止运行、响应决策或终端操作。";

export const ADMIN_CONTROL_NOTICE =
  "已通过微信管理员登录：可发送消息、查看实时流、停止运行并处理权限或认证请求（不含远程终端）。";

export const DEMO_CHAT_NOTICE =
  "演示模式 · 本地示例电脑数据，可自由体验发送、停止、切换模型与审批交互。";

export function decisionHintOf(state: DecisionActionState | null): string {
  if (state === null) return "";
  switch (state.phase) {
    case "submitting":
      return "正在提交…请勿重复点击。";
    case "done":
      return state.message;
    case "error":
      return state.message;
    case "unknown":
      return "提交结果未知，请点「确认结果」同步；不会生成新的幂等键。";
    default:
      return "";
  }
}

function unreadKindLabel(kind: ConversationUnreadKind): string {
  switch (kind) {
    case "failure":
      return "运行失败";
    case "success":
      return "已完成";
    case "message":
    default:
      return "有新回复";
  }
}

function resolveConversationAgentView(
  conversationId: string,
  runAgentId: string | undefined,
  conversations: ConversationListState | undefined,
  messages: MessageStoreState | undefined,
  hostAgentsById: ReadonlyMap<string, AgentSummary>,
  failedAgentIcons: ReadonlySet<string> | undefined
): ConversationAgentView {
  const directAgent =
    conversations?.conversationAgents?.[conversationId] ??
    messages?.threads[conversationId]?.conversationAgent;
  const fallbackAgentId = directAgent?.agentId ?? runAgentId;
  const fallbackHostAgent = fallbackAgentId ? hostAgentsById.get(fallbackAgentId) : undefined;
  const resolvedAgentName =
    previewText(directAgent?.name ?? fallbackHostAgent?.name ?? "", 80) || "助手";
  const resolvedIconKey =
    directAgent?.iconKey ??
    inferAgentIconKey(fallbackAgentId, directAgent?.name ?? fallbackHostAgent?.name);
  return {
    name: resolvedAgentName,
    ...(resolvedIconKey ? { iconKey: resolvedIconKey } : {}),
    iconSrc:
      resolvedIconKey && !failedAgentIcons?.has(resolvedIconKey)
        ? agentAvatarSrc(resolvedIconKey)
        : ""
  };
}

export function buildHomeView(input: HomeViewInput): HomeView {
  const { connection, host } = input;
  const status = host.host;
  const hasHost = status !== null;
  const nowMs = input.nowMs ?? Date.now();

  const conversationsById = new Map<string, ConversationListState["items"][number]>();
  for (const conversation of input.conversations?.items ?? []) {
    if (!conversationsById.has(conversation.conversationId)) {
      conversationsById.set(conversation.conversationId, conversation);
    }
  }

  const projectsById = new Map<string, string>();
  for (const project of host.projects) {
    if (!projectsById.has(project.projectId)) {
      projectsById.set(project.projectId, previewText(project.name, 60) || shortId(project.projectId));
    }
  }

  const hostAgentsById = new Map<string, AgentSummary>();
  for (const agent of host.agents) {
    if (!hostAgentsById.has(agent.agentId)) {
      hostAgentsById.set(agent.agentId, agent);
    }
  }

  const pendingDecisionConversationIds = new Set<string>();
  for (const decision of host.pendingDecisions) {
    pendingDecisionConversationIds.add(decision.conversationId);
  }
  if (input.runs !== undefined) {
    for (const decisionId of input.runs.decisionOrder) {
      const decision = input.runs.decisionsById[decisionId];
      if (decision !== undefined && decision.status !== "resolved") {
        pendingDecisionConversationIds.add(decision.conversationId);
      }
    }
  }

  const metrics: HomeMetricView[] = hasHost
    ? [
        { label: "运行中", value: String(status.activeRunCount), active: status.activeRunCount > 0 },
        { label: "待决策", value: String(status.pendingDecisionCount), active: status.pendingDecisionCount > 0 },
        { label: "终端", value: String(status.activeTerminalCount) },
        { label: "项目", value: String(host.projects.length) },
        { label: "Agent", value: String(host.agents.length) }
      ]
    : [];

  const projects: HomeRowView[] = host.projects.map((project) => ({
    id: project.projectId,
    title: previewText(project.name, 80),
    subtitle: shortId(project.projectId)
  }));

  const canWrite = input.canWrite === true;
  const readable = canReadConnection(connection.status);
  const pendingDecisions: HomeDecisionRowView[] = host.pendingDecisions.map((decision) => {
    const action = input.decisionState?.(decision.decisionId) ?? null;
    const locked = action?.phase === "submitting" || action?.phase === "unknown";
    const conv = conversationsById.get(decision.conversationId);
    const convLabel = conv
      ? previewText(conv.title, 60) || "新会话"
      : shortId(decision.conversationId);
    return {
      id: decision.decisionId,
      title: previewText(decision.summary, 120),
      subtitle: `${decision.kind === "permission" ? "权限" : "认证"} · ${convLabel}`,
      kind: decision.kind,
      conversationId: decision.conversationId,
      canRespond: canWrite && readable && !locked,
      canConfirm: canWrite && readable && action?.phase === "unknown",
      submitting: action?.phase === "submitting",
      unknown: action?.phase === "unknown",
      actionHint: decisionHintOf(action)
    };
  });

  const activeRuns: HomeRunRowView[] = host.activeRuns.map((run) => {
    const conv = conversationsById.get(run.conversationId);
    const title = conv
      ? displayConversationTitle(conv.title, 80) || "新会话"
      : shortId(run.conversationId);
    const rawProjectId =
      typeof conv?.projectId === "string" && conv.projectId.trim().length > 0
        ? conv.projectId.trim()
        : null;
    const projectName = rawProjectId ? (projectsById.get(rawProjectId) ?? "") : "";
    const updatedAt = conv
      ? formatConversationClock(conversationActivityTimestamp(conv), nowMs)
      : run.startedAt
        ? formatConversationClock(run.startedAt, nowMs)
        : "";
    const hasPendingDecision = pendingDecisionConversationIds.has(run.conversationId);
    const trackedAgentId =
      run.agentId ?? input.runs?.runsById[run.runId]?.agentId;
    const agent = resolveConversationAgentView(
      run.conversationId,
      trackedAgentId,
      input.conversations,
      input.messages,
      hostAgentsById,
      input.failedAgentIcons
    );
    const subtitleParts = [projectName, agent.name, updatedAt].filter((part) => part.length > 0);
    return {
      id: run.runId,
      conversationId: run.conversationId,
      title,
      subtitle: subtitleParts.join(" · "),
      route: chatRoute(run.conversationId),
      projectName,
      updatedAt,
      archived: conv?.archived === true,
      isRunning: true,
      hasPendingDecision,
      agent
    };
  });

  const activeRunConversationIds = new Set(activeRuns.map((run) => run.conversationId));
  const latestRunAgentByConversation = new Map<string, string>();
  if (input.runs !== undefined) {
    for (const runId of input.runs.runOrder) {
      const tracked = input.runs.runsById[runId];
      if (tracked?.agentId && !latestRunAgentByConversation.has(tracked.conversationId)) {
        latestRunAgentByConversation.set(tracked.conversationId, tracked.agentId);
      }
    }
  }

  const unreadEntries = Object.entries(input.conversations?.unreadConversations ?? {})
    .filter(([conversationId]) => !activeRunConversationIds.has(conversationId))
    .map(([conversationId, info]) => {
      const conv = conversationsById.get(conversationId);
      const activityIso = conv ? conversationActivityTimestamp(conv) : info.at;
      const activityMs = Math.max(
        Number.isFinite(Date.parse(activityIso)) ? Date.parse(activityIso) : 0,
        Number.isFinite(Date.parse(info.at)) ? Date.parse(info.at) : 0
      );
      return { conversationId, info, conv, activityIso, activityMs };
    })
    .sort((a, b) => b.activityMs - a.activityMs);

  const unreadConversations: HomeUnreadRowView[] = unreadEntries.map(({ conversationId, info, conv, activityIso }) => {
    const title = conv
      ? displayConversationTitle(conv.title, 80) || "新会话"
      : shortId(conversationId);
    const rawProjectId =
      typeof conv?.projectId === "string" && conv.projectId.trim().length > 0
        ? conv.projectId.trim()
        : null;
    const projectName = rawProjectId ? (projectsById.get(rawProjectId) ?? "") : "";
    const updatedAt = formatConversationClock(activityIso, nowMs);
    const hasPendingDecision = pendingDecisionConversationIds.has(conversationId);
    const agent = resolveConversationAgentView(
      conversationId,
      latestRunAgentByConversation.get(conversationId),
      input.conversations,
      input.messages,
      hostAgentsById,
      input.failedAgentIcons
    );
    const unreadLabel = unreadKindLabel(info.kind);
    const subtitleParts = [projectName, unreadLabel, updatedAt].filter((part) => part.length > 0);
    return {
      id: conversationId,
      conversationId,
      title,
      subtitle: subtitleParts.join(" · "),
      route: chatRoute(conversationId),
      projectName,
      updatedAt,
      archived: conv?.archived === true,
      unreadKind: info.kind,
      unreadLabel,
      hasPendingDecision,
      agent
    };
  });

  const activeRunIds = new Set(host.activeRuns.map((run) => run.runId));
  const activeTasks: HomeTaskRowView[] = host.activeTasks
    .filter((task) => !activeRunIds.has(task.taskId))
    .map((task) => {
      const conversationId =
        typeof task.conversationId === "string" && task.conversationId.trim().length > 0
          ? task.conversationId.trim()
          : null;
      return {
        id: task.taskId,
        title: previewText(task.title, 80),
        subtitle: `${task.status} · ${formatClock(task.updatedAt)}`,
        conversationId,
        canOpen: conversationId !== null,
        route: conversationId !== null ? chatRoute(conversationId) : ""
      };
    });

  const listedConversationIds = new Set([
    ...pendingDecisionConversationIds,
    ...activeRunConversationIds,
    ...unreadConversations.map((row) => row.conversationId),
    ...activeTasks.flatMap((row) => row.conversationId ? [row.conversationId] : [])
  ]);
  for (const run of Object.values(input.runs?.runsById ?? {})) {
    if (run.status === "running") listedConversationIds.add(run.conversationId);
  }
  const recentConversations: HomeRecentRowView[] = hasHost
    ? [...conversationsById.values()]
      .filter((conversation) => !listedConversationIds.has(conversation.conversationId))
      .sort(compareConversationsByActivity)
      .slice(0, 3)
      .map((conversation) => {
        const conversationId = conversation.conversationId;
        const projectId = conversation.projectId?.trim();
        const projectName = projectId ? projectsById.get(projectId) ?? "" : "";
        const updatedAt = formatConversationClock(conversationActivityTimestamp(conversation), nowMs);
        const agent = resolveConversationAgentView(
          conversationId,
          latestRunAgentByConversation.get(conversationId),
          input.conversations,
          input.messages,
          hostAgentsById,
          input.failedAgentIcons
        );
        return {
          id: conversationId,
          conversationId,
          title: displayConversationTitle(conversation.title, 80) || "新会话",
          subtitle: [projectName, agent.name, updatedAt].filter(Boolean).join(" · "),
          route: chatRoute(conversationId),
          projectName,
          updatedAt,
          archived: conversation.archived,
          agent
        };
      })
    : [];
  const list = input.conversations;
  const conversationsLoading = hasHost && !!list && list.items.length === 0 && (
    list.loading || list.refreshing || (!list.loaded && !list.error && connection.status === "online")
  );
  const showConversationGuide = hasHost && status.online && status.remoteEnabled && connection.status === "online" &&
    !!list && list.loaded && !list.loading && !list.refreshing && !list.error &&
    !list.hasMore && !list.truncated && list.items.length === 0 && listedConversationIds.size === 0 &&
    activeTasks.length === 0 && status.activeRunCount === 0 && status.pendingDecisionCount === 0;

  const isDevConnection = input.credentialSource === "dev_operator_token";
  const isDemoConnection = input.credentialSource === "demo";
  const selectedHostId = input.selectedHostId ?? null;

  return {
    banner: buildConnectionBanner(connection),
    environment: input.environmentName,
    hasHost,
    hostTitle: hasHost ? previewText(status.displayName ?? status.hostId, 80) : "尚未获取主机状态",
    hostSubtitle: hasHost
      ? `${status.online ? "在线" : "离线"} · 应用 ${status.appVersion} · 协议 v${status.protocolVersion}`
      : "连接成功后由主机快照填充",
    hostTone: hasHost ? (status.online ? "ok" : "warn") : "neutral",
    remoteEnabled: hasHost && status.remoteEnabled,
    metrics,
    projects,
    pendingDecisions,
    activeTasks,
    activeRuns,
    unreadConversations,
    recentConversations,
    conversationsLoading,
    conversationsError: hasHost ? list?.error ?? null : null,
    showConversationGuide,
    hasPendingDecisions: pendingDecisions.length > 0,
    canWrite,
    credentialNotice: isDemoConnection
      ? "体验演示模式：当前使用本地示例电脑数据，可随时退出并连接你的真实电脑。"
      : isDevConnection
        ? `环境 ${input.environmentName}：本地 DEV 直连，非微信管理员登录。${canWrite ? DEV_SEND_NOTICE : READ_ONLY_NOTICE}`
        : canWrite
          ? ADMIN_CONTROL_NOTICE
          : `${READ_ONLY_NOTICE}`,
    isDevConnection,
    isDemoConnection,
    selectedHostId: selectedHostId ?? "",
    canOpenPairing: input.credentialSource === "wechat_code",
    canRevokeHost: input.credentialSource === "wechat_code" && selectedHostId !== null
  };
}

export const BUTLER_PREVIEW_LIMIT = 5;
export const PROJECT_PREVIEW_LIMIT = 5;
export const PROJECT_LIST_LIMIT = 6;
export const RECENT_PREVIEW_LIMIT = 8;

export interface ConversationRowView {
  readonly id: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly subtitle: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly isRunning: boolean;
  readonly isUnread: boolean;
  readonly unreadKind?: ConversationUnreadKind;
  readonly hasPendingDecision: boolean;
  readonly hasBadges: boolean;
  readonly agent: ConversationAgentView;
}

export interface ConversationProjectGroupView {
  readonly projectId: string;
  readonly name: string;
  readonly totalCount: number;
  readonly visibleItems: readonly ConversationRowView[];
  readonly hiddenCount: number;
  readonly expanded: boolean;
  readonly hasRunning: boolean;
  readonly hasUnread: boolean;
  readonly hasPendingDecision: boolean;
  readonly latestAt: string;
  readonly canLoadMore: boolean;
  readonly loadingMore: boolean;
}

export interface ConversationListViewOptions {
  readonly projects?: readonly ProjectSummary[];
  readonly agents?: readonly AgentSummary[];
  readonly messages?: MessageStoreState;
  readonly failedAgentIcons?: ReadonlySet<string>;
  readonly expandedProjectIds?: ReadonlySet<string>;
  readonly collapsedProjectIds?: ReadonlySet<string>;
  readonly expandedFullProjectIds?: ReadonlySet<string>;
  readonly showAllProjects?: boolean;
  readonly showAllRecent?: boolean;
  readonly butlerSupported?: boolean;
  readonly butlerDefaultConversationId?: string | null;
  readonly butlerExpanded?: boolean;
  readonly showAllButler?: boolean;
  readonly projectCursors?: Readonly<Record<string, string | null | undefined>>;
  readonly loadingProjectIds?: ReadonlySet<string>;
  readonly nowMs?: number;
}

export interface ConversationListView {
  readonly banner: ConnectionBanner;
  readonly items: readonly ConversationRowView[];
  readonly butlerItems: readonly ConversationRowView[];
  readonly visibleButlerItems: readonly ConversationRowView[];
  readonly hiddenButlerCount: number;
  readonly butlerExpanded: boolean;
  readonly showAllButler: boolean;
  readonly butlerHasRunning: boolean;
  readonly butlerHasUnread: boolean;
  readonly butlerHasPendingDecision: boolean;
  readonly butlerIconSrc: string;
  readonly projectGroups: readonly ConversationProjectGroupView[];
  readonly visibleProjectGroups: readonly ConversationProjectGroupView[];
  readonly hiddenProjectCount: number;
  readonly showAllProjects: boolean;
  readonly recentItems: readonly ConversationRowView[];
  readonly visibleRecentItems: readonly ConversationRowView[];
  readonly hiddenRecentCount: number;
  readonly showAllRecent: boolean;
  readonly totalProjectCount: number;
  readonly hasContent: boolean;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly hasMore: boolean;
  readonly cursor: string | null;
  readonly truncated: boolean;
  readonly error: string | null;
  readonly empty: boolean;
  readonly emptyMessage: string;
  readonly loadMoreEnabled: boolean;
  readonly refreshEnabled: boolean;
}

export const EMPTY_CONVERSATIONS_OFFLINE = "主机离线时无法加载会话。连接恢复后会自动获取。";
export const EMPTY_CONVERSATIONS_NONE = "该主机还没有会话。";

function sliceWithUrgent(
  rows: readonly ConversationRowView[],
  limit: number,
  showAll: boolean
): { readonly visible: readonly ConversationRowView[]; readonly hiddenCount: number } {
  if (showAll || rows.length <= limit) {
    return { visible: rows, hiddenCount: 0 };
  }
  const visible = rows.filter(
    (row, index) => index < limit || row.hasPendingDecision || row.isRunning || row.isUnread
  );
  return { visible, hiddenCount: rows.length - visible.length };
}

export function buildConversationListView(
  list: ConversationListState,
  connection: ConnectionState,
  runs?: RunStoreState,
  options?: ConversationListViewOptions
): ConversationListView {
  const banner = buildConnectionBanner(connection);
  const readable = canReadConnection(connection.status);
  const nowMs = options?.nowMs ?? Date.now();

  const runningConversationIds = new Set<string>();
  const pendingDecisionConversationIds = new Set<string>();
  const latestRunAgentByConversation = new Map<string, string>();
  if (runs !== undefined) {
    for (const runId of runs.runOrder) {
      const run = runs.runsById[runId];
      if (!run) continue;
      if (run.status === "running") {
        runningConversationIds.add(run.conversationId);
      }
      if (typeof run.agentId === "string" && run.agentId.length > 0 && !latestRunAgentByConversation.has(run.conversationId)) {
        latestRunAgentByConversation.set(run.conversationId, run.agentId);
      }
    }
    for (const decisionId of runs.decisionOrder) {
      const decision = runs.decisionsById[decisionId];
      if (decision !== undefined && decision.status !== "resolved") {
        pendingDecisionConversationIds.add(decision.conversationId);
      }
    }
  }

  const hostAgentsById = new Map<string, AgentSummary>();
  for (const agent of options?.agents ?? []) {
    if (!hostAgentsById.has(agent.agentId)) {
      hostAgentsById.set(agent.agentId, agent);
    }
  }

  const knownProjects: ProjectSummary[] = [];
  const knownProjectIds = new Set<string>();
  for (const project of options?.projects ?? []) {
    if (knownProjectIds.has(project.projectId)) continue;
    knownProjectIds.add(project.projectId);
    knownProjects.push(project);
  }

  const sortedConversations = [...list.items].sort(compareConversationsByActivity);
  const butlerItems: ConversationRowView[] = [];
  const projectBuckets = new Map<string, ConversationRowView[]>();
  const projectLatestMs = new Map<string, number>();
  const projectLatestAt = new Map<string, string>();
  const items: ConversationRowView[] = [];
  const recentItems: ConversationRowView[] = [];
  const defaultButlerId =
    typeof options?.butlerDefaultConversationId === "string" && options.butlerDefaultConversationId.trim().length > 0
      ? options.butlerDefaultConversationId.trim()
      : null;

  for (const conversation of sortedConversations) {
    const rawProjectId =
      typeof conversation.projectId === "string" && conversation.projectId.trim().length > 0
        ? conversation.projectId.trim()
        : null;
    const activityTimestamp = conversationActivityTimestamp(conversation);
    const updatedAt = formatConversationClock(activityTimestamp, nowMs);
    const isRunning = runningConversationIds.has(conversation.conversationId);
    const hasPendingDecision = pendingDecisionConversationIds.has(conversation.conversationId);
    const unreadInfo = !isRunning
      ? list.unreadConversations?.[conversation.conversationId]
      : undefined;
    const isUnread = unreadInfo !== undefined;
    const directAgentId =
      list.conversationAgents?.[conversation.conversationId]?.agentId ??
      options?.messages?.threads[conversation.conversationId]?.conversationAgent?.agentId ??
      latestRunAgentByConversation.get(conversation.conversationId);
    const isButlerConversation =
      rawProjectId === null &&
      (directAgentId === BUTLER_AGENT_ID || (defaultButlerId !== null && conversation.conversationId === defaultButlerId));
    const agent = resolveConversationAgentView(
      conversation.conversationId,
      latestRunAgentByConversation.get(conversation.conversationId),
      list,
      options?.messages,
      hostAgentsById,
      options?.failedAgentIcons
    );
    const row: ConversationRowView = {
      id: conversation.conversationId,
      projectId: rawProjectId,
      title: displayConversationTitle(conversation.title, 80) || (isButlerConversation ? "ButlerBuddy 对话" : ""),
      subtitle: shortId(conversation.conversationId),
      updatedAt,
      archived: conversation.archived,
      isRunning,
      isUnread,
      ...(unreadInfo ? { unreadKind: unreadInfo.kind } : {}),
      hasPendingDecision,
      hasBadges: hasPendingDecision || conversation.archived,
      agent
    };
    items.push(row);

    if (rawProjectId !== null && knownProjectIds.has(rawProjectId)) {
      const bucket = projectBuckets.get(rawProjectId);
      if (bucket) {
        bucket.push(row);
      } else {
        projectBuckets.set(rawProjectId, [row]);
      }
      const parsedTs = Date.parse(activityTimestamp);
      const activityMs = Number.isFinite(parsedTs) ? parsedTs : 0;
      const previousMax = projectLatestMs.get(rawProjectId);
      if (previousMax === undefined || activityMs > previousMax) {
        projectLatestMs.set(rawProjectId, activityMs);
        projectLatestAt.set(rawProjectId, updatedAt);
      }
    } else if (isButlerConversation) {
      butlerItems.push(row);
    } else {
      recentItems.push(row);
    }
  }

  const sortedGroups = knownProjects
    .map((project) => {
      const groupItems = projectBuckets.get(project.projectId) ?? [];
      return {
        projectId: project.projectId,
        name: previewText(project.name, 80) || shortId(project.projectId),
        items: groupItems,
        hasRunning: groupItems.some((item) => item.isRunning),
        hasUnread: groupItems.some((item) => item.isUnread),
        hasPendingDecision: groupItems.some((item) => item.hasPendingDecision),
        latestActivityMs: projectLatestMs.get(project.projectId) ?? 0,
        latestAt: projectLatestAt.get(project.projectId) ?? ""
      };
    })
    .sort((a, b) => {
      const aHasItems = a.items.length > 0 ? 1 : 0;
      const bHasItems = b.items.length > 0 ? 1 : 0;
      if (aHasItems !== bHasItems) return bHasItems - aHasItems;
      if (a.latestActivityMs !== b.latestActivityMs) return b.latestActivityMs - a.latestActivityMs;
      const nameCompare = a.name.localeCompare(b.name, "zh-Hans-CN");
      if (nameCompare !== 0) return nameCompare;
      return a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0;
    });

  const expandedSet = options?.expandedProjectIds;
  const collapsedSet = options?.collapsedProjectIds;
  const expandedFullSet = options?.expandedFullProjectIds;
  const hasAnyUrgent = sortedGroups.some((group) => group.hasPendingDecision || group.hasRunning);
  const defaultFirstId = hasAnyUrgent
    ? null
    : (sortedGroups.find((group) => group.items.length > 0)?.projectId ?? sortedGroups[0]?.projectId ?? null);

  const projectGroups: ConversationProjectGroupView[] = sortedGroups.map((group) => {
    const autoExpand = group.hasPendingDecision || group.hasRunning || group.projectId === defaultFirstId;
    const expanded =
      expandedSet?.has(group.projectId) === true ||
      (autoExpand && collapsedSet?.has(group.projectId) !== true);
    const sliced = expanded
      ? sliceWithUrgent(group.items, PROJECT_PREVIEW_LIMIT, expandedFullSet?.has(group.projectId) === true)
      : { visible: [] as readonly ConversationRowView[], hiddenCount: 0 };
    const projectCursor = options?.projectCursors?.[group.projectId];
    const loadingMore = options?.loadingProjectIds?.has(group.projectId) === true;
    const canLoadMore =
      readable &&
      !loadingMore &&
      (typeof projectCursor === "string" || (list.hasMore && projectCursor === undefined));

    return {
      projectId: group.projectId,
      name: group.name,
      totalCount: group.items.length,
      visibleItems: sliced.visible,
      hiddenCount: sliced.hiddenCount,
      expanded,
      hasRunning: group.hasRunning,
      hasUnread: group.hasUnread,
      hasPendingDecision: group.hasPendingDecision,
      latestAt: group.latestAt,
      canLoadMore,
      loadingMore
    };
  });

  const showAllProjects = options?.showAllProjects === true;
  let visibleProjectGroups: readonly ConversationProjectGroupView[];
  if (showAllProjects || projectGroups.length <= PROJECT_LIST_LIMIT) {
    visibleProjectGroups = projectGroups;
  } else {
    const picked = new Set<number>();
    for (let i = 0; i < projectGroups.length; i += 1) {
      const group = projectGroups[i];
      if (group.hasPendingDecision || group.hasRunning || group.expanded) {
        picked.add(i);
      }
    }
    for (let i = 0; i < projectGroups.length && picked.size < PROJECT_LIST_LIMIT; i += 1) {
      picked.add(i);
    }
    visibleProjectGroups = projectGroups.filter((_, index) => picked.has(index));
  }
  const hiddenProjectCount = projectGroups.length - visibleProjectGroups.length;

  const showAllButler = options?.showAllButler === true;
  const butlerHasRunning = butlerItems.some((item) => item.isRunning);
  const butlerHasUnread = butlerItems.some((item) => item.isUnread);
  const butlerHasPendingDecision = butlerItems.some((item) => item.hasPendingDecision);
  const butlerExpanded =
    options?.butlerExpanded !== undefined
      ? options.butlerExpanded
      : butlerItems.length > 0;
  const butlerSlice = butlerExpanded
    ? sliceWithUrgent(butlerItems, BUTLER_PREVIEW_LIMIT, showAllButler)
    : { visible: [] as readonly ConversationRowView[], hiddenCount: 0 };

  const showAllRecent = options?.showAllRecent === true;
  const recentSlice = sliceWithUrgent(recentItems, RECENT_PREVIEW_LIMIT, showAllRecent);
  const hasContent = projectGroups.length > 0 || butlerItems.length > 0 || recentItems.length > 0;

  return {
    banner,
    items,
    butlerItems,
    visibleButlerItems: butlerSlice.visible,
    hiddenButlerCount: butlerSlice.hiddenCount,
    butlerExpanded,
    showAllButler,
    butlerHasRunning,
    butlerHasUnread,
    butlerHasPendingDecision,
    butlerIconSrc: agentAvatarSrc(BUTLER_ICON_KEY),
    projectGroups,
    visibleProjectGroups,
    hiddenProjectCount,
    showAllProjects,
    recentItems,
    visibleRecentItems: recentSlice.visible,
    hiddenRecentCount: recentSlice.hiddenCount,
    showAllRecent,
    totalProjectCount: projectGroups.length,
    hasContent,
    loading: list.loading,
    refreshing: list.refreshing,
    hasMore: list.hasMore,
    cursor: list.cursor,
    truncated: list.truncated,
    error: list.error,
    empty: list.loaded && items.length === 0 && projectGroups.length === 0 && !list.loading && list.error === null,
    emptyMessage: readable ? EMPTY_CONVERSATIONS_NONE : EMPTY_CONVERSATIONS_OFFLINE,
    loadMoreEnabled: readable && list.hasMore && !list.loading,
    refreshEnabled: readable && !list.loading
  };
}

interface ChatAgentView {
  readonly name: string;
  readonly iconKey?: string;
  readonly iconSrc: string;
}

export interface ChatMessageAttachmentView {
  readonly attachmentId: string;
  readonly kind: AttachmentKind;
  readonly isImage: boolean;
  readonly name: string;
  readonly sizeLabel: string;
  readonly badgeLabel: string;
  readonly mediaUrl: string;
  readonly renderUrl: string;
  readonly loadFailed: boolean;
}

export interface ChatDraftAttachmentView {
  readonly localId: string;
  readonly name: string;
  readonly sizeLabel: string;
  readonly isImage: boolean;
  readonly previewUrl: string;
  readonly status: "uploading" | "ready" | "error";
  readonly statusLabel: string;
}

export interface ChatMessageView {
  readonly id: string;
  readonly renderKey: string;
  readonly anchorId?: string;
  readonly role: MessageSummary["role"];
  readonly roleLabel: string;
  readonly agent?: ChatAgentView;
  readonly text: string;
  readonly blocks: readonly MarkdownBlock[];
  readonly attachments: readonly ChatMessageAttachmentView[];
  readonly imageAttachments?: readonly ChatMessageAttachmentView[];
  readonly fileAttachments?: readonly ChatMessageAttachmentView[];
  readonly hasBubble?: boolean;
  readonly running?: boolean;
  readonly waiting?: boolean;
  readonly truncated: boolean;
  readonly collapsed?: boolean;
  readonly expandable?: boolean;
  readonly expandLabel?: string;
  readonly clippedByClient?: boolean;
  readonly at: string;
}

export interface ChatView {
  readonly banner: ConnectionBanner;
  readonly conversationId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly messages: readonly ChatMessageView[];
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadedOlder: boolean;
  readonly truncated: boolean;
  readonly error: string | null;
  readonly empty: boolean;
  readonly emptyMessage: string;
  readonly loadOlderEnabled: boolean;
  readonly readonlyNotice: string;
  /** True only when the local-DEV write gate, an online socket and a selected host all agree. */
  readonly canSend: boolean;
  /** True when the user can attach additional images or files to the current draft. */
  readonly canAttach: boolean;
  /** Draft attachments staged before sending. */
  readonly draftAttachments: readonly ChatDraftAttachmentView[];
  /** The current plain-text draft, owned by the App so it survives page navigation. */
  readonly draft: string;
  /** The one supported write's phase, or null when nothing has been typed or sent. */
  readonly sendPhase: SendPhase | null;
  /** Explicit status text for sending / submitted / error / unknown — never a text-based match. */
  readonly sendHint: string;
  /** False while a run is active, a send is in flight, or the send outcome is unknown. */
  readonly canSubmit: boolean;
  /** Header pill for non-production sessions (演示模式 / 本地 DEV); empty otherwise. */
  readonly modeLabel: string;
  /** The conversation's latest tracked run (live or just ended), or null. */
  readonly activeRun: ChatRunView | null;
  /** Pending decisions for this conversation, plus any with a visible action outcome. */
  readonly decisions: readonly ChatDecisionView[];
}

export interface ChatRunView {
  readonly runId: string;
  readonly status: TrackedRun["status"];
  readonly statusLabel: string;
  readonly isRunning: boolean;
  readonly waiting: boolean;
  readonly replyMessageId: string | null;
  readonly errorMessage: string;
  readonly canStop: boolean;
  readonly canConfirmStop: boolean;
  readonly stopping: boolean;
  readonly stopHint: string;
}

export interface ChatDecisionView {
  readonly decisionId: string;
  readonly kind: "permission" | "authentication";
  readonly kindLabel: string;
  readonly summary: string;
  readonly tool: string;
  readonly status: "pending" | "resolved";
  readonly canRespond: boolean;
  readonly canConfirm: boolean;
  readonly submitting: boolean;
  readonly hint: string;
}

export interface ChatRuntimeContext {
  readonly run: TrackedRun | null;
  readonly decisions: readonly TrackedDecision[];
  readonly stopState: StopActionState | null;
  readonly decisionState: (decisionId: RemoteId) => DecisionActionState | null;
  readonly agents?: readonly AgentSummary[];
  readonly failedAgentIcons?: ReadonlySet<string>;
  readonly expandedMessageIds?: ReadonlySet<string>;
  readonly isWechatAdmin?: boolean;
  readonly isDemo?: boolean;
  readonly resolveMediaUrl?: (attachmentId: RemoteId) => string;
  readonly resolveImagePreview?: (attachmentId: RemoteId) => { readonly src: string; readonly failed: boolean };
}

export interface ChatSendContext {
  readonly enabled: boolean;
  readonly draft: string;
  readonly state: SendState | null;
  readonly draftAttachments?: readonly DraftAttachmentItem[];
}

/**
 * Human-readable status derived only from the authoritative pending state. An unknown outcome is
 * never described as success: the operator is told to refresh and check the message list.
 */
export function sendHintOf(state: SendState | null): string {
  if (state === null) {
    return "";
  }
  switch (state.phase) {
    case "draft":
      return "";
    case "sending":
      return "正在发送…请勿重复点击。";
    case "submitted":
      return "服务端已确认消息与运行 ID，正在同步消息列表。";
    case "error":
      return state.errorMessage;
    case "unknown":
      return "发送结果未知，请刷新并按服务端 ID 核对；不会自动重发或重新生成幂等键。";
    default:
      return "";
  }
}

function resolveSendHint(
  state: SendState | null,
  thread: MessageThreadState,
  activeRun: TrackedRun | null
): string {
  if (state === null) {
    return "";
  }
  if (state.phase === "submitted") {
    const syncedMessage =
      state.messageId !== null && thread.items.some((message) => message.messageId === state.messageId);
    const syncedRun = state.runId !== null && activeRun?.runId === state.runId;
    if (syncedMessage || syncedRun) {
      return "";
    }
    return "消息已发送，正在同步…";
  }
  return sendHintOf(state);
}

export const EMPTY_MESSAGES_OFFLINE = "主机离线时无法加载消息。";
export const EMPTY_MESSAGES_NONE = "该会话还没有消息。";

/** Bounded so a single huge message cannot make the page unresponsive. */
export const MAX_MESSAGE_RENDER_CHARS = 4_000;
export const MAX_EXPANDED_MESSAGE_CHARS = 20_000;
export const COLLAPSE_HISTORY_CHARS = 1_200;
export const COLLAPSE_HISTORY_LINES = 24;
export const COLLAPSED_PREVIEW_CHARS = 900;
export const COLLAPSED_PREVIEW_LINES = 18;

function cleanMessageText(content: unknown): string {
  return String(content ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

function sanitizeAnchorId(renderKey: string): string {
  return renderKey.replace(/[^A-Za-z0-9_-]/g, "_");
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function collapsePreviewText(cleanText: string): string {
  const lines = cleanText.split("\n");
  let preview = lines.length > COLLAPSED_PREVIEW_LINES ? lines.slice(0, COLLAPSED_PREVIEW_LINES).join("\n") : cleanText;
  if (preview.length > COLLAPSED_PREVIEW_CHARS) {
    preview = preview.slice(0, COLLAPSED_PREVIEW_CHARS);
  }
  preview = preview.trimEnd();
  let fenceCount = 0;
  for (const line of preview.split("\n")) {
    if (line.trimStart().startsWith("```")) fenceCount += 1;
  }
  if (fenceCount % 2 === 1) {
    return `${preview}\n\`\`\`\n…`;
  }
  return `${preview}…`;
}

/**
 * Plain-text rendering.
 *
 * Keeps tabs/newlines (readability), drops every other C0/C1 control character, normalises CRLF
 * and bounds the result. Deliberately does not interpret Markdown, HTML, or any scheme: the output
 * is text, and the WXML binds it as text.
 */
export function renderMessageText(content: unknown, max: number = MAX_MESSAGE_RENDER_CHARS): string {
  const text = cleanMessageText(content);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function roleLabelOf(role: MessageSummary["role"]): string {
  switch (role) {
    case "user":
      return "我";
    case "assistant":
      return "助手";
    case "system":
      return "系统";
    default:
      return "未知";
  }
}

export const DEV_SEND_NOTICE = "本地 DEV 直连：可发送消息、图片与文件；运行结果以服务端为准。";
export const ADMIN_CHAT_NOTICE = "微信管理员控制：可发送消息、图片与文件，停止运行并响应审批；结果以主机确认为准。";

function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function attachmentExtensionOf(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? name;
  const idx = base.lastIndexOf(".");
  if (idx <= 0 || idx === base.length - 1) return "";
  return base.slice(idx + 1).toLowerCase();
}

function isImageExtensionOrMime(name: string, mimeType?: string): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith("image/")) return true;
  const ext = attachmentExtensionOf(name);
  return ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "gif" || ext === "bmp" || ext === "svg";
}

const MAX_MARKDOWN_CACHE_ENTRIES = 256;
const markdownBlockCache = new Map<string, readonly MarkdownBlock[]>();

function parseMarkdownCached(text: string): readonly MarkdownBlock[] {
  if (!text) return [];
  const cached = markdownBlockCache.get(text);
  if (cached !== undefined) {
    markdownBlockCache.delete(text);
    markdownBlockCache.set(text, cached);
    return cached;
  }
  const parsed = parseMarkdown(text);
  markdownBlockCache.set(text, parsed);
  while (markdownBlockCache.size > MAX_MARKDOWN_CACHE_ENTRIES) {
    const oldest = markdownBlockCache.keys().next().value;
    if (oldest === undefined) break;
    markdownBlockCache.delete(oldest);
  }
  return parsed;
}

function buildMessageAttachmentViews(
  attachments: readonly MessageAttachment[] | undefined,
  resolveMediaUrl?: (attachmentId: RemoteId) => string,
  resolveImagePreview?: (attachmentId: RemoteId) => { readonly src: string; readonly failed: boolean }
): readonly ChatMessageAttachmentView[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments.map((att) => {
    const ext = attachmentExtensionOf(att.name).toUpperCase();
    const badgeLabel = ext && ext.length <= 4 ? ext : att.kind === "code" ? "CODE" : "FILE";
    const mediaUrl = resolveMediaUrl ? resolveMediaUrl(att.attachmentId) : "";
    const preview = att.kind === "image" && resolveImagePreview
      ? resolveImagePreview(att.attachmentId)
      : { src: mediaUrl, failed: false };
    return {
      attachmentId: att.attachmentId,
      kind: att.kind,
      isImage: att.kind === "image",
      name: renderMessageText(att.name, 120) || "附件",
      sizeLabel: formatAttachmentSize(att.size),
      badgeLabel,
      mediaUrl,
      renderUrl: preview.src,
      loadFailed: preview.failed
    };
  });
}

function buildDraftAttachmentViews(items: readonly DraftAttachmentItem[] | undefined): readonly ChatDraftAttachmentView[] {
  if (!items || items.length === 0) return [];
  return items.map((item) => {
    const isImage = item.attachment
      ? item.attachment.kind === "image"
      : isImageExtensionOrMime(item.name, item.mimeType);
    const statusLabel =
      item.status === "uploading"
        ? "上传中…"
        : item.status === "error"
          ? renderMessageText(item.errorMessage, 60) || "上传失败"
          : formatAttachmentSize(item.size);
    return {
      localId: item.localId,
      name: renderMessageText(item.name, 120) || "附件",
      sizeLabel: formatAttachmentSize(item.size),
      isImage,
      previewUrl: isImage ? item.localPath : "",
      status: item.status,
      statusLabel
    };
  });
}

function runStatusLabel(status: TrackedRun["status"]): string {
  switch (status) {
    case "running":
      return "运行中";
    case "finished":
      return "已完成";
    case "failed":
      return "失败";
    case "stopped":
      return "已停止";
    default:
      return "未知";
  }
}

function stopHintOf(state: StopActionState | null): string {
  if (state === null) return "";
  switch (state.phase) {
    case "submitting":
      return "正在停止…请勿重复点击。";
    case "unknown":
      return "停止结果未知，请点「确认结果」同步；不会生成新的幂等键。";
    default:
      return state.message;
  }
}

function chatAgentView(agent?: AgentPresentation, failedIcons?: ReadonlySet<string>): ChatAgentView {
  const iconKey = agent?.iconKey;
  return {
    name: renderMessageText(agent?.name, 120).trim() || "助手",
    iconKey,
    iconSrc: iconKey && !failedIcons?.has(iconKey) ? agentAvatarSrc(iconKey) : ""
  };
}

function agentForRun(run: TrackedRun, thread: MessageThreadState, agents?: readonly AgentSummary[]): AgentPresentation | undefined {
  const message = thread.items.find(item => item.runId === run.runId && thread.messageAgents?.has(item.messageId));
  if (message) return thread.messageAgents?.get(message.messageId);
  const agent = thread.conversationAgent;
  if (!run.agentId || agent?.agentId === run.agentId) return agent;
  return agents?.find(candidate => candidate.agentId === run.agentId) ?? (agent?.agentId ? undefined : agent);
}

function streamedReplyText(run: TrackedRun): string {
  let replyText = "";
  let lastMessageId: RemoteId | undefined;
  for (const item of run.items) {
    if (item.kind !== "text" || item.role !== "assistant") continue;
    const text = renderMessageText(item.content);
    const continuesReply = replyText.length > 0 && item.append === true &&
      (item.messageId === undefined || item.messageId === lastMessageId);
    if (!continuesReply && !text.trim()) continue;
    replyText = replyText && !continuesReply ? `${replyText}\n\n${text}` : replyText + text;
    if (!continuesReply) lastMessageId = item.messageId;
    if (replyText.length > MAX_MESSAGE_RENDER_CHARS) return renderMessageText(replyText);
  }
  return replyText;
}

function buildRunView(
  run: TrackedRun,
  stop: StopActionState | null,
  writable: boolean,
  replyMessageId: string | null,
  awaitingReply: boolean,
  waiting: boolean
): ChatRunView | null {
  if (
    run.status === "finished" &&
    run.errorMessage === null &&
    stop?.phase !== "unknown" &&
    !awaitingReply
  ) {
    return null;
  }
  const locked = stop?.phase === "submitting" || stop?.phase === "unknown";
  return {
    runId: run.runId,
    status: run.status,
    statusLabel: runStatusLabel(run.status),
    isRunning: run.status === "running",
    waiting,
    replyMessageId,
    errorMessage: run.errorMessage === null ? "" : renderMessageText(run.errorMessage, 512),
    canStop: writable && run.status === "running" && !locked,
    canConfirmStop: writable && stop?.phase === "unknown",
    stopping: stop?.phase === "submitting",
    stopHint: stopHintOf(stop)
  };
}

function buildDecisionViews(runtime: ChatRuntimeContext, writable: boolean): ChatDecisionView[] {
  const views: ChatDecisionView[] = [];
  for (const decision of runtime.decisions) {
    const action = runtime.decisionState(decision.decisionId);
    const visibleOutcome = action !== null && (action.phase === "error" || action.phase === "unknown" || action.phase === "submitting");
    if (decision.status !== "pending" && !visibleOutcome) {
      continue;
    }
    const locked = action?.phase === "submitting" || action?.phase === "unknown";
    views.push({
      decisionId: decision.decisionId,
      kind: decision.kind,
      kindLabel: decision.kind === "permission" ? "权限审批" : "认证请求",
      summary: renderMessageText(decision.summary, 600),
      tool: decision.tool === undefined ? "" : renderMessageText(decision.tool, 128),
      status: decision.status,
      canRespond: writable && decision.status === "pending" && !locked,
      canConfirm: writable && action?.phase === "unknown",
      submitting: action?.phase === "submitting",
      hint: decisionHintOf(action)
    });
  }
  return views;
}

export function buildChatView(
  conversationId: RemoteId,
  conversationTitle: string | null,
  thread: MessageThreadState,
  connection: ConnectionState,
  send?: ChatSendContext,
  runtime?: ChatRuntimeContext
): ChatView {
  const banner = buildConnectionBanner(connection);
  const readable = canReadConnection(connection.status);
  const writable = send?.enabled === true && readable;
  const isAdmin = runtime?.isWechatAdmin === true;
  const isDemo = runtime?.isDemo === true;
  const run = runtime?.run ?? null;
  const storedReply = run === null ? undefined : (
    thread.items.find(message => message.role === "assistant" && message.runId === run.runId) ??
    thread.items.find(message => message.role === "assistant" && message.runId === undefined &&
      run.items.some(item => item.kind === "text" && item.role === "assistant" && item.messageId === message.messageId))
  );
  const storedText = renderMessageText(storedReply?.content);
  const hasStoredText = storedText.trim().length > 0 || storedReply?.truncated === true;
  // A reply that consists only of agent-generated images is still a stored reply.
  const hasStoredAttachments = (storedReply?.attachments?.length ?? 0) > 0;
  const hasStoredReply = hasStoredText || hasStoredAttachments;
  const liveText = run && (run.status === "running" || !hasStoredText) ? streamedReplyText(run) : "";
  // On reconnect the stream may contain only a suffix. Keep the stored prefix unless the
  // stream clearly extends it. The run ID, not the text, determines which bubble to update.
  const replyText = !hasStoredText || liveText.startsWith(storedText) ? liveText : storedText;
  const waitingForReply = run?.status === "running" && !hasStoredReply && !replyText.trim();
  const waitingForStart = run?.status !== "running" && send?.state?.phase === "sending" &&
    (run?.runId ?? null) === send.state.previousRunId;
  const replyMessageId = run && (replyText || hasStoredReply || waitingForReply)
    ? storedReply?.messageId ?? `live/${run.runId}` : null;

  const cleanStoredFull = cleanMessageText(storedReply?.content);
  const replyCleanFull = run?.status !== "running" && hasStoredReply && cleanStoredFull.length > replyText.length
    ? cleanStoredFull
    : cleanMessageText(replyText);

  const preparedItems = thread.items.map((message) => {
    const cleanFull = message === storedReply ? replyCleanFull : cleanMessageText(message.content);
    const attachments = buildMessageAttachmentViews(
      message.attachments,
      runtime?.resolveMediaUrl,
      runtime?.resolveImagePreview
    );
    const waiting = message === storedReply && waitingForReply;
    const truncated = message.truncated === true;
    const isRunning = message === storedReply && run?.status === "running";
    const visible = !(message.role === "assistant" && !waiting && !truncated && !cleanFull.trim() && attachments.length === 0);
    return { message, cleanFull, attachments, waiting, truncated, isRunning, visible };
  });
  let lastVisibleIndex = -1;
  for (let i = preparedItems.length - 1; i >= 0; i -= 1) {
    if (preparedItems[i].visible) {
      lastVisibleIndex = i;
      break;
    }
  }
  const hasTrailingLiveBubble = Boolean(run && !storedReply && replyMessageId) || waitingForStart;

  const claimedRunKeys = new Set<string>();
  const messages: ChatMessageView[] = [];
  for (let idx = 0; idx < preparedItems.length; idx += 1) {
    const { message, cleanFull, attachments, waiting, truncated, isRunning, visible } = preparedItems[idx];
    if (!visible) {
      continue;
    }
    const isLatest = !hasTrailingLiveBubble && idx === lastVisibleIndex;
    let text: string;
    let collapsed = false;
    let expandable = false;
    let expandLabel = "";
    let clippedByClient = false;

    if (isRunning) {
      text = replyText;
    } else {
      const isHistoryLong =
        !isLatest &&
        (cleanFull.length > COLLAPSE_HISTORY_CHARS || countLines(cleanFull) > COLLAPSE_HISTORY_LINES);
      const isOverDefaultCap = cleanFull.length > MAX_MESSAGE_RENDER_CHARS;
      expandable = isHistoryLong || isOverDefaultCap;
      if (!expandable) {
        text = cleanFull;
      } else {
        const isExpanded = runtime?.expandedMessageIds?.has(message.messageId) === true;
        if (!isExpanded) {
          text = isHistoryLong
            ? collapsePreviewText(cleanFull)
            : renderMessageText(cleanFull, MAX_MESSAGE_RENDER_CHARS);
          collapsed = true;
          expandLabel =
            cleanFull.length > MAX_EXPANDED_MESSAGE_CHARS
              ? "展开更多内容"
              : isHistoryLong
                ? "展开全文"
                : "展开完整内容";
        } else {
          clippedByClient = cleanFull.length > MAX_EXPANDED_MESSAGE_CHARS;
          text = clippedByClient ? renderMessageText(cleanFull, MAX_EXPANDED_MESSAGE_CHARS) : cleanFull;
          collapsed = false;
          expandLabel = "收起";
        }
      }
    }

    const agent = message.role === "assistant" ? chatAgentView(
      thread.messageAgents?.get(message.messageId) ??
        (run && message === storedReply ? agentForRun(run, thread, runtime?.agents) : thread.conversationAgent),
      runtime?.failedAgentIcons
    ) : undefined;
    const runKeySource = message.role === "assistant"
      ? (message === storedReply && run ? run.runId : message.runId)
      : undefined;
    let renderKey = message.messageId;
    if (runKeySource) {
      const candidate = `run/${runKeySource}`;
      if (!claimedRunKeys.has(candidate)) {
        claimedRunKeys.add(candidate);
        renderKey = candidate;
      }
    }
    const imageAttachments = attachments.filter((att) => att.isImage);
    const fileAttachments = attachments.filter((att) => !att.isImage);
    const hasBubble = Boolean(
      waiting ||
      text.trim().length > 0 ||
      fileAttachments.length > 0 ||
      truncated ||
      expandable ||
      clippedByClient
    );
    messages.push({
      id: message.messageId,
      renderKey,
      anchorId: sanitizeAnchorId(renderKey),
      role: message.role,
      roleLabel: agent?.name ?? roleLabelOf(message.role),
      ...(agent ? { agent } : {}),
      text,
      blocks: parseMarkdownCached(text),
      attachments,
      imageAttachments,
      fileAttachments,
      hasBubble,
      running: isRunning,
      waiting,
      truncated,
      collapsed,
      expandable,
      expandLabel,
      clippedByClient,
      at: formatClock(message.createdAt)
    });
  }
  if (run && !storedReply && replyMessageId) {
    const agent = chatAgentView(agentForRun(run, thread, runtime?.agents), runtime?.failedAgentIcons);
    const runKey = `run/${run.runId}`;
    const renderKey = claimedRunKeys.has(runKey) ? replyMessageId : runKey;
    messages.push({
      id: replyMessageId,
      renderKey,
      anchorId: sanitizeAnchorId(renderKey),
      role: "assistant",
      roleLabel: agent.name,
      agent,
      text: replyText,
      blocks: parseMarkdownCached(replyText),
      attachments: [],
      imageAttachments: [],
      fileAttachments: [],
      hasBubble: true,
      running: run.status === "running",
      waiting: waitingForReply,
      truncated: false,
      collapsed: false,
      expandable: false,
      expandLabel: "",
      clippedByClient: false,
      at: ""
    });
  }
  if (waitingForStart) {
    const agent = chatAgentView(thread.conversationAgent, runtime?.failedAgentIcons);
    const pendingId = `pending/${conversationId}`;
    messages.push({
      id: pendingId,
      renderKey: pendingId,
      anchorId: sanitizeAnchorId(pendingId),
      role: "assistant",
      roleLabel: agent.name,
      agent,
      text: "",
      blocks: [],
      attachments: [],
      imageAttachments: [],
      fileAttachments: [],
      hasBubble: true,
      running: true,
      waiting: true,
      truncated: false,
      collapsed: false,
      expandable: false,
      expandLabel: "",
      clippedByClient: false,
      at: ""
    });
  }
  const activeRun = run && runtime
    ? buildRunView(run, runtime.stopState, writable, replyMessageId, !hasStoredReply && replyText.length > 0, waitingForReply)
    : null;
  const rawDraftAttachments = send?.draftAttachments ?? [];
  const draftAttachments = buildDraftAttachmentViews(rawDraftAttachments);
  const sendLocked =
    send?.state?.phase === "sending" || send?.state?.phase === "unknown";
  const hasAttachmentPending = rawDraftAttachments.some((item) => item.status !== "ready");
  const hasReadyAttachment = rawDraftAttachments.some((item) => item.status === "ready");
  const hasDraftText = (send?.draft ?? "").trim().length > 0;

  return {
    banner,
    conversationId,
    title: conversationTitle === null ? shortId(conversationId) : (displayConversationTitle(conversationTitle, 80) || shortId(conversationId)),
    subtitle: shortId(conversationId),
    messages,
    loading: thread.loading,
    hasMore: thread.hasMore,
    loadedOlder: thread.loadedOlder,
    truncated: thread.truncated,
    error: thread.error,
    empty: thread.loaded && messages.length === 0 && activeRun === null && !thread.loading && thread.error === null,
    emptyMessage: readable ? EMPTY_MESSAGES_NONE : EMPTY_MESSAGES_OFFLINE,
    loadOlderEnabled: readable && thread.hasMore && !thread.loading,
    readonlyNotice: send?.enabled === true
      ? (isDemo ? DEMO_CHAT_NOTICE : isAdmin ? ADMIN_CHAT_NOTICE : DEV_SEND_NOTICE)
      : READ_ONLY_NOTICE,
    canSend: send?.enabled === true,
    canAttach:
      writable &&
      run?.status !== "running" &&
      !sendLocked &&
      rawDraftAttachments.length < MAX_MESSAGE_ATTACHMENTS,
    draftAttachments,
    // Plain text only: the draft is bound as text, never interpreted as markup or a scheme.
    draft: send?.draft ?? "",
    sendPhase: send?.state?.phase ?? null,
    sendHint: resolveSendHint(send?.state ?? null, thread, runtime?.run ?? null),
    canSubmit:
      send?.enabled === true &&
      run?.status !== "running" &&
      !sendLocked &&
      !hasAttachmentPending &&
      (hasDraftText || hasReadyAttachment),
    modeLabel: send?.enabled === true && !isAdmin ? (isDemo ? "演示模式" : "本地 DEV") : "",
    activeRun,
    decisions: runtime === undefined ? [] : buildDecisionViews(runtime, writable)
  };
}
