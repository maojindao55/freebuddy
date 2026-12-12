/**
 * Access policy for IPC channels reached over the remote WebUI bridge.
 *
 * This is an allow-list: a channel that is not named here is refused. The
 * previous deny-list let newly added channels become remotely callable by
 * default, which is how `cli:check` (spawns a caller-supplied binary) and
 * `settings:set` (writes any global key) ended up exposed.
 *
 * - `allow`     any authenticated remote user may call it. Several of these
 *               still have their arguments rewritten, see remoteInvokeGuard.
 * - `adminOnly` host-level configuration. Remote sessions never carry the
 *               admin flag today, so in practice this behaves like `deny`
 *               while documenting that a desktop caller is legitimate.
 * - `deny`      never reachable from the network (native dialogs, installers,
 *               updater, remote account administration).
 */
export type RemoteChannelAccess = "allow" | "adminOnly" | "deny";

const ALLOW = [
  "app:getVersion",

  // Conversations and messages. Ownership is enforced inside the handlers
  // through requireOwnedConversation / callerCanAccessMessage.
  "cli:appendMessage",
  "cli:archiveConversation",
  "cli:attachConversationShares",
  "cli:createConversation",
  "cli:createConversationShare",
  "cli:deleteConversation",
  "cli:forkConversation",
  "cli:getConversation",
  "cli:getConversationDigest",
  "cli:listConversationContextReferences",
  "cli:listConversations",
  "cli:listConversationOverviews",
  "cli:listFollowupMessages",
  "cli:listMessage",
  "cli:listMessages",
  "cli:listMessagesAround",
  "cli:readMessageDetails",
  "cli:listMessageFileEdits",
  "cli:moveConversationToProject",
  "cli:readFileEditBlob",
  "cli:readMessageFileEdit",
  "cli:refreshConversationDigest",
  "cli:removeConversationContextReference",
  "cli:renameConversation",
  "cli:resetConversationOrder",
  "cli:searchConversationTopics",
  "cli:setConversationApprovalMode",
  "cli:setConversationConfigOptionOverrides",
  "cli:setConversationOrder",
  "cli:setConversationPinned",
  "cli:setConversationSkills",
  "cli:setConversationTodo",
  "cli:transferConversation",
  "cli:updateConversationAgentName",
  "cli:updateMessage",

  // Agent execution. Executable, argv, environment and cwd are all replaced or
  // validated by the guard before these run.
  "cli:check",
  "cli:getCachedSessionConfigOptions",
  "cli:inspectSessionConfigOptions",
  "cli:kill",
  "cli:run",
  "cli:claimConversationSend",
  "cli:releaseConversationSend",

  // Interactive prompts belonging to an in-flight session.
  "cli:authenticationDecision",
  "cli:authenticationTerminalCancel",
  "cli:authenticationTerminalInput",
  "cli:permissionDecision",

  // Read-only catalogues.
  "cli:listAdapters",
  "cli:listOverrides",
  "cli:listProjects",
  "cli:getProject",
  "cli:listRuntimes",
  "runtime:status",

  // Attachments and browser.
  "browser-tool:resolve",
  "cli:discardManagedAttachment",
  "cli:discardManagedAttachmentIfUnreferenced",
  "cli:ensureAgentGuides",
  "cli:readBrowserMarkdown",
  "cli:resolveBrowserEntry",
  "cli:searchWorkspaceFiles",

  // Usage reporting.
  "cli:codexUsage",
  "cli:antigravityUsage",
  "cli:cursorUsageStatus",
  "cli:refreshUsage",
  "cli:usageSummary",

  // Tool sessions and handoffs.
  "cli:getTask",
  "cli:getToolSession",
  "cli:listTasks",
  "cli:previewHandoffBrief",
  "cli:readTaskLog",
  "cli:saveToolSession",

  // Feeds and info cards (shared host resources, no per-user scoping yet).
  "feed:addSource",
  "feed:deleteSource",
  "feed:listItems",
  "feed:listSources",
  "feed:markInterpreted",
  "feed:refreshAll",
  "feed:refreshSource",
  "feed:updateSource",
  "infoCards:create",
  "infoCards:delete",
  "infoCards:list",
  "infoCards:marketProvider",
  "infoCards:refresh",
  "infoCards:reorder",
  "infoCards:searchMarketSymbols",
  "infoCards:snapshot",
  "infoCards:update",

  "plugins:list",

  // Own identity plus the banner data the web shell renders.
  "remote:getStatus",
  "remote:whoami",

  // Scheduled tasks are scoped by owner_id inside the handlers.
  "scheduledTasks:claimDispatch",
  "scheduledTasks:completeDispatch",
  "scheduledTasks:create",
  "scheduledTasks:delete",
  "scheduledTasks:list",
  "scheduledTasks:listAgents",
  "scheduledTasks:listRuns",
  "scheduledTasks:markWaiting",
  "scheduledTasks:run",
  "scheduledTasks:update",

  // Key-restricted, see REMOTE_READABLE_SETTING_KEYS below.
  "settings:get",
  "settings:set",

  // Read-only skill browsing.
  "skills:getMarketProvider",
  "skills:list",
  "skills:marketProviders",
  "skills:read",
  "skills:resolveMarketHomepage",
  "skills:searchMarket",

  // Workflows are scoped to the owning conversation inside the handlers.
  "workflow:approveDelegateWrite",
  "workflow:approveGate",
  "workflow:continueImplementReview",
  "workflow:coordinatorPrompt",
  "workflow:createDelegationRun",
  "workflow:createRun",
  "workflow:createTeamRun",
  "workflow:getRun",
  "workflow:getSteps",
  "workflow:listActiveRuns",
  "workflow:listRuns",
  "workflow:pause",
  "workflow:previewReviewLoop",
  "workflow:previewTeamRun",
  "workflow:requestGateChanges",
  "workflow:resume",
  "workflow:retryStep",
  "workflow:start",
  "workflow:stop",
  "workflow:validate",
  "workflowTeams:create",
  "workflowTeams:delete",
  "workflowTeams:get",
  "workflowTeams:list",
  "workflowTeams:seedBuiltins",
  "workflowTeams:update",

  // Delegation team CRUD and run/event reads (scoped like workflow teams).
  "delegation:getRun",
  "delegation:getRunByConversation",
  "delegation:getTeam",
  "delegation:listEvents",
  "delegation:listPendingApprovals",
  "delegation:listTeams",
  "delegation:stopRun",
  "delegation:hasRunForConversation",
  "delegation:followUp",

  // Bundled board games (Gomoku / Xiangqi). Ownership is enforced in the
  // handlers through requireOwnedConversation.
  "game:getState",
  "game:playerMove",
  "game:agentMove",
  "game:sendChat",
  "game:resetGame",
  "game:playerResign"
] as const;

