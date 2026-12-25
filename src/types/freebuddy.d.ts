import type { ConversationOverview, FileEditBlobChunk, FileEditPage } from "@freebuddy/protocol";
import type {
  CLIAdapterDefinition,
  CLIAdapterId
} from "@/config/cliAdapters";
import type {
  CLIExecutorOverride,
  CliRunArgs,
  SessionConfigOption,
  SessionConfigProbeInput,
  CliEvent,
  CliRuntime,
  CliCheckResult,
  CliRuntimeUpdateRequest,
  CliUpgradePlan,
  CliInstallResult,
  CliInstallEvent,
  CliTaskRow,
  CliTaskLogPage,
  CliTaskListArgs,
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
  CliAuthControlArgs,
  CliAuthProbeResult,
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
  AppendMessageInput,
  UpdateMessageInput,
  Project,
  ProjectInput,
  BrowserToolEvent,
  NativeBrowserTab,
  NativeBrowserPage,
  BrowserToolAction,
  BrowserToolResult,
  BrowserToolResolution,
  NativeBrowserBounds,
  NativeBrowserState,
  NativeBrowserStateEvent,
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
  ConversationDigestConfig,
  ConversationDigestConfigState,
  ConversationTopicSearchHit,
  DailyWorkBrief,
  DailyWorkBriefChangedEvent,
  DailyWorkBriefConfig,
  DailyWorkBriefConfigState,
  ConversationShareSummary
} from "@/services/cli/types";
import type { CliStreamItem } from "@/services/cli/parsers";
import type {
  WorkflowPlan,
  WorkflowRunRow,
  WorkflowStepRow,
  WorkflowValidationResult
} from "@/services/workflows/types";
import type {
  WorkflowTeam,
  WorkflowTeamPreview,
  WorkflowTeamRole,
  WorkflowTeamPolicy,
  WorkflowTemplate2,
  DelegationTeam,
  DelegationRosterEntry,
  DelegationPolicy
} from "@/services/workflowTeams/types";
import type { DelegationEventRow, DelegationRunRow } from "@/services/delegation/client";
import type {
  AddFeedSourceInput,
  FeedItem,
  FeedRefreshResult,
  FeedSource,
  UpdateFeedSourceInput
} from "@/services/feed/types";
import type {
  CreateInfoCardInput,
  InfoCardConfig,
  InfoCardSnapshot,
  MarketProviderConfig,
  MarketSymbolSearchResult,
  UpdateInfoCardInput
} from "@/services/infoCards/types";
import type {
  MarketInstallRequest,
  MarketInstallResult,
  MarketProviderInfo,
  MarketSearchResult,
  SkillImportResult,
  SkillMarketProviderId,
  SkillRecord
} from "@/services/skills/types";
import type {
  NativePluginAgent,
  NativePluginCommandResult,
  NativePluginMarketplaceInput,
  NativePluginMutationInput,
  NativePluginSnapshot
} from "@/services/plugins/types";
import type {
  ScheduledTask,
  ScheduledTaskAgent,
  ScheduledTaskDispatchClaimResult,
  ScheduledTaskDispatchOutcome,
  ScheduledTaskInput,
  ScheduledTaskMutationResult,
  ScheduledTaskRun
} from "@/services/scheduledTasks/types";

export {};

