/**
 * Read-only page view models.
 *
 * Pages are intentionally dumb: they render the object these builders return and forward taps to
 * a controller. Everything that decides "what does this state mean to the operator" — tone,
 * labels, empty/loading/offline/terminal messaging, whether an action is even offered — lives
 * here, where it is a pure function of the store state and can be unit-tested without WeChat.
 *
 * Two properties are structural rather than stylistic:
 *
 * 1. **Message content is plain text.** `renderMessageText` normalises line endings, removes C0
 *    control characters and bounds the length. It never produces HTML, Markdown or a link, and the
 *    WXML only ever binds it through `<text>` interpolation. There is therefore no HTML/JS
 *    execution surface and no scheme (web-view, http link, file path) that a host could smuggle
 *    into a page.
 * 2. **The only write surface is one gated plain-text composer.** `ChatView.canSend` is derived
 *    from the App-owned write gate, never from a page-local flag, and the view still has no
 *    decision/terminal fields.
 */

import type { ConversationListState } from "../stores/conversationStore";
import type { ConnectionState } from "../stores/connectionStore";
import type { HostState } from "../stores/hostStore";
import type { MessageThreadState } from "../stores/messageStore";
import type { RunStoreState, TrackedDecision, TrackedRun } from "../stores/runStore";
import type {
  ConversationSummary,
  MessageSummary,
  RemoteId,
  RemoteStreamItem
} from "../protocol/remote.generated";
import type { ConnectionStatus } from "../services/relaySocket";
import type { SendPhase, SendState } from "../services/sendFlow";
import type { DecisionActionState, StopActionState } from "../services/actionFlow";
import { formatClock, previewText, shortId, type Tone } from "../utils/view";
import { parseMarkdown, type MarkdownBlock } from "../utils/markdown";

/** Routes are constants so a page cannot navigate to an arbitrary path. */
export const ROUTES = {
  login: "/pages/index/index",
  pairing: "/pages/pairing/pairing",
  home: "/pages/home/home",
  conversations: "/pages/conversations/conversations",
  chat: "/pages/chat/chat"
} as const;

export type RouteName = keyof typeof ROUTES;

export const MAX_ROUTE_ID_CHARS = 128;

export function routeTo(name: RouteName): string {
  return ROUTES[name];
}

export function chatRoute(conversationId: RemoteId): string {
  return `${ROUTES.chat}?conversationId=${encodeURIComponent(conversationId)}`;
}

/**
 * Reads the conversation id out of a page query. Bounded and type-checked, so a hand-typed or
 * truncated query cannot become an RPC parameter the protocol would reject anyway.
 */
export function readConversationId(query: Record<string, unknown> | undefined): RemoteId | null {
  const raw = query?.conversationId;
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
}

