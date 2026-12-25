import i18next from "i18next";
import type { ConversationOverview, FileEditBlobChunk, FileEditPage } from "@freebuddy/protocol";
import type {
  CLIExecutorOverride,
  CliCheckResult,
  CliEvent,
  CliInstallResult,
  CliInstallEvent,
  CliAuthControlArgs,
  CliAuthProbeResult,
  CliRunArgs,
  SessionConfigOption,
  SessionConfigProbeInput,
  CliRuntime,
  CliRuntimeUpdateRequest,
  CliUpgradePlan,
  CliTaskListArgs,
  CliTaskLogPage,
  CliTaskRow,
  CodexUsageResult,
  QoderUsageResult,
  AntigravityUsageResult,
  CliAccountLoginInput,
  CliAccountMutationResult,
  CliAgentSystemAccountState,
  AgentUsagePeriod,
  AgentUsageSummary,
  CursorUsageConnectInput,
  CursorUsageStatus,
  ToolSessionRecord,
  Conversation,
  ConversationMessage,
  ConversationTitleSource,
  AttachmentCandidate,
  WorkspaceFileMatch,
  CreateTaskBranchInput,
  GitWorkspaceInfo,
  PullTaskBranchResult,
  PrepareTaskWorkspaceInput,
  PreparedTaskWorkspace,
  PrepareAttachmentFilesResult,
  CreateConversationInput,
  ListConversationsArgs,
  ListMessagesPage,
  MessageDetailsPage,
  ListMessagesQuery,
  AppendMessageInput,
  UpdateMessageInput,
  Project,
  ProjectInput,
  PreviewHandoffBriefInput,
  PreviewHandoffBriefResult,
  TransferConversationInput,
  TransferConversationResult,
  ForkConversationInput,
  ForkConversationResult,
  ImportCodexSessionResult,
  CreateConversationShareInput,
  CreateConversationShareResult,
  AttachConversationSharesInput,
  AttachConversationSharesResult,
  ConversationContextReference,
  ConversationDigest,
  ConversationDigestChangedEvent,
  DailyWorkBrief,
  DailyWorkBriefChangedEvent,
  DailyWorkBriefConfig,
  DailyWorkBriefConfigState,
  ConversationShareSummary,
  ConversationDigestConfig,
  ConversationDigestConfigState,
  ConversationTopicSearchHit,
  NativeBrowserTab,
  NativeBrowserPage,
  BrowserToolAction,
  BrowserToolResult,
  NativeBrowserBounds,
  NativeBrowserState,
  NativeBrowserStateEvent
} from "./types";
import type { CLIAdapterDefinition, CLIAdapterId } from "@/config/cliAdapters";
import { addPluginHostCompatibility } from "@/utils/pluginMentions";
import {
  awaitPendingMcpSelection as waitForMcpSelectionWrite,
  trackMcpSelectionWrite
} from "./pendingMcpSelection";

function api() {
  const cli = window.freebuddy?.cli;
  if (!cli) {
    throw new Error(i18next.t("errors.cliBridgeUnavailable"));
  }
  return cli;
}