const ADMIN_ONLY = [
  // Native desktop outbox v1. Remote clients keep their existing send flow.
  "cli:listMessageQueues",
  "cli:getMessageQueue",
  "cli:changeMessageQueue",
  // Delegation teams are shared host configuration, not per-user resources.
  "delegation:createTeam",
  "delegation:deleteTeam",
  "delegation:updateTeam",

  // Editing an override rewrites the executable and environment used by every
  // later run, so it must not be reachable from a member's browser.
  "cli:upsertOverride",
  "cli:resetOverride",

  // User MCP servers execute arbitrary commands, host-only configuration.
  "mcpServers:list",
  "mcpServers:get",
  "mcpServers:create",
  "mcpServers:update",
  "mcpServers:delete",
  "mcpServers:setEnabled",
  "mcpServers:selfCheck",
  "mcpServers:oauthStatus",
  "mcpServers:authorize",
  "mcpServers:disconnect",

  // Per-conversation MCP server selection - remote users cannot use MCP.
  "cli:getConversationMcpServerIds",
  "cli:setConversationMcpServerIds",

  // Digest provider/model configuration is host-level configuration.
  "cli:getConversationDigestConfig",
  "cli:setConversationDigestConfig",

  // 服务商含 API Key：读是脱敏列表，写是 host 配置，均仅桌面端。
  "providers:list",
  "providers:upsert",
  "providers:delete",
  "providers:setEnabled",
  "providers:reorder",
  "providers:test",
  "providers:getApiKey",

  // 语音服务 (ASR/TTS) 含密钥且依赖本地麦克风，仅限桌面端访问。
  "speech:getConfig",
  "speech:saveProvider",
  "speech:savePreferences",
  "speech:testProvider",
  "speech:transcribe",
  "speech:synthesize",
  "speech:cancel",
  "speech:microphoneStatus",
  "speech:requestMicrophone",
  "speech:openMicrophoneSettings",
  "speech:capture",
  "speech:captureStatus",

  // Host workspace project mounts affect agent cwd/roots; no remote path guard yet.
  "cli:createProject",
  "cli:ensureProjectForCwd",
  "cli:updateProject",
  "cli:deleteProject",

  // Host-level credentials for the coding CLIs.
  "cli:logout",
  "cli:probeAuthentication",
  "cliAccounts:getState",
  "cliAccounts:importCurrent",
  "cliAccounts:switch",
  "cliAccounts:startLogin",
  "cliAccounts:refreshQuota",
  "cliAccounts:rename",
  "cliAccounts:delete",
  "cli:checkUpdates",
  "cli:verifyUpgrade",
  "cli:connectCursorUsage",
  "cli:disconnectCursorUsage",

  // Skills are a shared host resource; mutating them affects every user.
  "skills:delete",
  "skills:setEnabled",
  "skills:setMarketProvider",
  "skills:setTrusted"
] as const;