declare global {
  interface FreebuddyProviders {
    list(): Promise<import("@/services/providers/types").Provider[]>;
    upsert(
      input: import("@/services/providers/types").ProviderInput & { apiKey?: string }
    ): Promise<import("@/services/providers/types").Provider>;
    remove(id: string): Promise<void>;
    setEnabled(input: {
      id: string;
      enabled: boolean;
    }): Promise<import("@/services/providers/types").Provider>;
    reorder(ids: string[]): Promise<import("@/services/providers/types").Provider[]>;
    test(
      target: string | import("@/services/providers/types").TestProviderOptions
    ): Promise<import("@/services/providers/types").ProviderTestResult>;
    getApiKey(id: string): Promise<string | undefined>;
  }

  interface FreebuddySpeech {
    onToggleDictation(cb: () => void): () => void;
    capture(active: boolean): Promise<boolean>;
    captureStatus(): Promise<boolean>;
    onCaptureChanged(cb: (active: boolean) => void): () => void;
    openMicrophoneSettings(): Promise<boolean>;
    getConfig(): Promise<import("../../electron/shared/speechTypes").SpeechConfigSnapshot>;
    onConfigChanged(cb: () => void): () => void;
    saveProvider(
      input: import("../../electron/shared/speechTypes").SpeechProviderConfigUpdate
    ): Promise<import("../../electron/shared/speechTypes").SpeechProviderConfig>;
    savePreferences(
      patch: Partial<import("../../electron/shared/speechTypes").SpeechPreferences>
    ): Promise<import("../../electron/shared/speechTypes").SpeechPreferences>;
    testProvider(
      req: import("../../electron/shared/speechTypes").SpeechTestRequest
    ): Promise<import("../../electron/shared/speechTypes").SpeechTestResult>;
    transcribe(
      req: import("../../electron/shared/speechTypes").SpeechTranscribeRequest
    ): Promise<import("../../electron/shared/speechTypes").SpeechTranscribeResult>;
    synthesize(
      req: import("../../electron/shared/speechTypes").SpeechSynthesizeRequest
    ): Promise<import("../../electron/shared/speechTypes").SpeechSynthesizeResult>;
    cancel(requestId: string): Promise<boolean>;
    microphoneStatus(): Promise<import("../../electron/shared/speechTypes").SpeechMicrophoneStatus>;
    requestMicrophone(): Promise<import("../../electron/shared/speechTypes").SpeechMicrophoneRequestResult>;
  }

  interface FreebuddyCli {
    listMessageQueues(): Promise<import("../../electron/shared/messageQueueTypes").MessageQueueSnapshot[]>;
    getMessageQueue(id: string): Promise<import("../../electron/shared/messageQueueTypes").MessageQueueSnapshot>;
    changeMessageQueue(input: import("../../electron/shared/messageQueueTypes").MessageQueueCommand): Promise<import("../../electron/shared/messageQueueTypes").MessageQueueSnapshot>;
    claimConversationSend(input: import("../../electron/shared/messageQueueTypes").ConversationSendClaim): Promise<boolean>;
    releaseConversationSend(input: import("../../electron/shared/messageQueueTypes").ConversationSendClaim): Promise<void>;
    listAdapters(): Promise<CLIAdapterDefinition[]>;

    listOverrides(): Promise<CLIExecutorOverride[]>;
    upsertOverride(override: CLIExecutorOverride): Promise<void>;
    resetOverride(id: string): Promise<void>;

    listRuntimes(): Promise<CliRuntime[]>;
    checkUpdates(args: CliRuntimeUpdateRequest): Promise<CliRuntime | undefined>;
    prepareUpgrade(args: CliRuntimeUpdateRequest): Promise<CliUpgradePlan>;
    verifyUpgrade(request: CliRuntimeUpdateRequest, plan: CliUpgradePlan): Promise<CliCheckResult>;
    onRuntimeUpdated(cb: (runtime: CliRuntime) => void): () => void;
    onConversationsChanged(cb: () => void): () => void;
    onMessagesChanged(
      cb: (conversationId: string, options?: { silent?: boolean }) => void
    ): () => void;
    onConversationRead?(cb: (conversationId: string) => void): () => void;
    onConversationDigestChanged?(
      cb: (event: ConversationDigestChangedEvent) => void
    ): () => void;
    onIdlePermission(
      cb: (event: {
        conversationId: string;
        action: "enqueue" | "remove";
        request?: CliPermissionRequest;
        requestId?: string;
      }) => void
    ): () => void;
    codexUsage(): Promise<CodexUsageResult>;
    qoderUsage(): Promise<QoderUsageResult>;
    antigravityUsage(): Promise<AntigravityUsageResult>;
    getAccountsState?(adapter: string): Promise<CliAgentSystemAccountState>;
    importCurrentAccount?(args: {
      adapter: string;
      label?: string;
    }): Promise<CliAccountMutationResult>;
    switchAccount?(args: {
      adapter: string;
      accountId: string;
    }): Promise<CliAccountMutationResult>;
    startAccountLogin?(
      args: CliAccountLoginInput
    ): Promise<CliAccountMutationResult>;
    refreshAccountQuota?(args: {
      adapter: string;
      accountId?: string;
    }): Promise<CliAgentSystemAccountState>;
    renameAccount?(args: {
      id: string;
      label: string;
    }): Promise<CliAccountMutationResult>;
    deleteAccount?(id: string): Promise<CliAgentSystemAccountState>;
    onAccountsChanged?(
      cb: (payload: { adapter?: string; at?: number }) => void
    ): () => void;
    onAccountAuthTerminalEvent?(cb: (event: CliEvent) => void): () => void;
    usageSummary(period?: AgentUsagePeriod): Promise<AgentUsageSummary>;
    refreshUsage(period?: AgentUsagePeriod): Promise<AgentUsageSummary>;
    cursorUsageStatus(): Promise<CursorUsageStatus>;
    connectCursorUsage(input: CursorUsageConnectInput): Promise<CursorUsageStatus>;
    disconnectCursorUsage(): Promise<CursorUsageStatus>;
    openCursorUsageSettings(): Promise<void>;
    probeAuthentication(args: CliAuthControlArgs): Promise<CliAuthProbeResult>;
    logout(args: CliAuthControlArgs): Promise<void>;
    check(
      adapter: string,
      binary?: string,
      env?: Record<string, string>,
      runtimeAdapter?: string
    ): Promise<CliCheckResult>;
    install(adapter: string, command: string): Promise<CliInstallResult>;
    installStream(
      adapter: string,
      command: string,
      cb: (event: CliInstallEvent) => void,
      targetVersion?: string
    ): () => void;

    run(args: CliRunArgs): Promise<{ sessionId: string }>;
    getCachedSessionConfigOptions(
      args: SessionConfigProbeInput
    ): Promise<SessionConfigOption[]>;
    inspectSessionConfigOptions(
      args: SessionConfigProbeInput
    ): Promise<SessionConfigOption[]>;
    kill(sessionId: string): Promise<boolean>;
    permissionDecision(args: {
      sessionId: string;
      requestId: string;
      outcome: "selected" | "cancelled";
      optionId?: string;
    }): Promise<boolean>;
    authenticationDecision(args: {
      sessionId: string;
      requestId: string;
      outcome: "selected" | "cancelled";
      methodId?: string;
    }): Promise<boolean>;
    authenticationTerminalInput(args: {
      sessionId: string;
      requestId: string;
      data: string;
    }): Promise<boolean>;
    authenticationTerminalCancel(args: {
      sessionId: string;
      requestId: string;
    }): Promise<boolean>;

    listTasks(args?: CliTaskListArgs): Promise<CliTaskRow[]>;
    getTask(id: string): Promise<CliTaskRow | undefined>;
    readTaskLog(args: {
      taskId: string;
      startLine?: number;
      limit?: number;
      maxBytes?: number;
    }): Promise<CliTaskLogPage>;

    getToolSession(
      agentId: string,
      workspacePath: string
    ): Promise<ToolSessionRecord | undefined>;
    saveToolSession(args: {
      agentId: string;
      workspacePath: string;
      adapter: CLIAdapterId;
      sessionId: string;
      title?: string;
    }): Promise<void>;

    listProjects(): Promise<Project[]>;
    getProject(id: string): Promise<Project | null>;
    createProject(input: ProjectInput): Promise<Project>;
    ensureProjectForCwd(cwd: string): Promise<Project>;
    updateProject(input: ProjectInput & { id: string }): Promise<Project>;
    deleteProject(id: string): Promise<{ ok: true }>;

    listConversations(args?: ListConversationsArgs): Promise<Conversation[]>;
    listConversationOverviews(conversationIds: string[]): Promise<ConversationOverview[]>;
    getConversationDigest?(conversationId: string): Promise<ConversationDigest | null>;
    refreshConversationDigest?(args: {
      conversationId: string;
      forceRebuild?: boolean;
    }): Promise<ConversationDigest | null>;
    searchConversationTopics?(args: {
      query: string;
      limit?: number;
      includeArchived?: boolean;
    }): Promise<ConversationTopicSearchHit[]>;
    getConversationDigestConfig?(): Promise<ConversationDigestConfigState>;
    setConversationDigestConfig?(
      patch: Partial<ConversationDigestConfig>
    ): Promise<ConversationDigestConfigState>;
    getDailyWorkBrief?(localDate?: string): Promise<DailyWorkBrief | null>;
    getConversationShareSummary?(conversationId: string): Promise<ConversationShareSummary | null>;
    listDailyWorkBriefs?(limit?: number): Promise<DailyWorkBrief[]>;
    generateDailyWorkBrief?(args?: {
      localDate?: string;
      force?: boolean;
    }): Promise<DailyWorkBrief>;
    resolveDailyWorkBriefJump?(args: {
      conversationId?: string;
      topicId?: string;
      startMessageId?: string;
    }): Promise<{ conversationId: string; messageId?: string } | null>;
    getDailyWorkBriefConfig?(): Promise<DailyWorkBriefConfigState>;
    setDailyWorkBriefConfig?(
      patch: Partial<DailyWorkBriefConfig>
    ): Promise<DailyWorkBriefConfigState>;
    onDailyWorkBriefChanged?(
      cb: (event: DailyWorkBriefChangedEvent) => void
    ): () => void;
    getConversation(id: string): Promise<Conversation | undefined>;
    createConversation(
      input: CreateConversationInput
    ): Promise<Conversation>;
    previewHandoffBrief(
      input: PreviewHandoffBriefInput
    ): Promise<PreviewHandoffBriefResult>;
    transferConversation(
      input: TransferConversationInput
    ): Promise<TransferConversationResult>;
    forkConversation(
      input: ForkConversationInput
    ): Promise<ForkConversationResult>;
    importCodexSession(
      sessionId: string
    ): Promise<ImportCodexSessionResult>;
    createConversationShare(
      input: CreateConversationShareInput
    ): Promise<CreateConversationShareResult>;
    attachConversationShares(
      input: AttachConversationSharesInput
    ): Promise<AttachConversationSharesResult>;
    listConversationContextReferences(
      conversationId: string
    ): Promise<ConversationContextReference[]>;
    removeConversationContextReference(input: {
      targetConversationId: string;
      referenceId: string;
    }): Promise<ConversationContextReference[]>;
    renameConversation(
      id: string,
      title: string,
      titleSource?: ConversationTitleSource | null
    ): Promise<void>;
    updateConversationAgentName(
      agentId: string,
      agentName: string
    ): Promise<void>;
    archiveConversation(id: string, archived: boolean): Promise<void>;
    setConversationPinned(id: string, pinned: boolean): Promise<Conversation>;
    setConversationTodo(id: string, todo: boolean): Promise<Conversation>;
    moveConversationToProject(
      id: string,
      projectId: string | null
    ): Promise<Conversation>;
    setConversationOrder(conversationIds: string[]): Promise<Conversation[]>;
    resetConversationOrder(conversationIds: string[]): Promise<Conversation[]>;
    deleteConversation(id: string): Promise<void>;
    setConversationApprovalMode(
      id: string,
      approvalMode: "auto" | "ask" | null
    ): Promise<void>;
    setConversationConfigOptionOverrides(
      id: string,
      overrides: Record<string, string> | null
    ): Promise<Conversation | undefined>;
    setConversationSkills(
      id: string,
      skillIds: string[]
    ): Promise<Conversation | undefined>;
    getConversationMcpServerIds(conversationId: string): Promise<string[]>;
    setConversationMcpServerIds(id: string, mcpServerIds: string[]): Promise<void>;

    listMessages(
      conversationId: string,
      options?: {
        limit?: number;
        beforeCreatedAt?: string;
        beforeId?: string;
      }
    ): Promise<{ messages: ConversationMessage[]; hasMore: boolean }>;
    listMessagesAround?(
      conversationId: string,
      messageId: string
    ): Promise<{ messages: ConversationMessage[]; hasMore: boolean }>;
    listMessage(id: string): Promise<ConversationMessage | undefined>;
    listMessageFileEdits(messageId: string, cursor?: number, groupFiles?: boolean): Promise<FileEditPage>;
    readFileEditBlob(conversationId: string, blobKey: string, offset?: number): Promise<FileEditBlobChunk | undefined>;
    readMessageFileEdit(messageId: string, path: string, turnKey: string, offset?: number): Promise<FileEditBlobChunk | undefined>;
    readMessageDetails(messageId: string, offset?: number): Promise<{
      items?: CliStreamItem[];
      available: boolean; text: string; nextOffset: number; hasMore: boolean;
    }>;
    listFollowupMessages(
      conversationId: string,
      excludeMessageIds: string[]
    ): Promise<ConversationMessage[]>;
    appendMessage(input: AppendMessageInput): Promise<ConversationMessage>;
    updateMessage(input: UpdateMessageInput): Promise<void>;

    selectDirectory(defaultPath?: string): Promise<string | null>;
    inspectTaskWorkspace(cwd: string): Promise<GitWorkspaceInfo>;
    createTaskBranch(input: CreateTaskBranchInput): Promise<GitWorkspaceInfo>;
    pullTaskBranch(cwd: string): Promise<PullTaskBranchResult>;
    prepareTaskWorkspace(
      input: PrepareTaskWorkspaceInput
    ): Promise<PreparedTaskWorkspace>;
    searchWorkspaceFiles(
      cwd: string,
      query: string,
      limit?: number,
      roots?: string[]
    ): Promise<WorkspaceFileMatch[]>;
    selectAttachments(): Promise<AttachmentCandidate[]>;
  prepareAttachmentFiles(
    files: File[],
    limit?: number,
    existingPaths?: string[]
  ): Promise<PrepareAttachmentFilesResult>;
    discardManagedAttachment(filePath: string): Promise<boolean>;
    discardManagedAttachmentIfUnreferenced(filePath: string): Promise<boolean>;
    discardManagedAttachments(paths: string[]): void;
    resolveBrowserEntry(cwd: string): Promise<string | null>;
    readBrowserMarkdown(cwd: string, rel: string): Promise<string | null>;
    openBrowserExternal(url: string): Promise<boolean>;
    showNativeBrowser(
      tab: NativeBrowserTab,
      args: NativeBrowserPage & { bounds?: NativeBrowserBounds }
    ): Promise<NativeBrowserState>;
    setNativeBrowserBounds(tab: NativeBrowserTab, bounds: NativeBrowserBounds): Promise<NativeBrowserState>;
    closeNativeBrowser(tab: NativeBrowserTab): Promise<void>;
    hideNativeBrowser(tab: NativeBrowserTab): Promise<NativeBrowserState>;
    navigateNativeBrowser(tab: NativeBrowserTab, url: string): Promise<NativeBrowserState>;
    goBackNativeBrowser(tab: NativeBrowserTab): Promise<NativeBrowserState>;
    goForwardNativeBrowser(tab: NativeBrowserTab): Promise<NativeBrowserState>;
    reloadNativeBrowser(tab: NativeBrowserTab): Promise<NativeBrowserState>;
    runNativeBrowserTool(
      tab: NativeBrowserTab,
      args: {
        page?: NativeBrowserPage;
        action: BrowserToolAction;
        params: Record<string, unknown>;
      }
    ): Promise<Partial<BrowserToolResult>>;
    getNativeBrowserState(tab: NativeBrowserTab): Promise<NativeBrowserState>;
    onNativeBrowserState(cb: (state: NativeBrowserStateEvent) => void): () => void;
    ensureAgentGuides(
      cwd: string,
      options?: { nativeBrowserTools?: boolean }
    ): Promise<{ path: string; action: "created" | "updated" }[]>;

    onEvent(sessionId: string, cb: (event: CliEvent) => void): () => void;
  }

  interface ExternalShareFile {
    name: string;
    path: string;
    size?: number;
    managed?: boolean;
  }

  interface ExternalSharePayload {
    id: string;
    timestamp: number;
    instruction?: string;
    text?: string;
    files?: ExternalShareFile[];
  }

  interface ShellOpenPayload {
    cwd?: string;
    files?: Array<{
      name: string;
      path: string;
      size?: number;
      mimeType?: string;
      managed?: boolean;
    }>;
  }

  interface FreebuddyWindow {
    getFullscreenState?(): Promise<boolean>;
    setFullscreen?(fullscreen: boolean): Promise<boolean>;
    onChromeVisible(cb: (visible: boolean) => void): () => void;
    onBridge(
      cb: (event: { action: string; params: Record<string, string> }) => void
    ): () => void;
    onBrowserTool(cb: (event: BrowserToolEvent) => void): () => void;
    resolveBrowserTool(resolution: BrowserToolResolution): Promise<boolean>;
    onOpenConversation(
      cb: (conversationId: string, embed?: boolean, messageId?: string) => void
    ): () => void;
    onNewConversation(cb: () => void): () => void;
    onExternalShare(cb: (payload: ExternalSharePayload) => void): () => void;
    onShellOpen(cb: (payload: ShellOpenPayload) => void): () => void;
    onOpenTaskReceipt(cb: () => void): () => void;
    onOpenView(
      cb: (payload: {
        view:
          | "chat"
          | "todos"
          | "scheduledTasks"
          | "workflowTeams"
          | "usage"
          | "freebie"
          | "dailyBrief"
          | string;
        teamId?: string;
        create?: boolean;
        date?: string;
      }) => void
    ): () => void;
    onOpenSettings(cb: (tab: string) => void): () => void;
    onMcpImport?(
      cb: (payload: import("../../electron/shared/mcpSchemeLink").McpSchemeImportEvent) => void
    ): () => void;
    consumePendingMcpImport?(): Promise<
      import("../../electron/shared/mcpSchemeLink").McpSchemeImportEvent | null
    >;
    onAppearanceChanged(cb: (theme: string) => void): () => void;
    setUiPresence(snapshot: {
      workspaceView: "chat" | "im" | "conversationBoard" | "todos" | "scheduledTasks" | "workflowTeams" | "usage" | "freebie" | "dailyBrief";
      settingsOpen: boolean;
      settingsTab:
        | "todos"
        | "scheduledTasks"
        | "workflowTeams"
        | "freebie"
        | "dailyBrief"
        | "general"
        | "cli"
        | "providers"
        | "speech"
        | "mcp"
        | "skills"
        | "plugins"
        | "feed"
        | "usage"
        | "archived"
        | "remote"
        | "about"
        | null;
      activeConversation: {
        id: string;
        title: string;
        agentId: string;
        agentName: string;
      } | null;
      streaming: boolean;
      runningTasks: Array<{
        id: string;
        title: string;
      }>;
      completedUnreadTasks: Array<{
        id: string;
        title: string;
        result: "success" | "failure";
        completedAt: string;
      }>;
      unreadConversations?: Record<
        string,
        {
          kind: "message" | "success" | "failure";
          at: string;
        }
      >;
      unreadCount: number;
      updatedAt: string;
    }): void;
    broadcastTheme(theme: "system" | "light" | "dark" | string): void;
    notifyTask(payload: {
      kind: "success" | "failure";
      title: string;
      body?: string;
      conversationId?: string;
    }): Promise<void>;
    saveImage(payload: {
      dataUrl: string;
      suggestedName?: string;
    }): Promise<{ path?: string }>;
  }

  interface ButlerBuddyPreferences {
    visible: boolean;
    shortcutEnabled: boolean;
    shortcut: string;
    shortcutRegistered: boolean;
    error?: "shortcutUnavailable";
    mainWindowShortcutEnabled: boolean;
    mainWindowShortcut: string;
    mainWindowShortcutRegistered: boolean;
    mainWindowShortcutError?: "shortcutUnavailable";
  }

  type ButlerBuddyVisualState =
    | "idle"
    | "working"
    | "celebrating"
    | "comforting"
    | "sleeping";

  type ButlerBuddyTaskKind = "running" | "completed" | "failure";

  interface ButlerBuddyRuntimeState {
    visualState: ButlerBuddyVisualState;
    since: string;
    transientUntil?: string;
    taskText?: string;
    taskConversationId?: string;
    taskKind?: ButlerBuddyTaskKind;
    taskCount?: number;
    inboxPendingCount?: number;
    inboxLatestTitle?: string;
  }

  interface FreebuddyButlerBuddy {
    toggleChat(): void;
    hideChat(): void;
    beginDrag(): void;
    endDrag(): void;
    openMenu(): void;
    openCurrentTask(): void;
    openInbox(): void;
    openConversationInMain(conversationId: string): void;
    startScreenBall(): void;
    stopScreenBall(): void;
    getScreenBallSession(): Promise<{
      sessionId: string;
      display: { id: number | string; x: number; y: number; width: number; height: number };
      petOrigin: { x: number; y: number };
    } | null>;
    publishScreenBallHitRegions(regions: Array<{
      id: string;
      x: number;
      y: number;
      width: number;
      height: number;
      kind: "ball" | "control";
    }>): void;
    reportScreenBallPointer(x: number, y: number): void;
    reportScreenBallHit(sessionId: string, ballId: string): void;
    closeScreenBall(sessionId: string): void;
    onScreenBallSession(cb: (payload: {
      sessionId: string;
      display: { id: number | string; x: number; y: number; width: number; height: number };
      petOrigin: { x: number; y: number };
    }) => void): () => void;
    onScreenBallHitAccepted(cb: (payload: {
      sessionId: string;
      ballId: string;
    }) => void): () => void;
    getPreferences(): Promise<ButlerBuddyPreferences>;
    getRuntimeState(): Promise<ButlerBuddyRuntimeState | undefined>;
    reportTaskResult(result: "success" | "failure"): void;
    updatePreferences(input: {
      visible?: boolean;
      shortcutEnabled?: boolean;
      shortcut?: string;
      mainWindowShortcutEnabled?: boolean;
      mainWindowShortcut?: string;
    }): Promise<ButlerBuddyPreferences>;
    onNewConversation(cb: () => void): () => void;
    onPreferencesChanged(
      cb: (prefs: ButlerBuddyPreferences) => void
    ): () => void;
    onRuntimeStateChanged(
      cb: (state: ButlerBuddyRuntimeState) => void
    ): () => void;
    onOpenPanel(
      cb: (panel: import("@/services/cli/types").ButlerCompanionPanel) => void
    ): () => void;
    onInboxChanged(cb: (scope: "inbox" | "dispatch" | "settings") => void): () => void;
    onMemoriesChanged(cb: () => void): () => void;
    listMemories(opts?: {
      includeDisabled?: boolean;
    }): Promise<import("@/services/cli/types").ButlerMemoryItem[]>;
    upsertMemory(
      input: import("@/services/cli/types").ButlerMemoryUpsertInput
    ): Promise<import("@/services/cli/types").ButlerMemoryItem>;
    deleteMemory(id: string): Promise<boolean>;
    listInbox(opts?: {
      status?: import("@/services/cli/types").ButlerInboxStatus | "all";
      limit?: number;
    }): Promise<import("@/services/cli/types").ButlerInboxItem[]>;
    getInboxSummary(): Promise<import("@/services/cli/types").ButlerInboxSummary>;
    createInboxItem(
      input: import("@/services/cli/types").ButlerInboxCreateInput
    ): Promise<import("@/services/cli/types").ButlerInboxItem>;
    markInboxRead(id?: string): Promise<number>;
    resolveInboxItem(input: {
      id: string;
      status: "approved" | "dismissed" | "resolved";
      resolutionNote?: string;
    }): Promise<import("@/services/cli/types").ButlerInboxItem | undefined>;
    approveInboxItem(input: {
      id: string;
      resolutionNote?: string;
    }): Promise<{
      item: import("@/services/cli/types").ButlerInboxItem;
      executed: boolean;
      backgroundRunStarted?: boolean;
      conversationId?: string;
    }>;
    getProactiveSettings(): Promise<
      import("@/services/cli/types").ButlerProactiveSettings
    >;
    setProactiveSettings(
      patch: Partial<import("@/services/cli/types").ButlerProactiveSettings>
    ): Promise<import("@/services/cli/types").ButlerProactiveSettings>;
    listDispatches(opts?: {
      status?: import("@/services/cli/types").ButlerDispatchStatus | "all";
      limit?: number;
    }): Promise<import("@/services/cli/types").ButlerDispatchedTask[]>;
    cancelDispatch(
      dispatchId: string
    ): Promise<import("@/services/cli/types").ButlerDispatchedTask>;
    inspectWorktree(
      dispatchId: string
    ): Promise<import("@/services/cli/types").ButlerWorktreeInspectResult>;
    applyWorktree(input: {
      dispatchId: string;
      allowDirtyTarget?: boolean;
      cleanupAfterApply?: boolean;
    }): Promise<import("@/services/cli/types").ButlerWorktreeApplyResult>;
    cleanupWorktree(
      dispatchId: string
    ): Promise<import("@/services/cli/types").ButlerWorktreeCleanupResult>;
    deleteInboxItem(id: string): Promise<boolean>;
    draftSkillFromConversation(input: {
      conversationId: string;
      hint?: string;
    }): Promise<import("@/services/cli/types").ButlerSkillDraft>;
    saveDistilledSkill(input: {
      markdown: string;
      attachToButler?: boolean;
      conversationId?: string;
      allowOverwrite?: boolean;
    }): Promise<import("@/services/skills/types").SkillRecord>;
    listLearnedSkills(): Promise<string[]>;
    removeLearnedSkill(skillId: string): Promise<string[]>;
  }

  interface FreebuddySettings {
    getSetting(key: string): Promise<string | null>;
    setSetting(key: string, value: string): Promise<void>;
  }

  interface FreebuddyFeed {
    listSources(): Promise<FeedSource[]>;
    addSource(input: AddFeedSourceInput): Promise<FeedSource>;
    updateSource(input: UpdateFeedSourceInput): Promise<FeedSource | undefined>;
    deleteSource(id: string): Promise<boolean>;
    listItems(args?: { limit?: number; offset?: number }): Promise<FeedItem[]>;
    refreshSource(id: string): Promise<FeedRefreshResult>;
    refreshAll(): Promise<FeedRefreshResult[]>;
    markInterpreted(id: string): Promise<FeedItem | undefined>;
  }

  interface FreebuddyInfoCards {
    list(): Promise<InfoCardConfig[]>;
    create(input: CreateInfoCardInput): Promise<InfoCardConfig>;
    update(input: UpdateInfoCardInput): Promise<InfoCardConfig | undefined>;
    delete(id: string): Promise<boolean>;
    reorder(ids: string[]): Promise<InfoCardConfig[]>;
    snapshot(id: string): Promise<InfoCardSnapshot>;
    refresh(id: string, timeZone?: string): Promise<InfoCardSnapshot>;
    marketProvider(): Promise<MarketProviderConfig>;
    searchMarketSymbols(query: string): Promise<MarketSymbolSearchResult[]>;
    onChanged(cb: () => void): () => void;
  }

  interface FreebuddySkills {
    list(): Promise<SkillRecord[]>;
    import(sourcePath: string): Promise<SkillImportResult>;
    setEnabled(id: string, enabled: boolean): Promise<SkillRecord | undefined>;
    setTrusted(id: string, trusted: boolean): Promise<SkillRecord | undefined>;
    delete(id: string): Promise<boolean>;
    read(id: string): Promise<string | undefined>;
    selectDirectory(defaultPath?: string): Promise<string | null>;
    selectArchive(): Promise<string | null>;
    reveal(id: string): Promise<boolean>;
    marketProviders(): Promise<MarketProviderInfo[]>;
    getMarketProvider(): Promise<SkillMarketProviderId>;
    setMarketProvider(provider: SkillMarketProviderId): Promise<SkillMarketProviderId>;
    searchMarket(args: {
      provider?: SkillMarketProviderId;
      query?: string;
      cursor?: string;
      limit?: number;
    }): Promise<MarketSearchResult>;
    installFromMarket(request: MarketInstallRequest): Promise<MarketInstallResult>;
    openMarketUrl(url: string): Promise<boolean>;
    resolveMarketHomepage(args: {
      provider: SkillMarketProviderId;
      slug: string;
      ownerHandle?: string;
      version?: string;
      downloadsHint?: number;
    }): Promise<string | null>;
    onChanged(cb: () => void): () => void;
  }

  interface FreebuddyPlugins {
    list(agent: NativePluginAgent): Promise<NativePluginSnapshot>;
    install(input: NativePluginMutationInput): Promise<NativePluginCommandResult>;
    update(input: NativePluginMutationInput): Promise<NativePluginCommandResult>;
    uninstall(input: NativePluginMutationInput): Promise<NativePluginCommandResult>;
    addMarketplace(input: NativePluginMarketplaceInput): Promise<NativePluginCommandResult>;
    updateMarketplace(input: NativePluginMarketplaceInput): Promise<NativePluginCommandResult>;
    removeMarketplace(input: NativePluginMarketplaceInput): Promise<NativePluginCommandResult>;
  }

  interface FreebuddyWorkflow {
    validate(plan: WorkflowPlan): Promise<WorkflowValidationResult>;
    previewReviewLoop(input: {
      goal: string;
      cwd?: string;
      targetPaths?: string[];
    }): Promise<
      | { ok: true; plan: WorkflowPlan }
      | { ok: false; errors: string[] }
    >;
    coordinatorPrompt(input: {
      goal: string;
      cwd?: string;
      targetPaths?: string[];
    }): Promise<string>;
    createRun(input: {
      conversationId?: string;
      plan: WorkflowPlan;
    }): Promise<
      | { ok: true; run: WorkflowRunRow }
      | { ok: false; errors: string[] }
    >;
    start(runId: string): Promise<boolean>;
    pause(runId: string): Promise<boolean>;
    resume(runId: string): Promise<void>;
    stop(runId: string): Promise<boolean>;
    retryStep(args: { runId: string; stepRowId: string }): Promise<void>;
    approveGate(args: { runId: string; phaseId: string }): Promise<boolean>;
    requestGateChanges(args: {
      runId: string;
      phaseId: string;
      feedback: string;
    }): Promise<boolean>;
    continueImplementReview(runId: string): Promise<boolean>;
    getRun(runId: string): Promise<WorkflowRunRow | undefined>;
    listActiveRuns(): Promise<WorkflowRunRow[]>;
    getSteps(runId: string): Promise<WorkflowStepRow[]>;
    listRuns(conversationId: string): Promise<WorkflowRunRow[]>;
    previewTeamRun(input: {
      teamId: string;
      goal: string;
      cwd?: string;
      targetPaths?: string[];
    }): Promise<
      | { ok: true; preview: WorkflowTeamPreview }
      | { ok: false; errors: string[] }
    >;
    createTeamRun(input: {
      teamId: string;
      conversationId?: string;
      goal: string;
      cwd?: string;
      targetPaths?: string[];
    }): Promise<
      | { ok: true; run: WorkflowRunRow }
      | { ok: false; errors: string[] }
    >;
    createDelegationRun(input: {
      teamId: string;
      goal: string;
      cwd?: string;
      conversationId?: string;
    }): Promise<
      | { ok: true; runId: string; conversationId: string }
      | { ok: false; error: string }
    >;
    approveDelegateWrite(input: {
      runId: string;
      approvalId: string;
      approved: boolean;
    }): Promise<boolean>;
    onStepMessage(
      conversationId: string,
      cb: (event: {
        type: "appended" | "updated";
        messageId: string;
      }) => void
    ): () => void;
    onStepEvent(
      conversationId: string,
      cb: (event: { sessionId: string; event: CliEvent }) => void
    ): () => void;
    onRunFinished(
      cb: (event: {
        runId: string;
        conversationId?: string;
        status: string;
        name: string;
      }) => void
    ): () => void;
  }

  interface FreebuddyWorkflowTeams {
    list(): Promise<WorkflowTeam[]>;
    get(id: string): Promise<WorkflowTeam | undefined>;
    create(input: {
      id: string;
      name: string;
      description?: string;
      icon?: string;
      enabled: boolean;
      source: "builtin" | "user";
      roles: WorkflowTeamRole[];
      template: WorkflowTemplate2;
      policy: WorkflowTeamPolicy;
    }): Promise<
      | { ok: true; team: WorkflowTeam }
      | { ok: false; errors: string[] }
    >;
    update(args: {
      id: string;
      patch: {
        name?: string;
        description?: string | null;
        icon?: string | null;
        enabled?: boolean;
        roles?: WorkflowTeamRole[];
        template?: WorkflowTemplate2;
        policy?: WorkflowTeamPolicy;
      };
    }): Promise<
      | { ok: true; team: WorkflowTeam }
      | { ok: false; errors: string[] }
    >;
    delete(id: string): Promise<boolean>;
    seedBuiltins(): Promise<WorkflowTeam[]>;
    onChanged(cb: () => void): () => void;
  }

  interface FreebuddyDelegation {
    listTeams(): Promise<DelegationTeam[]>;
    getTeam(id: string): Promise<DelegationTeam | undefined>;
    createTeam(input: {
      id: string;
      name: string;
      description?: string;
      icon?: string;
      enabled: boolean;
      source: "builtin" | "user";
      entryRoleId: string;
      roster: DelegationRosterEntry[];
      policy: DelegationPolicy;
    }): Promise<DelegationTeam>;
    updateTeam(
      id: string,
      patch: {
        name?: string;
        description?: string | null;
        icon?: string | null;
        enabled?: boolean;
        entryRoleId?: string;
        roster?: DelegationRosterEntry[];
        policy?: DelegationPolicy;
      }
    ): Promise<DelegationTeam | undefined>;
    deleteTeam(id: string): Promise<boolean>;
    getRun(id: string): Promise<unknown>;
    getRunByConversation(
      conversationId: string
    ): Promise<DelegationRunRow | undefined>;
    listEvents(runId: string): Promise<DelegationEventRow[]>;
    listPendingApprovals(
      runId: string
    ): Promise<Array<{ approvalId: string; runId: string }>>;
    stopRun(runId: string): Promise<boolean>;
    pauseRun(runId: string): Promise<boolean>;
    resumeRun(runId: string): Promise<boolean>;
    hasRunForConversation(conversationId: string): Promise<boolean>;
    followUp(input: {
      conversationId: string;
      prompt: string;
    }): Promise<{ ok: true; runId: string } | { ok: false; error: string; code?: string }>;
    onChanged(cb: () => void): () => void;
    onRunFinished(
      cb: (event: {
        runId: string;
        conversationId?: string;
        status: string;
        name: string;
      }) => void
    ): () => void;
  }

  interface FreebuddyScheduledTasks {
    list(): Promise<ScheduledTask[]>;
    listRuns(taskId: string): Promise<ScheduledTaskRun[]>;
    listAgents(): Promise<ScheduledTaskAgent[]>;
    create(input: ScheduledTaskInput): Promise<ScheduledTaskMutationResult>;
    update(args: {
      id: string;
      input: ScheduledTaskInput;
    }): Promise<ScheduledTaskMutationResult>;
    delete(id: string, options?: { preserveAttachments?: boolean }): Promise<boolean>;
    run(id: string): Promise<boolean>;
    claimDispatch(
      id: string,
      options?: { force?: boolean }
    ): Promise<ScheduledTaskDispatchClaimResult>;
    completeDispatch(args: {
      id: string;
      claimToken: string;
      outcome: ScheduledTaskDispatchOutcome;
      error?: string;
      preserveAttachments?: boolean;
    }): Promise<boolean>;
    markWaiting(id: string): Promise<boolean>;
    onChanged(cb: (task?: ScheduledTask) => void): () => void;
  }

  type UpdaterEvent =
    | { type: "checking-for-update" }
    | {
        type: "update-available";
        version: string;
        releaseDate?: string;
        releaseNotes?: unknown;
      }
    | { type: "update-not-available"; version: string }
    | {
        type: "download-progress";
        percent: number;
        transferred: number;
        total: number;
        bytesPerSecond: number;
      }
    | { type: "update-downloaded"; version: string }
    | { type: "error"; message: string };

  interface FreebuddyUpdater {
    getVersion(): Promise<string>;
    check(): Promise<
      | { ok: true; available: boolean; version: string | null }
      | { ok: false; error: string }
    >;
    download(): Promise<{ ok: true } | { ok: false; error: string }>;
    quitAndInstall(): Promise<boolean>;
    onEvent(cb: (event: UpdaterEvent) => void): () => void;
  }

  interface FreebuddyRuntimePack {
    status(): Promise<{
      hostId: string;
      hostVersion: string;
      hostApiVersion: string;
      activeVersion: string | null;
      pendingVersion: string | null;
      lastKnownGoodVersion: string | null;
      channel: string;
      bundledRuntimePath: string | null;
      lastCheckedAt?: string | null;
      lastError?: string | null;
      blockedVersions?: Record<string, { reason: string; failedAt: string }>;
    }>;
    prepare(version?: string): Promise<void>;
    activate(version: string): Promise<void>;
    rollback(): Promise<void>;
    check(): Promise<{ available: boolean; version?: string; reason?: string }>;
    setChannel(channel: "stable" | "beta" | "development"): Promise<void>;
  }

  interface FreebuddyShell {
    showItemInFolder(targetPath: string): Promise<boolean>;
  }

  interface FreebuddyDebugLogs {
    write: (entries: unknown[]) => Promise<unknown>;
    preview: (
      mode: "standard" | "full",
      opts?: { conversationId?: string }
    ) => Promise<{
      environment: Record<string, unknown>;
      files: Array<{
        name: string;
        totalLines: number;
        lines: string[];
        truncated: boolean;
      }>;
    }>;
    prepareSelfCheck: (
      opts: { conversationId: string }
    ) => Promise<{ path: string }>;
    export: (
      mode: "standard" | "full",
      opts?: { conversationId?: string }
    ) => Promise<{ path?: string; canceled?: boolean }>;
  }

  interface DesktopAccountInfo {
    uid: string;
    profile: CloudRemoteOwnerProfile | null;
  }

  interface DesktopDevPersona {
    id: "admin" | "member";
    name: string;
    role: "admin" | "member";
  }

  interface DesktopLogin {
    qrPayload: string;
    check: string;
    expiresAt: number;
    devPersonas?: DesktopDevPersona[];
  }

  interface FreebuddyAccount {
    im(action: string, payload: unknown): Promise<unknown>;
    current(): Promise<DesktopAccountInfo | null>;
    start(): Promise<DesktopLogin | null>;
    poll(): Promise<DesktopAccountInfo | "pending" | "expired">;
    cancel(): Promise<void>;
    logout(): Promise<boolean>;
    signInFromPairedHost?(): Promise<DesktopAccountInfo | null>;
    devConfirm?(persona?: "admin" | "member"): Promise<boolean>;
  }

  interface CloudRemoteStatus {
    enabled: boolean;
    endpoint: string;
    displayName: string;
    hostId: string | null;
    pendingPairingId: string | null;
    state: "disabled" | "unpaired" | "pairing" | "disconnected" | "connecting" | "authenticating" | "online" | "backoff" | "stopped" | "revoked" | "protocol_incompatible" | "auth_failed";
    detail?: string;
    errorCode?: import("@freebuddy/protocol/remote").RemoteErrorCode;
    recovery: "none" | "start_pairing" | "complete_pairing" | "connect_paired" | "re_pair" | "upgrade_client" | "retry_backoff";
    /** Local preference; the system sleep assertion is only held while the connection is active. */
    preventSleep: boolean;
    /**
     * True while the app holds a sleep-prevention assertion. Electron cannot confirm the
     * OS honored it (some Linux sessions lack the required D-Bus services), so present
     * this as "requested", not as a guarantee.
     */
    sleepBlockerActive: boolean;
    ownerUid?: string;
    ownerProfile: CloudRemoteOwnerProfile | null;
  }

  interface CloudRemoteOwnerProfile {
    nickname?: string;
    avatarDataUrl?: string;
    avatarStatus?: "none" | "pending" | "approved" | "rejected";
    updatedAt: string;
  }

  interface CloudRemotePairing {
    pairingId: string;
    displayCode: string;
    expiresAt: string;
    qrPayload: string;
  }

  interface FreebuddyCloudRemote {
    status(): Promise<CloudRemoteStatus>;
    startPairing(input: { endpoint: string; displayName: string }): Promise<CloudRemotePairing | null>;
    cancelPairing(): Promise<CloudRemoteStatus>;
    clearLocalCredentials(): Promise<CloudRemoteStatus>;
    connect(input?: { displayName?: string }): Promise<CloudRemoteStatus>;
    disconnect(): Promise<CloudRemoteStatus>;
    setPreventSleep(enabled: boolean): Promise<CloudRemoteStatus>;
  }

  interface FreebuddyMcpServers {
    list(): Promise<{
      servers: import("@/services/cli/types").UserMcpServer[];
      secretStorageEncrypted: boolean;
    }>;
    get(id: string): Promise<import("@/services/cli/types").UserMcpServer | undefined>;
    create(
      input: import("@/services/cli/types").UserMcpServerInput
    ): Promise<import("@/services/cli/types").UserMcpServer>;
    update(
      id: string,
      input: Partial<import("@/services/cli/types").UserMcpServerInput>
    ): Promise<import("@/services/cli/types").UserMcpServer | undefined>;
    delete(id: string): Promise<boolean>;
    setEnabled(id: string, enabled: boolean): Promise<boolean>;
    selfCheck(
      id: string,
      cwd?: string
    ): Promise<import("@/services/cli/types").UserMcpServerSelfCheckResult>;
    oauthStatus(id: string): Promise<import("@/services/cli/types").McpOAuthStatus>;
    authorize(id: string): Promise<import("@/services/cli/types").McpOAuthStatus>;
    disconnect(id: string): Promise<import("@/services/cli/types").McpOAuthStatus>;
  }

  interface FreebuddyApi {
    platform: string;
    arch: string;
    versions: {
      chrome?: string;
      electron?: string;
      node?: string;
    };
    appVersion: string;
    cli: FreebuddyCli;
    providers?: FreebuddyProviders;
    speech?: FreebuddySpeech;
    mcpServers?: FreebuddyMcpServers;
    workflow: FreebuddyWorkflow;
    workflowTeams: FreebuddyWorkflowTeams;
    delegation: FreebuddyDelegation;
    skills: FreebuddySkills;
    plugins: FreebuddyPlugins;
    scheduledTasks: FreebuddyScheduledTasks;
    settings: FreebuddySettings;
    feed: FreebuddyFeed;
    infoCards: FreebuddyInfoCards;
    window: FreebuddyWindow;
    updater: FreebuddyUpdater;
    runtimePack?: FreebuddyRuntimePack;
    debugLogs: FreebuddyDebugLogs;
    shell: FreebuddyShell;
    account: FreebuddyAccount;
    cloudRemote: FreebuddyCloudRemote;
    butlerBuddy: FreebuddyButlerBuddy;
    docStudio: FreebuddyDocStudio;
  }

  interface FreebuddyDocStudio {
    openWindow(target?: string | { filePath?: string }): Promise<boolean>;
    openConversation(conversationId: string): Promise<boolean>;
    setActiveConversation(conversationId: string | null): Promise<boolean>;
    isConversationEmbedded(conversationId: string): Promise<boolean>;
    getDefaultDirectory(): Promise<string | null>;
    resolveConversationFile(conversationId: string): Promise<string | null>;
    attachFileToConversation(conversationId: string, filePath: string): Promise<boolean>;
    showOpenDialog(defaultPath?: string): Promise<string[] | null>;
    showItemInFolder(filePath: string): Promise<boolean>;
    openConversationInMain(conversationId: string, options?: { embed?: boolean }): Promise<boolean>;
    watchFile(filePath: string): Promise<boolean>;
    unwatchFile(filePath: string): Promise<boolean>;
    getEnginePreview(filePath: string): Promise<{
      success: boolean;
      url?: string;
      error?: string;
    }>;
    getEngineEditorStatus(filePath: string): Promise<{
      success: boolean;
      isDirty?: boolean;
      lastSavedMs?: number;
      error?: string;
    }>;
    getOfficeEngineAddonStatus(): Promise<{
      supported: boolean;
      installed: boolean;
      installing: boolean;
      managedPath: string;
      activePath: string | null;
    }>;
    downloadOfficeEngineAddon(): Promise<{ installedPath: string }>;
    onOfficeEngineDownloadProgress(cb: (progress: { receivedBytes: number; totalBytes: number | null }) => void): () => void;
    onFileChanged(cb: (filePath: string) => void): () => void;
    onFileSavedAs(cb: (filePath: string) => void): () => void;
  }

  interface Window {
    freebuddy?: FreebuddyApi;
  }
}