export const cliClient = {
  isAvailable(): boolean {
    return Boolean(window.freebuddy?.cli);
  },
  supportsNativeBrowser(): boolean {
    return typeof window.freebuddy?.cli?.showNativeBrowser === "function";
  },

  listAdapters(): Promise<CLIAdapterDefinition[]> {
    return api().listAdapters();
  },

  listOverrides(): Promise<CLIExecutorOverride[]> {
    return api().listOverrides();
  },
  upsertOverride(o: CLIExecutorOverride): Promise<void> {
    return api().upsertOverride(o);
  },
  resetOverride(id: string): Promise<void> {
    return api().resetOverride(id);
  },

  listRuntimes(): Promise<CliRuntime[]> {
    return api().listRuntimes();
  },
  checkUpdates(args: CliRuntimeUpdateRequest): Promise<CliRuntime | undefined> {
    return api().checkUpdates(args);
  },
  prepareUpgrade(args: CliRuntimeUpdateRequest): Promise<CliUpgradePlan> {
    return api().prepareUpgrade(args);
  },
  verifyUpgrade(request: CliRuntimeUpdateRequest, plan: CliUpgradePlan): Promise<CliCheckResult> {
    return api().verifyUpgrade(request, plan);
  },
  codexUsage(): Promise<CodexUsageResult> {
    return api().codexUsage();
  },
  qoderUsage(): Promise<QoderUsageResult> {
    return api().qoderUsage();
  },
  antigravityUsage(): Promise<AntigravityUsageResult> {
    return api().antigravityUsage();
  },
  supportsCliAccounts(): boolean {
    return typeof window.freebuddy?.cli?.getAccountsState === "function";
  },
  getAccountsState(adapter: string): Promise<CliAgentSystemAccountState> {
    const cli = window.freebuddy?.cli;
    if (!cli?.getAccountsState) {
      return Promise.resolve({
        adapter,
        supported: false,
        supportsConcurrentProfiles: false,
        hasRunningTasks: false,
        externalAccountMismatch: false,
        accounts: []
      });
    }
    return cli.getAccountsState(adapter);
  },
  importCurrentAccount(args: {
    adapter: string;
    label?: string;
  }): Promise<CliAccountMutationResult> {
    const cli = api();
    if (!cli.importCurrentAccount) {
      throw new Error("CLI account management is unavailable");
    }
    return cli.importCurrentAccount(args);
  },
  switchAccount(args: {
    adapter: string;
    accountId: string;
  }): Promise<CliAccountMutationResult> {
    const cli = api();
    if (!cli.switchAccount) {
      throw new Error("CLI account management is unavailable");
    }
    return cli.switchAccount(args);
  },
  startAccountLogin(
    args: CliAccountLoginInput
  ): Promise<CliAccountMutationResult> {
    const cli = api();
    if (!cli.startAccountLogin) {
      throw new Error("CLI account management is unavailable");
    }
    return cli.startAccountLogin(args);
  },
  refreshAccountQuota(args: {
    adapter: string;
    accountId?: string;
  }): Promise<CliAgentSystemAccountState> {
    const cli = api();
    if (!cli.refreshAccountQuota) {
      throw new Error("CLI account management is unavailable");
    }
    return cli.refreshAccountQuota(args);
  },
  renameAccount(args: {
    id: string;
    label: string;
  }): Promise<CliAccountMutationResult> {
    const cli = api();
    if (!cli.renameAccount) {
      throw new Error("CLI account management is unavailable");
    }
    return cli.renameAccount(args);
  },
  deleteAccount(id: string): Promise<CliAgentSystemAccountState> {
    const cli = api();
    if (!cli.deleteAccount) {
      throw new Error("CLI account management is unavailable");
    }
    return cli.deleteAccount(id);
  },
  onAccountsChanged(
    cb: (payload: { adapter?: string; at?: number }) => void
  ): () => void {
    return window.freebuddy?.cli?.onAccountsChanged?.(cb) ?? (() => {});
  },
  onAccountAuthTerminalEvent(cb: (event: CliEvent) => void): () => void {
    return window.freebuddy?.cli?.onAccountAuthTerminalEvent?.(cb) ?? (() => {});
  },
  usageSummary(period: AgentUsagePeriod = "all"): Promise<AgentUsageSummary> {
    return api().usageSummary(period);
  },
  refreshUsage(period: AgentUsagePeriod = "all"): Promise<AgentUsageSummary> {
    return api().refreshUsage(period);
  },
  cursorUsageStatus(): Promise<CursorUsageStatus> {
    return api().cursorUsageStatus();
  },
  connectCursorUsage(input: CursorUsageConnectInput): Promise<CursorUsageStatus> {
    return api().connectCursorUsage(input);
  },
  disconnectCursorUsage(): Promise<CursorUsageStatus> {
    return api().disconnectCursorUsage();
  },
  openCursorUsageSettings(): Promise<void> {
    return api().openCursorUsageSettings();
  },
  probeAuthentication(args: CliAuthControlArgs): Promise<CliAuthProbeResult> {
    return api().probeAuthentication(args);
  },
  logout(args: CliAuthControlArgs): Promise<void> {
    return api().logout(args);
  },
  check(
    adapter: string,
    binary?: string,
    env?: Record<string, string>,
    runtimeAdapter?: string
  ): Promise<CliCheckResult> {
    return api().check(adapter, binary, env, runtimeAdapter);
  },
  install(adapter: string, command: string): Promise<CliInstallResult> {
    return api().install(adapter, command);
  },
  installStream(
    adapter: string,
    command: string,
    cb: (event: CliInstallEvent) => void,
    targetVersion?: string
  ): () => void {
    return api().installStream(adapter, command, cb, targetVersion);
  },

  run(args: CliRunArgs): Promise<{ sessionId: string }> {
    return api().run({
      ...args,
      prompt: addPluginHostCompatibility(args.prompt, args.adapter)
    });
  },
  getCachedSessionConfigOptions(
    args: SessionConfigProbeInput
  ): Promise<SessionConfigOption[]> {
    return api().getCachedSessionConfigOptions(args);
  },
  inspectSessionConfigOptions(
    args: SessionConfigProbeInput
  ): Promise<SessionConfigOption[]> {
    return api().inspectSessionConfigOptions(args);
  },
  kill(sessionId: string): Promise<boolean> {
    return api().kill(sessionId);
  },
  permissionDecision(args: {
    sessionId: string;
    requestId: string;
    outcome: "selected" | "cancelled";
    optionId?: string;
  }): Promise<boolean> {
    return api().permissionDecision(args);
  },
  authenticationDecision(args: {
    sessionId: string;
    requestId: string;
    outcome: "selected" | "cancelled";
    methodId?: string;
  }): Promise<boolean> {
    return api().authenticationDecision(args);
  },
  authenticationTerminalInput(args: {
    sessionId: string;
    requestId: string;
    data: string;
  }): Promise<boolean> {
    return api().authenticationTerminalInput(args);
  },
  authenticationTerminalCancel(args: {
    sessionId: string;
    requestId: string;
  }): Promise<boolean> {
    return api().authenticationTerminalCancel(args);
  },

  listTasks(args?: CliTaskListArgs): Promise<CliTaskRow[]> {
    return api().listTasks(args);
  },
  getTask(id: string): Promise<CliTaskRow | undefined> {
    return api().getTask(id);
  },
  readTaskLog(args: {
    taskId: string;
    startLine?: number;
    limit?: number;
    maxBytes?: number;
  }): Promise<CliTaskLogPage> {
    return api().readTaskLog(args);
  },

  getToolSession(
    agentId: string,
    workspacePath: string
  ): Promise<ToolSessionRecord | undefined> {
    return api().getToolSession(agentId, workspacePath);
  },
  saveToolSession(args: {
    agentId: string;
    workspacePath: string;
    adapter: CLIAdapterId;
    sessionId: string;
    title?: string;
  }): Promise<void> {
    return api().saveToolSession(args);
  },

  async listProjects(): Promise<Project[]> {
    if (!this.isAvailable() || typeof api().listProjects !== "function") return [];
    return api().listProjects();
  },
  async getProject(id: string): Promise<Project | null> {
    if (!this.isAvailable() || typeof api().getProject !== "function") return null;
    return api().getProject(id);
  },
  async createProject(input: ProjectInput): Promise<Project> {
    return api().createProject(input);
  },
  async ensureProjectForCwd(cwd: string): Promise<Project> {
    return api().ensureProjectForCwd(cwd);
  },
  async updateProject(input: ProjectInput & { id: string }): Promise<Project> {
    return api().updateProject(input);
  },
  async deleteProject(id: string): Promise<{ ok: true }> {
    return api().deleteProject(id);
  },

  listConversations(args?: ListConversationsArgs): Promise<Conversation[]> {
    return api().listConversations(args);
  },
  listConversationOverviews(conversationIds: string[]): Promise<ConversationOverview[]> {
    return api().listConversationOverviews(conversationIds);
  },
  getConversationDigest(conversationId: string): Promise<ConversationDigest | null> {
    const fn = window.freebuddy?.cli?.getConversationDigest;
    if (!fn) return Promise.resolve(null);
    return fn(conversationId);
  },
  refreshConversationDigest(args: {
    conversationId: string;
    forceRebuild?: boolean;
  }): Promise<ConversationDigest | null> {
    const fn = window.freebuddy?.cli?.refreshConversationDigest;
    if (!fn) return Promise.resolve(null);
    return fn(args);
  },
  searchConversationTopics(args: {
    query: string;
    limit?: number;
    includeArchived?: boolean;
  }): Promise<ConversationTopicSearchHit[]> {
    const fn = window.freebuddy?.cli?.searchConversationTopics;
    if (!fn) return Promise.resolve([]);
    return fn(args);
  },
  getConversationDigestConfig(): Promise<ConversationDigestConfigState | null> {
    const fn = window.freebuddy?.cli?.getConversationDigestConfig;
    if (!fn) return Promise.resolve(null);
    return fn();
  },
  setConversationDigestConfig(
    patch: Partial<ConversationDigestConfig>
  ): Promise<ConversationDigestConfigState | null> {
    const fn = window.freebuddy?.cli?.setConversationDigestConfig;
    if (!fn) return Promise.resolve(null);
    return fn(patch);
  },
  getDailyWorkBrief(localDate?: string): Promise<DailyWorkBrief | null> {
    const fn = window.freebuddy?.cli?.getDailyWorkBrief;
    if (!fn) return Promise.resolve(null);
    return fn(localDate);
  },
  getConversationShareSummary(conversationId: string): Promise<ConversationShareSummary | null> {
    const fn = window.freebuddy?.cli?.getConversationShareSummary;
    if (!fn) return Promise.resolve(null);
    return fn(conversationId);
  },
  listDailyWorkBriefs(limit?: number): Promise<DailyWorkBrief[]> {
    const fn = window.freebuddy?.cli?.listDailyWorkBriefs;
    if (!fn) return Promise.resolve([]);
    return fn(limit);
  },
  generateDailyWorkBrief(args?: {
    localDate?: string;
    force?: boolean;
  }): Promise<DailyWorkBrief | null> {
    const fn = window.freebuddy?.cli?.generateDailyWorkBrief;
    if (!fn) return Promise.resolve(null);
    return fn(args);
  },
  resolveDailyWorkBriefJump(args: {
    conversationId?: string;
    topicId?: string;
    startMessageId?: string;
  }): Promise<{ conversationId: string; messageId?: string } | null> {
    const fn = window.freebuddy?.cli?.resolveDailyWorkBriefJump;
    if (!fn) return Promise.resolve(null);
    return fn(args);
  },
  getDailyWorkBriefConfig(): Promise<DailyWorkBriefConfigState | null> {
    const fn = window.freebuddy?.cli?.getDailyWorkBriefConfig;
    if (!fn) return Promise.resolve(null);
    return fn();
  },
  setDailyWorkBriefConfig(
    patch: Partial<DailyWorkBriefConfig>
  ): Promise<DailyWorkBriefConfigState | null> {
    const fn = window.freebuddy?.cli?.setDailyWorkBriefConfig;
    if (!fn) return Promise.resolve(null);
    return fn(patch);
  },
  onConversationDigestChanged(
    cb: (event: ConversationDigestChangedEvent) => void
  ): () => void {
    const fn = window.freebuddy?.cli?.onConversationDigestChanged;
    return fn ? fn(cb) : () => {};
  },
  onDailyWorkBriefChanged(
    cb: (event: DailyWorkBriefChangedEvent) => void
  ): () => void {
    const fn = window.freebuddy?.cli?.onDailyWorkBriefChanged;
    return fn ? fn(cb) : () => {};
  },
  getConversation(id: string): Promise<Conversation | undefined> {
    return api().getConversation(id);
  },
  createConversation(input: CreateConversationInput): Promise<Conversation> {
    return api().createConversation(input);
  },
  previewHandoffBrief(input: PreviewHandoffBriefInput): Promise<PreviewHandoffBriefResult> {
    return api().previewHandoffBrief(input);
  },

  transferConversation(input: TransferConversationInput): Promise<TransferConversationResult> {
    return api().transferConversation(input);
  },
  forkConversation(input: ForkConversationInput): Promise<ForkConversationResult> {
    return api().forkConversation(input);
  },
  importCodexSession(sessionId: string): Promise<ImportCodexSessionResult> {
    return api().importCodexSession(sessionId);
  },
  createConversationShare(
    input: CreateConversationShareInput
  ): Promise<CreateConversationShareResult> {
    return api().createConversationShare(input);
  },
  attachConversationShares(
    input: AttachConversationSharesInput
  ): Promise<AttachConversationSharesResult> {
    return api().attachConversationShares(input);
  },
  listConversationContextReferences(
    conversationId: string
  ): Promise<ConversationContextReference[]> {
    return api().listConversationContextReferences(conversationId);
  },
  removeConversationContextReference(input: {
    targetConversationId: string;
    referenceId: string;
  }): Promise<ConversationContextReference[]> {
    return api().removeConversationContextReference(input);
  },
  renameConversation(
    id: string,
    title: string,
    titleSource?: ConversationTitleSource | null
  ): Promise<void> {
    return api().renameConversation(id, title, titleSource);
  },
  updateConversationAgentName(
    agentId: string,
    agentName: string
  ): Promise<void> {
    return api().updateConversationAgentName(agentId, agentName);
  },
  archiveConversation(id: string, archived: boolean): Promise<void> {
    return api().archiveConversation(id, archived);
  },
  setConversationPinned(id: string, pinned: boolean): Promise<Conversation> {
    return api().setConversationPinned(id, pinned);
  },
  setConversationTodo(id: string, todo: boolean): Promise<Conversation> {
    return api().setConversationTodo(id, todo);
  },
  moveConversationToProject(
    id: string,
    projectId: string | null
  ): Promise<Conversation> {
    return api().moveConversationToProject(id, projectId);
  },
  setConversationOrder(conversationIds: string[]): Promise<Conversation[]> {
    return api().setConversationOrder(conversationIds);
  },
  resetConversationOrder(conversationIds: string[]): Promise<Conversation[]> {
    return api().resetConversationOrder(conversationIds);
  },
  deleteConversation(id: string): Promise<void> {
    return api().deleteConversation(id);
  },
  setConversationApprovalMode(
    id: string,
    approvalMode: "auto" | "ask" | null
  ): Promise<void> {
    return api().setConversationApprovalMode(id, approvalMode);
  },
  setConversationConfigOptionOverrides(
    id: string,
    overrides: Record<string, string> | null
  ): Promise<Conversation | undefined> {
    return api().setConversationConfigOptionOverrides(id, overrides);
  },
  setConversationSkills(
    id: string,
    skillIds: string[]
  ): Promise<Conversation | undefined> {
    return api().setConversationSkills(id, skillIds);
  },
  getConversationMcpServerIds(conversationId: string): Promise<string[]> {
    return api().getConversationMcpServerIds(conversationId);
  },
  setConversationMcpServerIds(id: string, mcpServerIds: string[]): Promise<void> {
    return trackMcpSelectionWrite(id, () =>
      api().setConversationMcpServerIds(id, mcpServerIds)
    );
  },
  awaitPendingMcpSelection(conversationId: string): Promise<void> {
    return waitForMcpSelectionWrite(conversationId);
  },
  listMessages(
    conversationId: string,
    options?: ListMessagesQuery
  ): Promise<ListMessagesPage> {
    return api().listMessages(conversationId, options);
  },
  listMessagesAround(
    conversationId: string,
    messageId: string
  ): Promise<ListMessagesPage> {
    const fn = window.freebuddy?.cli?.listMessagesAround;
    if (!fn) return api().listMessages(conversationId);
    return fn(conversationId, messageId);
  },
  listMessage(id: string): Promise<ConversationMessage | undefined> {
    return api().listMessage(id);
  },
  readMessageDetails(messageId: string, offset?: number): Promise<MessageDetailsPage> {
    return api().readMessageDetails(messageId, offset);
  },
  listMessageFileEdits(messageId: string, cursor?: number, groupFiles?: boolean): Promise<FileEditPage> {
    return api().listMessageFileEdits(messageId, cursor, groupFiles);
  },
  readFileEditBlob(conversationId: string, blobKey: string, offset?: number): Promise<FileEditBlobChunk | undefined> {
    return api().readFileEditBlob(conversationId, blobKey, offset);
  },
  readMessageFileEdit(messageId: string, path: string, turnKey: string, offset?: number): Promise<FileEditBlobChunk | undefined> {
    return api().readMessageFileEdit(messageId, path, turnKey, offset);
  },
  listFollowupMessages(
    conversationId: string,
    excludeMessageIds: string[]
  ): Promise<ConversationMessage[]> {
    return api().listFollowupMessages(conversationId, excludeMessageIds);
  },
  appendMessage(input: AppendMessageInput): Promise<ConversationMessage> {
    return api().appendMessage(input);
  },
  isMessageQueueAvailable(): boolean {
    const host = window.freebuddy?.cli;
    return Boolean(host && Object.hasOwn(host, "listMessageQueues") && typeof host.listMessageQueues === "function");
  },
  listMessageQueues() { return api().listMessageQueues(); },
  getMessageQueue(id: string) { return api().getMessageQueue(id); },
  changeMessageQueue(input: import("../../../electron/shared/messageQueueTypes").MessageQueueCommand) { return api().changeMessageQueue(input); },
  claimConversationSend(input: import("../../../electron/shared/messageQueueTypes").ConversationSendClaim) { return api().claimConversationSend(input); },
  releaseConversationSend(input: import("../../../electron/shared/messageQueueTypes").ConversationSendClaim) { return api().releaseConversationSend(input); },
  updateMessage(input: UpdateMessageInput): Promise<void> {
    return api().updateMessage(input);
  },
  selectDirectory(defaultPath?: string): Promise<string | null> {
    return api().selectDirectory(defaultPath);
  },
  inspectTaskWorkspace(cwd: string): Promise<GitWorkspaceInfo> {
    return api().inspectTaskWorkspace(cwd);
  },
  createTaskBranch(input: CreateTaskBranchInput): Promise<GitWorkspaceInfo> {
    return api().createTaskBranch(input);
  },
  pullTaskBranch(cwd: string): Promise<PullTaskBranchResult> {
    return api().pullTaskBranch(cwd);
  },
  prepareTaskWorkspace(
    input: PrepareTaskWorkspaceInput
  ): Promise<PreparedTaskWorkspace> {
    return api().prepareTaskWorkspace(input);
  },
  searchWorkspaceFiles(
    cwd: string,
    query: string,
    limit?: number,
    roots?: string[]
  ): Promise<WorkspaceFileMatch[]> {
    return api().searchWorkspaceFiles(cwd, query, limit, roots);
  },
  selectAttachments(): Promise<AttachmentCandidate[]> {
    return api().selectAttachments();
  },
  prepareAttachmentFiles(
    files: File[],
    limit?: number,
    existingPaths?: string[]
  ): Promise<PrepareAttachmentFilesResult> {
    return api().prepareAttachmentFiles(files, limit, existingPaths);
  },
  discardManagedAttachment(filePath: string): Promise<boolean> {
    return api().discardManagedAttachment(filePath);
  },
  discardManagedAttachmentIfUnreferenced(filePath: string): Promise<boolean> {
    return api().discardManagedAttachmentIfUnreferenced(filePath);
  },
  discardManagedAttachments(paths: string[]): void {
    api().discardManagedAttachments(paths);
  },
  resolveBrowserEntry(cwd: string): Promise<string | null> {
    return api().resolveBrowserEntry(cwd);
  },
  readBrowserMarkdown(cwd: string, rel: string): Promise<string | null> {
    return api().readBrowserMarkdown(cwd, rel);
  },
  openBrowserExternal(url: string): Promise<boolean> {
    return api().openBrowserExternal(url);
  },
  showNativeBrowser(
    tab: NativeBrowserTab,
    page: NativeBrowserPage,
    bounds?: NativeBrowserBounds
  ): Promise<NativeBrowserState> {
    return api().showNativeBrowser(tab, { ...page, bounds });
  },
  setNativeBrowserBounds(
    tab: NativeBrowserTab,
    bounds: NativeBrowserBounds
  ): Promise<NativeBrowserState> {
    return api().setNativeBrowserBounds(tab, bounds);
  },
  hideNativeBrowser(tab: NativeBrowserTab): Promise<NativeBrowserState> {
    return api().hideNativeBrowser(tab);
  },
  navigateNativeBrowser(tab: NativeBrowserTab, url: string): Promise<NativeBrowserState> {
    return api().navigateNativeBrowser(tab, url);
  },
  goBackNativeBrowser(tab: NativeBrowserTab): Promise<NativeBrowserState> {
    return api().goBackNativeBrowser(tab);
  },
  goForwardNativeBrowser(tab: NativeBrowserTab): Promise<NativeBrowserState> {
    return api().goForwardNativeBrowser(tab);
  },
  reloadNativeBrowser(tab: NativeBrowserTab): Promise<NativeBrowserState> {
    return api().reloadNativeBrowser(tab);
  },
  runNativeBrowserTool(
    tab: NativeBrowserTab,
    action: BrowserToolAction,
    params: Record<string, unknown>,
    page: NativeBrowserPage
  ): Promise<Partial<BrowserToolResult>> {
    return api().runNativeBrowserTool(tab, { action, params, page });
  },
  getNativeBrowserState(tab: NativeBrowserTab): Promise<NativeBrowserState> {
    return api().getNativeBrowserState(tab);
  },
  onNativeBrowserState(cb: (state: NativeBrowserStateEvent) => void): () => void {
    return api().onNativeBrowserState(cb);
  },
  ensureAgentGuides(
    cwd: string,
    options?: { nativeBrowserTools?: boolean }
  ): Promise<{ path: string; action: "created" | "updated" }[]> {
    return api().ensureAgentGuides(cwd, options);
  },

  getSetting(key: string): Promise<string | null> {
    const api = window.freebuddy;
    if (!api) return Promise.resolve(null);
    return api.settings.getSetting(key);
  },
  setSetting(key: string, value: string): Promise<void> {
    const api = window.freebuddy;
    if (!api) return Promise.resolve();
    return api.settings.setSetting(key, value);
  },

  onEvent(sessionId: string, cb: (e: CliEvent) => void): () => void {
    return api().onEvent(sessionId, cb as (e: unknown) => void);
  },

  // ---- User MCP Servers ----
  listUserMcpServers(): Promise<{
    servers: import("./types").UserMcpServer[];
    secretStorageEncrypted: boolean;
  }> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers) {
      return Promise.resolve({ servers: [], secretStorageEncrypted: true });
    }
    return mcpServers.list();
  },
  getUserMcpServer(id: string): Promise<import("./types").UserMcpServer | undefined> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers) return Promise.resolve(undefined);
    return mcpServers.get(id);
  },
  createUserMcpServer(
    input: import("./types").UserMcpServerInput
  ): Promise<import("./types").UserMcpServer> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers) throw new Error("MCP servers API unavailable");
    return mcpServers.create(input);
  },
  updateUserMcpServer(
    id: string,
    input: Partial<import("./types").UserMcpServerInput>
  ): Promise<import("./types").UserMcpServer | undefined> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers) return Promise.resolve(undefined);
    return mcpServers.update(id, input);
  },
  deleteUserMcpServer(id: string): Promise<boolean> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers) return Promise.resolve(false);
    return mcpServers.delete(id);
  },
  setUserMcpServerEnabled(id: string, enabled: boolean): Promise<boolean> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers) return Promise.resolve(false);
    return mcpServers.setEnabled(id, enabled);
  },
  selfCheckUserMcpServer(
    id: string,
    cwd?: string
  ): Promise<import("./types").UserMcpServerSelfCheckResult> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers) return Promise.resolve({ status: "error" as const, error: "MCP servers API unavailable" });
    return mcpServers.selfCheck(id, cwd);
  },
  getUserMcpOAuthStatus(id: string): Promise<import("./types").McpOAuthStatus> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers?.oauthStatus) throw new Error("MCP OAuth API unavailable");
    return mcpServers.oauthStatus(id);
  },
  authorizeUserMcpServer(id: string): Promise<import("./types").McpOAuthStatus> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers?.authorize) throw new Error("MCP OAuth API unavailable");
    return mcpServers.authorize(id);
  },
  disconnectUserMcpServer(id: string): Promise<import("./types").McpOAuthStatus> {
    const mcpServers = window.freebuddy?.mcpServers;
    if (!mcpServers?.disconnect) throw new Error("MCP OAuth API unavailable");
    return mcpServers.disconnect(id);
  }
};