export function buildConnectionBanner(state: ConnectionState): ConnectionBanner {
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
    case "connecting":
      return { ...base, tone: "neutral", label: "连接中", detail: "正在建立连接", canReconnect: false, needsCredential: false, terminal: false };
    case "authenticating":
      return { ...base, tone: "neutral", label: "认证中", detail: "等待 Relay 校验凭证", canReconnect: false, needsCredential: false, terminal: false };
    case "backoff":
      return {
        ...base,
        tone: "warn",
        label: "重连中",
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

export interface HomeRunRowView extends HomeRowView {
  readonly conversationId: string;
  readonly route: string;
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
  readonly activeTasks: readonly HomeRowView[];
  readonly activeRuns: readonly HomeRunRowView[];
  readonly hasPendingDecisions: boolean;
  /** True only when the App write gate is open (signed-in WeChat admin or local-send DEV). */
  readonly canWrite: boolean;
  readonly credentialNotice: string;
  readonly isDevConnection: boolean;
  /** The host the operator selected (pairing claim or explicit DEV target); empty when none. */
  readonly selectedHostId: string;
  /** WeChat administrators can always jump to pairing when unlinked or switching hosts. */
  readonly canOpenPairing: boolean;
  /**
   * The narrow emergency revoke action is offered only to the WeChat-authenticated unique
   * administrator for a selected host. DEV operation tokens are not administrator identities.
   */
  readonly canRevokeHost: boolean;
  readonly revokeHint: string;
}

export interface HomeViewInput {
  readonly connection: ConnectionState;
  readonly host: HostState;
  readonly environmentName: string;
  /** Where the current credential came from; DEV is never presented as a WeChat login. */
  readonly credentialSource: "wechat_code" | "dev_operator_token" | "none";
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

export const REVOKE_HOST_HINT =
  "紧急撤销会解除该主机与当前微信管理员的绑定并立即断开连接；必须重新扫码配对才能恢复。";

export function buildHomeView(input: HomeViewInput): HomeView {
  const { connection, host } = input;
  const status = host.host;
  const hasHost = status !== null;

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
    return {
      id: decision.decisionId,
      title: previewText(decision.summary, 120),
      subtitle: `${decision.kind === "permission" ? "权限" : "认证"} · ${shortId(decision.runId)}`,
      kind: decision.kind,
      conversationId: decision.conversationId,
      canRespond: canWrite && readable && !locked,
      canConfirm: canWrite && readable && action?.phase === "unknown",
      submitting: action?.phase === "submitting",
      unknown: action?.phase === "unknown",
      actionHint: decisionHintOf(action)
    };
  });

  const activeRuns: HomeRunRowView[] = host.activeRuns.map((run) => ({
    id: run.runId,
    conversationId: run.conversationId,
    title: `运行 ${shortId(run.runId)}`,
    subtitle: `会话 ${shortId(run.conversationId)}${run.startedAt ? ` · ${formatClock(run.startedAt)}` : ""}`,
    route: chatRoute(run.conversationId)
  }));

  const activeTasks: HomeRowView[] = host.activeTasks.map((task) => ({
    id: task.taskId,
    title: previewText(task.title, 80),
    subtitle: `${task.status} · ${formatClock(task.updatedAt)}`
  }));

  const isDevConnection = input.credentialSource === "dev_operator_token";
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
    hasPendingDecisions: pendingDecisions.length > 0,
    canWrite,
    credentialNotice: isDevConnection
      ? `环境 ${input.environmentName}：本地 DEV 直连，非微信管理员登录。${canWrite ? DEV_SEND_NOTICE : READ_ONLY_NOTICE}`
      : canWrite
        ? ADMIN_CONTROL_NOTICE
        : `${READ_ONLY_NOTICE}`,
    isDevConnection,
    selectedHostId: selectedHostId ?? "",
    canOpenPairing: input.credentialSource === "wechat_code",
    // Only a WeChat-authenticated administrator may revoke, and only for a selected host.
    canRevokeHost: input.credentialSource === "wechat_code" && selectedHostId !== null,
    revokeHint: REVOKE_HOST_HINT
  };
}

export interface ConversationRowView {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly isRunning: boolean;
  readonly hasPendingDecision: boolean;
}

