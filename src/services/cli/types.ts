import type { CLIAdapterId } from "@/config/cliAdapters";
import type { CliStreamItem } from "./streamParser";
import type { SkillSnapshot } from "@/services/skills/types";

export interface CLIExecutorOverride {
  id: CLIAdapterId;
  baseAdapter?: CLIAdapterId;
  label?: string;
  binary?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  installHint?: string;
  docsUrl?: string;
  icon?: string;
  enabled?: boolean;
  codexByok?: CLICodexByokConfig;
  claudeByok?: CLIClaudeByokConfig;
  deepseekByok?: CLIDeepSeekByokConfig;
  piByok?: CLIPiByokConfig;
  skillIds?: string[];
}

export interface CLICodexByokConfig {
  enabled?: boolean;
  providerId?: string;
  providerName?: string;
  baseUrl?: string;
  envKey?: string;
  wireApi?: "responses" | "chat";
  apiKey?: string;
  apiKeyPreview?: string;
  models?: CLIByokModel[];
  /** Provider model context window in tokens, when it is not discoverable. */
  contextWindow?: number;
}

export interface CLIClaudeByokConfig {
  enabled?: boolean;
  providerId?: string;
  baseUrl?: string;
  envKey?: string;
  apiKey?: string;
  apiKeyPreview?: string;
  models?: CLIByokModel[];
  /** Provider model context window used as Claude's auto-compact window. */
  contextWindow?: number;
  compaction?: CLIClaudeCompactionConfig;
}

export interface CLIDeepSeekByokConfig {
  enabled?: boolean;
  providerId?: string;
  baseUrl?: string;
  envKey?: string;
  wireApi?: "chat" | "responses";
  apiKey?: string;
  apiKeyPreview?: string;
  officialApiKey?: string;
  officialApiKeyPreview?: string;
  models?: CLIByokModel[];
  /** Provider model context window in tokens. */
  contextWindow?: number;
}

export interface CLIPiByokConfig {
  enabled?: boolean;
  /** Referenced provider id (provider-xxx); when set, baseUrl/key/models come from that provider. */
  providerId?: string;
  /** Protocol selected when referencing a multi-protocol provider (defaults to provider's primary protocol). */
  protocol?: "openai-chat" | "openai-responses" | "anthropic" | "deepseek";
  baseUrl?: string;
  envKey?: string;
  apiKey?: string;
  apiKeyPreview?: string;
  models?: CLIByokModel[];
  /** Provider model context window in tokens. */
  contextWindow?: number;
}

export interface CLIClaudeCompactionConfig {
  /** Automatically compact the Claude conversation as it approaches its limit. */
  enabled?: boolean;
  /** Legacy location for contextWindow; read for backward compatibility. */
  window?: number;
}

export interface CLIByokModel {
  id: string;
  name?: string;
  /** Per-model context window in tokens. */
  contextWindow?: number;
  /** Maximum output tokens per response for Pi. */
  maxTokens?: number;
  /** Whether this model accepts image inputs. */
  supportsVision?: boolean;
}

export interface AgentModelUsage {
  agentId: string;
  agentName: string;
  modelId: string;
  providerId: string;
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  messageCount: number;
  estimatedCostUsd: number;
  attribution: "agent" | "unattributed";
}

export type AgentUsagePeriod = "today" | "week" | "month" | "year" | "all";

export interface AgentUsageSummary {
  period: AgentUsagePeriod;
  byAgentModel: AgentModelUsage[];
  dailyTrend: DailyTokenUsage[];
  hourlyTrend: HourlyTokenUsage[];
  usageSessionCount: number;
  linkedSessionCount: number;
  attributedSessionCount: number;
  ambiguousSessionCount: number;
  coverageGaps: Array<{
    adapter: string;
    sessionCount: number;
    reason: "session_attribution_unavailable" | "tokscale_client_unsupported";
  }>;
  scan: {
    status: "running" | "ok" | "error";
    startedAt?: string;
    completedAt?: string;
    error?: string;
  } | null;
}

export interface DailyTokenUsage {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  messageCount: number;
  totalTokens: number;
}

export interface HourlyTokenUsage {
  hour: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  messageCount: number;
  totalTokens: number;
}

export interface CursorUsageStatus {
  connected: boolean;
  accounts: Array<{ name: string; active: boolean }>;
}

export interface CursorUsageConnectInput {
  token: string;
  accountName?: string;
}

export interface CliPromptAttachment {
  path: string;
  kind: "image" | "document" | "code";
  mimeType?: string;
  name?: string;
}