const DENY = [
  // Delegation pause/resume mutate live host processes and do not yet enforce
  // per-owner access. Keep them desktop-only until that guard exists.
  "delegation:pauseRun",
  "delegation:resumeRun",

  // Debug log export is desktop-only (privacy).
  "debugLog:write",
  "debugLogs:preview",
  "debugLogs:prepareSelfCheck",
  "debugLogs:export",

  // Native dialogs and shell integration have no meaning off-device.
  "cli:selectAttachments",
  "cli:selectDirectory",
  "cli:inspectTaskWorkspace",
  "cli:createTaskBranch",
  "cli:pullTaskBranch",
  "cli:prepareTaskWorkspace",
  "cli:openBrowserExternal",
  "cli:showNativeBrowser",
  "cli:setNativeBrowserBounds",
  "cli:hideNativeBrowser",
  "cli:navigateNativeBrowser",
  "cli:goBackNativeBrowser",
  "cli:goForwardNativeBrowser",
  "cli:reloadNativeBrowser",
  "cli:runNativeBrowserTool",
  "cli:getNativeBrowserState",
  "cli:openCursorUsageSettings",
  "cli:prepareAttachmentFiles",
  // Importing a Codex rollout reads the host's ~/.codex filesystem.
  "cli:importCodexSession",
  "shell:showItemInFolder",
  "skills:selectArchive",
  "skills:selectDirectory",
  "skills:reveal",
  "skills:openMarketUrl",

  // Standalone DocStudio window and office-engine operations
  "docStudio:openWindow",
  "docStudio:openConversation",
  "docStudio:setActiveConversation",
  "docStudio:isConversationEmbedded",
  "docStudio:defaultDirectory",
  "docStudio:showOpenDialog",
  "docStudio:showItemInFolder",
  "docStudio:openConversationInMain",
  "docStudio:watchFile",
  "docStudio:unwatchFile",
  "docStudio:officePreview",
  "docStudio:engineEditorStatus",
  "docStudio:officeEngineAddonStatus",
  "docStudio:officeEngineAddonDownload",
  "docStudio:resolveConversationFile",
  "docStudio:attachFileToConversation",

  // Anything that installs or updates code on the host.
  "cli:install",
  "cli:installStream",
  "cli:prepareUpgrade",
  "skills:import",
  "skills:installFromMarket",
  "plugins:install",
  "plugins:uninstall",
  "plugins:update",
  "plugins:addMarketplace",
  "plugins:updateMarketplace",
  "plugins:removeMarketplace",
  "updater:check",
  "updater:download",
  "updater:quitAndInstall",
  "runtime:prepare",
  "runtime:activate",
  "runtime:rollback",
  "runtime:check",
  "runtime:setChannel",

  // Remote account administration stays on the desktop.
  "remote:setEnabled",
  "remote:createUser",
  "remote:deleteUser",
  "remote:renameUser",
  "remote:setUserDisabled",
  "remote:setUserStrictIsolation",
  "remote:listUsers",
  "remote:listUserRoots",
  "remote:setUserRoots",
  "remote:checkRootsExist",
  "remote:resetUserPassword",
  "remote:setUserPassword",
  "remote:getUserDataFootprint",
  "remote:listSessions",
  "remote:revokeSession",
  "remote:revokeUserSessions",
  "remote:revokeAllSessions",
  "remote:listAuditLog",
  "remote:getServerConfig",
  "remote:setServerConfig",
  "remote:deleteUserData"
] as const;

const POLICY = new Map<string, RemoteChannelAccess>([
  ...ALLOW.map((channel) => [channel, "allow"] as const),
  ...ADMIN_ONLY.map((channel) => [channel, "adminOnly"] as const),
  ...DENY.map((channel) => [channel, "deny"] as const)
]);

export function classifyRemoteChannel(channel: string): RemoteChannelAccess {
  return POLICY.get(channel) ?? "deny";
}

/**
 * Whether the channel appears in the policy at all. The contract test uses
 * this to fail when a newly registered handler has not been classified, so
 * new channels cannot silently inherit a default.
 */
export function isRemoteChannelClassified(channel: string): boolean {
  return POLICY.has(channel);
}

export function isRemoteChannelCallable(channel: string, isAdmin: boolean): boolean {
  const access = classifyRemoteChannel(channel);
  return access === "allow" || (access === "adminOnly" && isAdmin);
}

export function listRemoteChannels(access: RemoteChannelAccess): string[] {
  return [...POLICY.entries()]
    .filter(([, value]) => value === access)
    .map(([channel]) => channel)
    .sort();
}

/**
 * `settings:get` would otherwise hand out the scrypt hash stored under
 * `remote.password`, which is enough to attack offline.
 */
export const REMOTE_READABLE_SETTING_KEYS: readonly string[] = [
  "language",
  "theme",
  "telemetry.enabled",
  "member.runtimeOverrides",
  "ui.sidebarPinnedItems"
];

/** Telemetry is a host-level privacy decision, so it is read-only remotely. */
export const REMOTE_WRITABLE_SETTING_KEYS: readonly string[] = [
  "language",
  "theme",
  "ui.sidebarPinnedItems"
];