export interface ConversationListView {
  readonly banner: ConnectionBanner;
  readonly items: readonly ConversationRowView[];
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

export function buildConversationListView(
  list: ConversationListState,
  connection: ConnectionState,
  runs?: RunStoreState
): ConversationListView {
  const banner = buildConnectionBanner(connection);
  const readable = canReadConnection(connection.status);

  const runningConversationIds = new Set<string>();
  const pendingDecisionConversationIds = new Set<string>();
  if (runs !== undefined) {
    for (const runId of runs.runOrder) {
      const run = runs.runsById[runId];
      if (run?.status === "running") {
        runningConversationIds.add(run.conversationId);
      }
    }
    for (const decisionId of runs.decisionOrder) {
      const decision = runs.decisionsById[decisionId];
      if (decision !== undefined && decision.status !== "resolved") {
        pendingDecisionConversationIds.add(decision.conversationId);
      }
    }
  }

  const items: ConversationRowView[] = list.items.map((conversation: ConversationSummary) => {
    const updatedAt = formatClock(conversation.lastMessageAt ?? conversation.updatedAt);
    return {
      id: conversation.conversationId,
      title: previewText(conversation.title, 80),
      subtitle: `${updatedAt} · ${shortId(conversation.conversationId)}`,
      updatedAt,
      archived: conversation.archived,
      isRunning: runningConversationIds.has(conversation.conversationId),
      hasPendingDecision: pendingDecisionConversationIds.has(conversation.conversationId)
    };
  });

  return {
    banner,
    items,
    loading: list.loading,
    refreshing: list.refreshing,
    hasMore: list.hasMore,
    cursor: list.cursor,
    truncated: list.truncated,
    error: list.error,
    empty: list.loaded && items.length === 0 && !list.loading && list.error === null,
    emptyMessage: readable ? EMPTY_CONVERSATIONS_NONE : EMPTY_CONVERSATIONS_OFFLINE,
    loadMoreEnabled: readable && list.hasMore && !list.loading,
    refreshEnabled: readable && !list.loading
  };
}

export interface ChatMessageView {
  readonly id: string;
  readonly role: MessageSummary["role"];
  readonly roleLabel: string;
  readonly text: string;
  readonly blocks: readonly MarkdownBlock[];
  readonly truncated: boolean;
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
  /** The current plain-text draft, owned by the App so it survives page navigation. */
  readonly draft: string;
  /** The one supported write's phase, or null when nothing has been typed or sent. */
  readonly sendPhase: SendPhase | null;
  /** Explicit status text for sending / submitted / error / unknown — never a text-based match. */
  readonly sendHint: string;
  /** False while sending or while the outcome is unknown, so a second tap cannot start a send. */
  readonly canSubmit: boolean;
  /** Header pill: 只读 / 本地 DEV / 管理员控制. */
  readonly modeLabel: string;
  /** The conversation's latest tracked run (live or just ended), or null. */
  readonly activeRun: ChatRunView | null;
  /** Pending decisions for this conversation, plus any with a visible action outcome. */
  readonly decisions: readonly ChatDecisionView[];
}

export interface ChatStreamItemView {
  readonly key: string;
  readonly kind: RemoteStreamItem["kind"];
  readonly badge: string;
  readonly title: string;
  readonly body: string;
  readonly blocks?: readonly MarkdownBlock[];
  readonly collapsible: boolean;
  readonly collapsed: boolean;
  readonly thinkingKey: string;
  readonly tone: "neutral" | "error" | "ok" | "muted";
}

export interface ChatRunView {
  readonly runId: string;
  readonly status: TrackedRun["status"];
  readonly statusLabel: string;
  readonly isRunning: boolean;
  readonly items: readonly ChatStreamItemView[];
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
  readonly expandedThinkingIds?: ReadonlySet<string>;
  readonly isWechatAdmin?: boolean;
}

export interface ChatSendContext {
  readonly enabled: boolean;
  readonly draft: string;
  readonly state: SendState | null;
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

/**
 * Plain-text rendering.
 *
 * Keeps tabs/newlines (readability), drops every other C0/C1 control character, normalises CRLF
 * and bounds the result. Deliberately does not interpret Markdown, HTML, or any scheme: the output
 * is text, and the WXML binds it as text.
 */
export function renderMessageText(content: unknown, max: number = MAX_MESSAGE_RENDER_CHARS): string {
  const text = String(content ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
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

export const DEV_SEND_NOTICE = "本地 DEV 直连：可发送纯文本；消息与运行结果以服务端为准。";
export const ADMIN_CHAT_NOTICE = "微信管理员控制：可发送纯文本、停止运行并响应审批；结果以主机确认为准。";

const THINKING_PREVIEW_CHARS = 120;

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

function formatUsage(item: Extract<RemoteStreamItem, { kind: "usage" }>): string {
  const parts: string[] = [];
  if (item.inputTokens !== undefined) parts.push(`输入 ${item.inputTokens}`);
  if (item.outputTokens !== undefined) parts.push(`输出 ${item.outputTokens}`);
  if (item.totalTokens !== undefined) parts.push(`合计 ${item.totalTokens}`);
  if (item.totalCost !== undefined) parts.push(`费用 ${item.totalCost}`);
  return parts.length > 0 ? parts.join(" · ") : "无用量数据";
}

/**
 * Plain-text projection of one stream item. Every string goes through `renderMessageText`; nothing
 * is interpreted as markup, a link or an executable surface.
 */
export function buildStreamItemView(
  item: RemoteStreamItem,
  key: string,
  expandedThinkingIds?: ReadonlySet<string>
): ChatStreamItemView {
  const base = { key, kind: item.kind, collapsible: false, collapsed: false, thinkingKey: "", tone: "neutral" as const };
  switch (item.kind) {
    case "text": {
      const body = renderMessageText(item.content);
      return {
        ...base,
        badge: item.role === "user" ? "我" : item.role === "system" ? "系统" : "助手",
        title: "",
        body,
        blocks: parseMarkdown(body)
      };
    }
    case "thinking": {
      const expanded = expandedThinkingIds?.has(key) === true;
      const full = renderMessageText(item.content);
      return {
        ...base,
        badge: "思考",
        title: expanded ? "点击收起" : "点击展开",
        body: expanded ? full : renderMessageText(item.content, THINKING_PREVIEW_CHARS),
        collapsible: true,
        collapsed: !expanded,
        thinkingKey: key,
        tone: "muted"
      };
    }
    case "tool-call": {
      const meta = [item.toolKind, item.status].filter((part) => part !== undefined).join(" · ");
      return {
        ...base,
        badge: "工具调用",
        title: `${renderMessageText(item.tool, 128)}${meta ? ` · ${meta}` : ""}`,
        body: item.inputPreview === undefined ? "" : renderMessageText(item.inputPreview, 600),
        tone: item.status === "failed" ? "error" : item.status === "completed" ? "ok" : "neutral"
      };
    }
    case "tool-result":
      return {
        ...base,
        badge: "工具结果",
        title: renderMessageText(item.tool, 128),
        body: renderMessageText(item.content, 1_200),
        tone: item.isError === true ? "error" : "neutral"
      };
    case "command":
      return { ...base, badge: "命令", title: "", body: renderMessageText(item.command, 600) };
    case "command-output":
      return {
        ...base,
        badge: item.stream === "stderr" ? "输出·stderr" : "输出",
        title: "",
        body: renderMessageText(item.content, 1_200),
        tone: item.stream === "stderr" ? "error" : "neutral"
      };
    case "file-edit":
      return {
        ...base,
        badge: `文件·${item.action}`,
        title: renderMessageText(item.path, 300),
        body: item.patch === undefined ? "" : renderMessageText(item.patch, 1_200)
      };
    case "usage":
      return { ...base, badge: "用量", title: "", body: formatUsage(item), tone: "muted" };
    case "error":
      return { ...base, badge: "错误", title: "", body: renderMessageText(item.message, 512), tone: "error" };
    case "done":
      return {
        ...base,
        badge: "完成",
        title: "",
        body: item.exitCode === undefined ? "" : `退出码 ${item.exitCode}`,
        tone: item.exitCode === undefined || item.exitCode === 0 ? "ok" : "error"
      };
    default:
      return { ...base, badge: "未知", title: "", body: "", tone: "muted" };
  }
}

function buildRunView(
  run: TrackedRun,
  thread: MessageThreadState,
  runtime: ChatRuntimeContext,
  writable: boolean
): ChatRunView | null {
  const persistedNonEmpty = new Set(
    thread.items.filter((message) => message.content.trim().length > 0).map((message) => message.messageId)
  );
  const persistedRunAssistant = thread.items.some(
    (message) =>
      message.role === "assistant" &&
      message.runId === run.runId &&
      message.content.trim().length > 0
  );
  const items: ChatStreamItemView[] = [];
  run.items.forEach((item, index) => {
    if (item.kind === "usage" || item.kind === "done") {
      return;
    }
    if ((item.kind === "thinking" || item.kind === "text") && renderMessageText(item.content).trim().length === 0) {
      return;
    }
    // The persisted transcript already shows this message: do not echo it twice.
    if (item.kind === "text" && item.messageId !== undefined && persistedNonEmpty.has(item.messageId)) {
      return;
    }
    // A finished run's assistant text is in the transcript once authoritative readback lands.
    if (item.kind === "text" && run.status === "finished" && item.role === "assistant" && persistedRunAssistant) {
      return;
    }
    items.push(buildStreamItemView(item, `${run.runId}:${index}`, runtime.expandedThinkingIds));
  });
  const stop = runtime.stopState;
  if (
    run.status === "finished" &&
    run.errorMessage === null &&
    stop?.phase !== "unknown" &&
    (persistedRunAssistant || items.length === 0)
  ) {
    return null;
  }
  const locked = stop?.phase === "submitting" || stop?.phase === "unknown";
  return {
    runId: run.runId,
    status: run.status,
    statusLabel: runStatusLabel(run.status),
    isRunning: run.status === "running",
    items,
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

  const messages: ChatMessageView[] = thread.items
    .filter(
      (message) =>
        !(
          message.role === "assistant" &&
          message.content.length === 0 &&
          message.truncated !== true &&
          runtime?.run?.status === "running" &&
          message.runId === runtime.run.runId
        )
    )
    .map((message) => {
      // Never the raw value: control characters are removed and the length is bounded.
      const text = renderMessageText(message.content);
      return {
        id: message.messageId,
        role: message.role,
        roleLabel: roleLabelOf(message.role),
        text,
        blocks: parseMarkdown(text),
        truncated: message.truncated === true,
        at: formatClock(message.createdAt)
      };
    });

  return {
    banner,
    conversationId,
    title: conversationTitle === null ? shortId(conversationId) : previewText(conversationTitle, 80),
    subtitle: shortId(conversationId),
    messages,
    loading: thread.loading,
    hasMore: thread.hasMore,
    loadedOlder: thread.loadedOlder,
    truncated: thread.truncated,
    error: thread.error,
    empty: thread.loaded && messages.length === 0 && !thread.loading && thread.error === null,
    emptyMessage: readable ? EMPTY_MESSAGES_NONE : EMPTY_MESSAGES_OFFLINE,
    loadOlderEnabled: readable && thread.hasMore && !thread.loading,
    readonlyNotice: send?.enabled === true ? (isAdmin ? ADMIN_CHAT_NOTICE : DEV_SEND_NOTICE) : READ_ONLY_NOTICE,
    canSend: send?.enabled === true,
    // Plain text only: the draft is bound as text, never interpreted as markup or a scheme.
    draft: send?.draft ?? "",
    sendPhase: send?.state?.phase ?? null,
    sendHint: resolveSendHint(send?.state ?? null, thread, runtime?.run ?? null),
    canSubmit:
      send?.enabled === true &&
      (send.state?.phase === undefined ||
        (send.state.phase !== "sending" && send.state.phase !== "unknown")) &&
      (send.draft ?? "").trim().length > 0,
    modeLabel: send?.enabled === true ? (isAdmin ? "管理员控制" : "本地 DEV") : "只读",
    activeRun:
      runtime?.run === null || runtime?.run === undefined
        ? null
        : buildRunView(runtime.run, thread, runtime, writable),
    decisions: runtime === undefined ? [] : buildDecisionViews(runtime, writable)
  };
}