export interface CliRunArgs {
  sessionId: string;
  /** FreeBuddy conversation that owns UI-scoped tools such as Draft. */
  conversationId?: string;
  agentId: string;
  agentName: string;
  adapter: CLIAdapterId;
  binary?: string;
  extraArgs?: string[];
  prompt: string;
  promptAttachments?: CliPromptAttachment[];
  cwd?: string;
  /** Absolute workspace roots for multi-folder projects (Primary stays in cwd). */
  workspaceRoots?: string[];
  /** Persistence key for tool-session resume. Defaults to cwd when omitted. */
  toolSessionScope?: string;
  /** Concrete CLI session/thread id to resume when available. */
  toolSessionId?: string;
  env?: Record<string, string>;
  approvalMode?: "auto" | "ask";
  configOptionOverrides?: Record<string, string>;
  showStderr?: boolean;
  resumeToolSession?: boolean;
  timeoutMs?: number;
  userMessageId?: string;
  knownStreamMessageIds?: string[];
  knownStreamContentSignatures?: string[];
  knownAgentStreamMessageIds?: string[];
  skills?: SkillSnapshot[];
  announceSkills?: boolean;
}

export interface SessionConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  currentLabel?: string;
  description?: string;
  values?: { id: string; name?: string }[];
}

export interface SessionConfigProbeInput {
  agentId: string;
  adapter: CLIAdapterId;
  binary?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  cwd?: string;
  configOptionOverrides?: Record<string, string>;
}

export type BrowserToolAction =
  | "navigate"
  | "inspect"
  | "screenshot"
  | "click"
  | "fill"
  | "type"
  | "scroll"
  | "eval"
  | "get_dom"
  | "extract"
  | "report"
  | "open"
  | "close"
  | "show";

export type BrowserLoadState = "idle" | "loading" | "ready" | "error";

export interface NativeBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeBrowserState {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
  visible: boolean;
}

// State pushed by the main process, tagged with the conversation whose view it
// describes so a renderer hosting several conversations can ignore the others.
export interface NativeBrowserStateEvent extends NativeBrowserState {
  conversationId: string;
}

export interface BrowserCaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserScreenshot {
  mimeType: "image/png";
  data: string;
  width: number;
  height: number;
}

export interface BrowserConsoleEntry {
  level: "debug" | "info" | "warning" | "error";
  message: string;
  source?: string;
  line?: number;
  timestamp: string;
}

export interface BrowserToolEvent {
  requestId: string;
  conversationId: string;
  cwd: string;
  action: BrowserToolAction;
  params: Record<string, unknown>;
}

export interface BrowserToolResult {
  ok: boolean;
  conversationId: string;
  cwd: string;
  target?: string;
  resolvedUrl?: string;
  loadState?: BrowserLoadState;
  visible?: boolean;
  message?: string;
  error?: string;
  updatedAt?: string;
  diagnostics?: { console: BrowserConsoleEntry[] };
  screenshot?: BrowserScreenshot;
  screenshotError?: string;
  /** Renderer-only capture hint, stripped before the result reaches the agent. */
  captureRect?: BrowserCaptureRect;
  dom?: string;
  result?: unknown;
  rows?: unknown[];
}

export interface BrowserToolResolution {
  requestId: string;
  result: BrowserToolResult;
}

export interface CliPermissionOption {
  optionId: string;
  name?: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface CliPermissionRequest {
  requestId: string;
  sessionId: string;
  acpSessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
    locations?: unknown;
  };
  options: CliPermissionOption[];
}

export interface CliAuthenticationMethod {
  methodId: string;
  name: string;
  description?: string;
}

export interface CliAuthenticationRequest {
  requestId: string;
  sessionId: string;
  agentName: string;
  methods: CliAuthenticationMethod[];
}

export interface CliAuthenticationTerminalRequest {
  requestId: string;
  sessionId: string;
  agentName: string;
  methodName: string;
}

export interface CliAuthControlArgs {
  agentId: string;
  adapter: CLIAdapterId;
  binary?: string;
  extraArgs?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface CliAuthProbeResult {
  authMethods: Array<{
    methodId: string;
    name: string;
    description?: string;
    type: "agent" | "terminal" | "env_var";
  }>;
  logoutSupported: boolean;
}

export type CliEvent =
  | { type: "started"; pid: number }
  | { type: "stdout"; content: string }
  | { type: "stderr"; content: string }
  | { type: "items"; items: CliStreamItem[] }
  | {
      type: "terminal-update";
      terminalId: string;
      output: string;
      truncated?: boolean;
      exitCode?: number | null;
      exited?: boolean;
      running?: boolean;
    }
  | { type: "permission"; request: CliPermissionRequest }
  | { type: "permission-resolved"; requestId: string }
  | { type: "authentication"; request: CliAuthenticationRequest }
  | { type: "authentication-resolved"; requestId: string }
  | {
      type: "authentication-terminal-started";
      request: CliAuthenticationTerminalRequest;
    }
  | {
      type: "authentication-terminal-update";
      requestId: string;
      output: string;
      running: boolean;
      exitCode?: number;
      signal?: number;
    }
  | { type: "authentication-terminal-resolved"; requestId: string }
  | { type: "done"; exitCode: number }
  | { type: "error"; message: string };

export interface CliCheckResult {
  installed: boolean;
  path?: string;
  version?: string;
}

export interface CliInstallResult {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type { CliRuntimeUpdateRequest, CliUpgradePlan } from "../../../electron/shared/cliRuntimeUpdate";

export type CliInstallFailureCode =
  | "tool_missing"
  | "node_arch_mismatch"
  | "timeout"
  | "spawn_error";

export type CliInstallEvent =
  | { type: "stdout" | "stderr"; content: string }
  | {
      type: "done";
      exitCode: number | null;
      failureCode?: CliInstallFailureCode;
      failureDetail?: string;
    };

export interface CliRuntime {
  adapter: string;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  latestVersion?: string;
  minimumVersion?: string;
  updateCheckSupported?: boolean;
  updateStatus?:
    | "idle"
    | "checking"
    | "current"
    | "available"
    | "updating"
    | "updated"
    | "error";
  lastUpdateCheckAt?: string;
  lastUpdateError?: string;
  lastCheckAt?: string;
  lastRunAt?: string;
  lastError?: string;
  updatedAt: string;
}

export interface CodexUsageWindow {
  usedPercent: number;
  leftPercent: number;
  windowSeconds: number;
  resetAfterSeconds: number;
  resetAt: number;
}

export interface CodexResetCredit {
  status: string;
  expiresAt?: number;
}

export interface CodexResetCredits {
  availableCount: number;
  totalCount: number;
  nextExpiresAt?: number;
  credits: CodexResetCredit[];
}

export type CodexUsageResult =
  | {
      ok: true;
      allowed: boolean;
      limitReached: boolean;
      planType?: string;
      windows: CodexUsageWindow[];
      resetCredits?: CodexResetCredits;
      fetchedAt: string;
    }
  | {
      ok: false;
      reason:
        | "missing_auth"
        | "invalid_auth"
        | "expired_token"
        | "request_failed"
        | "invalid_response";
      error?: string;
      fetchedAt: string;
    };

export interface AntigravityQuotaBucket {
  bucketId: string;
  displayName: string;
  window: string;
  windowSeconds: number;
  remainingFraction: number;
  usedPercent: number;
  leftPercent: number;
  resetTime?: string;
  resetAt?: number;
  description?: string;
}

export interface AntigravityQuotaGroup {
  displayName: string;
  description?: string;
  buckets: AntigravityQuotaBucket[];
}

export type AntigravityUsageResult =
  | {
      ok: true;
      email?: string;
      planType?: string;
      groups: AntigravityQuotaGroup[];
      fetchedAt: string;
    }
  | {
      ok: false;
      reason:
        | "missing_auth"
        | "invalid_auth"
        | "expired_token"
        | "request_failed"
        | "invalid_response"
        | "unsupported_platform";
      error?: string;
      fetchedAt: string;
    };

export type {
  CliAccountLoginInput,
  CliAccountMutationResult,
  CliAccountQuotaBucket,
  CliAccountQuotaGroup,
  CliAccountQuotaSnapshot,
  CliAccountStorageMode,
  CliAgentAccount,
  CliAgentSystemAccountState,
  DetectedSystemAccount
} from "../../../electron/shared/cliAccountTypes";

export interface CliTaskRow {
  id: string;
  agentId: string;
  agentName: string;
  adapter: string;
  status: "running" | "done" | "failed" | "killed" | string;
  cwd?: string;
  prompt: string;
  promptSummary?: string;
  sessionId?: string;
  toolSessionId?: string;
  pid?: number;
  exitCode?: number;
  errorMessage?: string;
  logPath?: string;
  startedAt?: string;
  endedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CliTaskLogEntry {
  ts: string;
  type: string;
  content: string;
}

export interface CliTaskLogPage {
  entries: CliTaskLogEntry[];
  total: number;
  truncated: boolean;
}

export interface CliTaskListArgs {
  agentId?: string;
  status?: string;
  limit?: number;
  offset?: number;
}

export interface ToolSessionRecord {
  key: string;
  agentId: string;
  workspacePath: string;
  adapter: string;
  sessionId: string;
  title?: string;
  accountId?: string;
  updatedAt: string;
}

// ---- Conversations -------------------------------------------------------

export interface ChatAttachment {
  id: string;
  kind: "image" | "document" | "code";
  name: string;
  path: string;
  mimeType?: string;
  size?: number;
  extension?: string;
  managed?: boolean;
  created?: boolean;
}

export interface AttachmentCandidate {
  path: string;
  name?: string;
  size?: number;
  mimeType?: string;
  mime_type?: string;
  managed?: boolean;
  created?: boolean;
}

export interface WorkspaceFileMatch {
  /** Path inserted into the composer: relative for single-root, absolute for multi-root. Directories end with "/". */
  path: string;
  name: string;
  directory: string;
  kind: "file" | "directory";
  /** Absolute workspace root when the match came from a multi-root search. */
  root?: string;
  /** Disambiguated display path (basename(root)/rel) for multi-root picker UI. */
  label?: string;
}

export type TaskWorkspaceMode = "local" | "worktree";

export interface GitWorkspaceInfo {
  isGitRepository: boolean;
  root?: string;
  currentBranch?: string;
  branches: string[];
}

export interface PullTaskBranchResult {
  info: GitWorkspaceInfo;
  updated: boolean;
  previousHead: string;
  head: string;
}

export interface CreateTaskBranchInput {
  cwd: string;
  name: string;
  startPoint?: string;
}

export interface PrepareTaskWorkspaceInput {
  cwd: string;
  mode: TaskWorkspaceMode;
  branch?: string;
  taskKey: string;
}

export interface PreparedTaskWorkspace {
  cwd: string;
  sourceCwd: string;
  mode: TaskWorkspaceMode;
  branch?: string;
  gitRoot?: string;
  worktreeRoot?: string;
}

export type AttachmentPrepareRejectionReason = "unsupported_type" | "file_too_large";

export interface AttachmentPrepareRejection {
  name: string;
  reason: AttachmentPrepareRejectionReason;
}

export interface PrepareAttachmentFilesResult {
  candidates: AttachmentCandidate[];
  rejections: AttachmentPrepareRejection[];
  overflow?: boolean;
}

export type ConversationTitleSource = "default" | "prompt" | "agent" | "user";

export interface Project {
  id: string;
  name: string;
  folders: string[];
  primaryPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectInput {
  name: string;
  folders: string[];
  primaryPath: string;
}

export type ConversationKind = "default" | "workflow" | "scheduled" | string;

export interface Conversation {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  adapter: string;
  kind?: ConversationKind;
  metadata?: Record<string, unknown>;
  cwd?: string;
  /** Assigned source path for display; cwd remains the real execution path. */
  sourceCwd?: string;
  projectId?: string;
  approvalMode?: "auto" | "ask";
  configOptionOverrides?: Record<string, string>;
  skillSnapshot: SkillSnapshot[];
  titleSource?: ConversationTitleSource;
  archived: boolean;
  messageQueueSupported?: boolean;
  /** Pinned conversations float to the top of their list group. */
  pinned?: boolean;
  pinnedAt?: string;
  /** Marked as a todo; remains in its regular list and also appears in Todos. */
  todo?: boolean;
  todoAt?: string;
  /** Manual list position; null = order by activity (new arrivals float in). */
  sortPosition?: number | null;
  createdAt: string;
  updatedAt: string;
  lastMessageAt?: string;
  sourceConversationId?: string;
  sourceAgentId?: string;
  sourceAgentName?: string;
  sourceAdapter?: string;
  sourceBriefId?: string;
  ownerId?: string | null;
  ownerUsername?: string | null;
}

export type MessageRole = "user" | "assistant" | "system";
export type MessageStatus =
  | "sent"
  | "running"
  | "done"
  | "failed"
  | "killed"
  | string;

export interface ConversationMessage {
  id: string;
  /** Database insertion order for messages sharing a timestamp. */
  sequence?: number;
  conversationId: string;
  role: MessageRole;
  status: MessageStatus;
  /** For assistant messages: JSON-serialized CliStreamItem[]; for user: text. */
  content: string;
  attachments?: ChatAttachment[];
  skillSnapshot?: SkillSnapshot[];
  taskId?: string;
  agentId?: string;
  agentName?: string;
  adapter?: string;
  roleLabel?: string;
  workflowRunId?: string;
  workflowStepRowId?: string;
  authorUsername?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateConversationInput {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  adapter: string;
  kind?: ConversationKind;
  metadata?: Record<string, unknown>;
  cwd?: string;
  projectId?: string;
  approvalMode?: "auto" | "ask";
  configOptionOverrides?: Record<string, string>;
  skillIds?: string[];
  titleSource?: ConversationTitleSource;
}

export interface ListConversationsArgs {
  archived?: boolean;
  agentId?: string;
  limit?: number;
  includeTodos?: boolean;
  includeId?: string;
}

export interface AppendMessageInput {
  id: string;
  conversationId: string;
  role: MessageRole;
  status: MessageStatus;
  content: string;
  attachments?: ChatAttachment[];
  skillSnapshot?: SkillSnapshot[];
  taskId?: string;
  agentId?: string;
  agentName?: string;
  adapter?: string;
  roleLabel?: string;
  workflowRunId?: string;
  workflowStepRowId?: string;
}

export interface UpdateMessageInput {
  id: string;
  status?: MessageStatus;
  content?: string;
  taskId?: string;
}

// ---- Handoff Brief -------------------------------------------------------

export interface HandoffBriefFileChange {
  path: string;
  action: "edit" | "create" | "delete" | "read" | string;
  toolName?: string;
}

export interface HandoffBriefMessageRef {
  messageId: string;
  role: "user" | "assistant";
  createdAt: string;
  excerpt: string;
}

export interface HandoffBriefSource {
  conversationId: string;
  agentId: string;
  agentName: string;
  adapter: string;
  title: string;
  cwd?: string;
  messageCount: number;
}

export interface HandoffBrief {
  version: 1;
  generatedAt: string;
  source: HandoffBriefSource;
  originalGoal: string;
  recentUserMessages: string[];
  lastAssistantSummary: string;
  fileChanges: HandoffBriefFileChange[];
  transcriptExcerpts: HandoffBriefMessageRef[];
}

export interface PreviewHandoffBriefInput {
  sourceConversationId: string;
}

export interface PreviewHandoffBriefResult {
  brief: HandoffBrief | null;
  warning?: "brief_extraction_failed";
}

export interface TransferConversationInput {
  sourceConversationId: string;
  targetConversationId: string;
  targetAgentId: string;
  targetAgentName: string;
  targetAdapter: string;
  /** Optional session config overrides (model, thought level) for the target conversation. */
  configOptionOverrides?: Record<string, string>;
  /** Optional MCP server IDs override. If not provided, inherits from source conversation. */
  mcpServerIds?: string[];
}

export interface TransferConversationResult {
  conversation: Conversation;
  briefId: string | null;
  seedPrompt: string;
  warning?: "brief_extraction_failed";
}

export interface ForkConversationInput {
  sourceConversationId: string;
  /** Fork point: messages up to and including this one are copied. */
  throughMessageId: string;
  targetConversationId?: string;
  /** Title for the fork; defaults to the source title. */
  title?: string;
}

export interface ForkConversationResult {
  conversation: Conversation;
  copiedMessages: number;
}

export interface ImportCodexSessionResult {
  conversation: Conversation;
  created: boolean;
  rolloutPath: string;
  turns: number;
  messages: number;
  warning?: "resume_session_not_linked";
}

export type ConversationContextReferenceType = "transfer" | "share";

export interface ConversationContextReference {
  id: string;
  snapshotId: string;
  targetConversationId: string;
  /** First user message introducing this share in the complete history. */
  targetMessageId?: string;
  referenceType: ConversationContextReferenceType;
  source: HandoffBriefSource;
  transcriptAvailable: boolean;
  transcriptTruncated: boolean;
  createdAt: string;
}

export interface CreateConversationShareInput {
  sourceConversationId: string;
}

export interface CreateConversationShareResult {
  link: string;
  snapshotId: string;
  source: HandoffBriefSource;
  transcriptAvailable: boolean;
  transcriptTruncated: boolean;
}

export interface ListMessagesQuery {
  limit?: number;
  beforeCreatedAt?: string;
  beforeId?: string;
}

export interface ListMessagesPage {
  messages: ConversationMessage[];
  hasMore: boolean;
}

export interface MessageDetailsPage {
  items?: CliStreamItem[];
  available: boolean;
  text: string;
  nextOffset: number;
  hasMore: boolean;
}

export interface AttachConversationSharesInput {
  targetConversationId: string;
  text: string;
  /** UI hint before the message is saved; not persisted with the reference. */
  targetMessageId?: string;
}

export interface AttachConversationSharesResult {
  references: ConversationContextReference[];
  attachedCount: number;
}

// ---- User MCP Servers (Phase 1) ----

export interface UserMcpServerEnvVar {
  name: string;
  value?: string;
  valuePreview?: string;
  valueEncrypted?: string;
  secret?: boolean;
  hasValue?: boolean;
  previousName?: string;
}

export interface McpOAuthStatus {
  state: "disconnected" | "authorizing" | "connected" | "error";
  error?: string;
  expiresAt?: number;
  sessionOnly?: boolean;
}

export interface UserMcpServerInput {
  id?: string;
  name: string;
  transport?: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: UserMcpServerEnvVar[];
  url?: string;
  headers?: UserMcpServerEnvVar[];
  authType?: "headers" | "oauth";
  oauthClientId?: string;
  oauthScope?: string;
  enabled?: boolean;
}

export interface UserMcpServer {
  id: string;
  name: string;
  transport?: "stdio" | "http" | "sse";
  command: string;
  args: string[];
  env: UserMcpServerEnvVar[];
  url?: string;
  headers?: UserMcpServerEnvVar[];
  authType?: "headers" | "oauth";
  oauthClientId?: string;
  oauthScope?: string;
  oauthStatus?: McpOAuthStatus;
  enabled: boolean;
  lastCheckStatus?: "ok" | "error";
  lastCheckCode?: string;
  lastCheckError?: string;
  lastCheckTools?: string[];
  lastCheckedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserMcpServerSelfCheckResult {
  status: "ok" | "error";
  code?: string;
  error?: string;
  tools?: string[];
  stderr?: string;
}

// ---- ButlerBuddy Async Conversation Digest ----

export type ConversationTopicStatus = "open" | "done" | "blocked" | "abandoned";

export type ConversationDigestStatus =
  | "idle"
  | "queued"
  | "running"
  | "ready"
  | "error";

export type ConversationDigestSource = "rule" | "llm";

export interface ConversationTopic {
  id: string;
  conversationId: string;
  sortOrder: number;
  title: string;
  summary: string;
  status: ConversationTopicStatus;
  source: ConversationDigestSource;
  startMessageId: string;
  endMessageId: string;
  turnCount: number;
  keywords: string[];
  files: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ConversationDigest {
  conversationId: string;
  overallSummary?: string;
  source: ConversationDigestSource;
  status: ConversationDigestStatus;
  lastMessageId?: string;
  lastMessageSeq: number;
  topicCount: number;
  topics: ConversationTopic[];
  error?: string;
  updatedAt: string;
}

export interface ConversationTopicSearchHit {
  topicId: string;
  conversationId: string;
  conversationTitle: string;
  conversationCwd?: string;
  agentId: string;
  agentName: string;
  adapter: string;
  title: string;
  summary: string;
  status: ConversationTopicStatus;
  source: ConversationDigestSource;
  startMessageId: string;
  endMessageId: string;
  files: string[];
  updatedAt: string;
}

export interface ConversationDigestConfig {
  enabled: boolean;
  providerId: string;
  model: string;
  minUserTurns: number;
}

export interface ConversationDigestAvailability {
  hasAvailableProvider: boolean;
  resolvedProviderId?: string;
  resolvedProviderName?: string;
  resolvedModel?: string;
}

export interface ConversationDigestConfigState {
  config: ConversationDigestConfig;
  availability: ConversationDigestAvailability;
}

export interface ConversationDigestChangedEvent {
  conversationId: string;
  status: ConversationDigestStatus;
  source: ConversationDigestSource;
  updatedAt: string;
}

export type {
  DailyWorkBrief,
  DailyWorkBriefChangedEvent,
  DailyWorkBriefConfig,
  DailyWorkBriefConfigState,
  DailyWorkBriefItem,
  DailyWorkBriefItemKind,
  DailyWorkBriefMetrics,
  DailyWorkBriefScope,
  DailyWorkBriefSource,
  DailyWorkBriefStatus,
  DailyWorkBriefWarning
} from "../../../electron/shared/dailyWorkBriefTypes";
