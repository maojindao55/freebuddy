import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";

import { collectPreparedAttachmentsUntilLimit, managedPathsToDiscardAfterPrepare } from "./shared/collectPreparedAttachmentsUntilLimit.js";
import type { CliRuntimeUpdateRequest, CliUpgradePlan } from "./shared/cliRuntimeUpdate.js";
import type {
  NativeBrowserTab,
  NativeBrowserPage,
  BrowserToolAction,
  BrowserToolEvent,
  BrowserToolResolution,
  DraftToolEvent,
  DraftToolResolution
} from "./shared/browserToolProtocol.js";
import type { McpSchemeImportEvent } from "./shared/mcpSchemeLink.js";
import type {
  ButlerCompanionPanel,
  ButlerDispatchStatus,
  ButlerInboxCreateInput,
  ButlerInboxStatus,
  ButlerMemoryUpsertInput,
  ButlerProactiveSettings
} from "./shared/butlerDotTypes.js";

type CliInstallEvent =
  | { type: "stdout" | "stderr"; content: string }
  | {
      type: "done";
      exitCode: number | null;
      failureCode?:
        | "tool_missing"
        | "node_arch_mismatch"
        | "timeout"
        | "spawn_error";
      failureDetail?: string;
    };

type CliInstallWireEvent = CliInstallEvent & { requestId: string };

let cliInstallRequestSequence = 0;

function nextCliInstallRequestId(): string {
  cliInstallRequestSequence += 1;
  return `cli-install-${Date.now()}-${cliInstallRequestSequence}`;
}

const cli = {
  listAdapters: () => ipcRenderer.invoke("cli:listAdapters"),
  listOverrides: () => ipcRenderer.invoke("cli:listOverrides"),
  upsertOverride: (o: unknown) => ipcRenderer.invoke("cli:upsertOverride", o),
  resetOverride: (id: string) => ipcRenderer.invoke("cli:resetOverride", id),
  listRuntimes: () => ipcRenderer.invoke("cli:listRuntimes"),
  checkUpdates: (args: CliRuntimeUpdateRequest) => ipcRenderer.invoke("cli:checkUpdates", args),
  prepareUpgrade: (args: CliRuntimeUpdateRequest) => ipcRenderer.invoke("cli:prepareUpgrade", args),
  verifyUpgrade: (request: CliRuntimeUpdateRequest, plan: CliUpgradePlan) => ipcRenderer.invoke("cli:verifyUpgrade", { request, plan }),
  onRuntimeUpdated: (cb: (runtime: unknown) => void): (() => void) => {
    const channel = "cli://runtime";
    const handler = (_e: IpcRendererEvent, runtime: unknown) => cb(runtime);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  onConversationsChanged: (cb: () => void): (() => void) => {
    const channel = "conversations://changed";
    const handler = () => cb();
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  onMessagesChanged: (
    cb: (conversationId: string, options?: { silent?: boolean }) => void
  ): (() => void) => {
    const channel = "messages://changed";
    const handler = (
      _e: IpcRendererEvent,
      payload: { conversationId?: string; silent?: boolean }
    ) => {
      if (payload?.conversationId) {
        cb(payload.conversationId, payload.silent ? { silent: true } : undefined);
      }
    };
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  onConversationRead: (cb: (conversationId: string) => void): (() => void) => {
    const channel = "conversations://read";
    const handler = (_e: IpcRendererEvent, payload: { conversationId?: string }) => {
      if (payload?.conversationId) cb(payload.conversationId);
    };
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  onConversationDigestChanged: (
    cb: (event: {
      conversationId: string;
      status: string;
      source: string;
      updatedAt: string;
    }) => void
  ): (() => void) => {
    const channel = "conversationDigest://changed";
    const handler = (
      _e: IpcRendererEvent,
      payload: {
        conversationId: string;
        status: string;
        source: string;
        updatedAt: string;
      }
    ) => {
      if (payload?.conversationId) cb(payload);
    };
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  codexUsage: () => ipcRenderer.invoke("cli:codexUsage"),
  qoderUsage: () => ipcRenderer.invoke("cli:qoderUsage"),
  antigravityUsage: () => ipcRenderer.invoke("cli:antigravityUsage"),
  getAccountsState: (adapter: string) =>
    ipcRenderer.invoke("cliAccounts:getState", adapter),
  importCurrentAccount: (args: { adapter: string; label?: string }) =>
    ipcRenderer.invoke("cliAccounts:importCurrent", args),
  switchAccount: (args: { adapter: string; accountId: string }) =>
    ipcRenderer.invoke("cliAccounts:switch", args),
  startAccountLogin: (args: unknown) =>
    ipcRenderer.invoke("cliAccounts:startLogin", args),
  refreshAccountQuota: (args: { adapter: string; accountId?: string }) =>
    ipcRenderer.invoke("cliAccounts:refreshQuota", args),
  renameAccount: (args: { id: string; label: string }) =>
    ipcRenderer.invoke("cliAccounts:rename", args),
  deleteAccount: (id: string) =>
    ipcRenderer.invoke("cliAccounts:delete", id),
  onAccountsChanged: (cb: (payload: { adapter?: string; at?: number }) => void): (() => void) => {
    const channel = "cli-accounts://changed";
    const handler = (_e: IpcRendererEvent, payload: { adapter?: string; at?: number }) =>
      cb(payload ?? {});
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  onAccountAuthTerminalEvent: (cb: (event: unknown) => void): (() => void) => {
    const channel = "cli-accounts://auth-terminal";
    const handler = (_e: IpcRendererEvent, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  usageSummary: (period?: unknown) => ipcRenderer.invoke("cli:usageSummary", period),
  refreshUsage: (period?: unknown) => ipcRenderer.invoke("cli:refreshUsage", period),
  cursorUsageStatus: () => ipcRenderer.invoke("cli:cursorUsageStatus"),
  connectCursorUsage: (input: unknown) => ipcRenderer.invoke("cli:connectCursorUsage", input),
  disconnectCursorUsage: () => ipcRenderer.invoke("cli:disconnectCursorUsage"),
  openCursorUsageSettings: () => ipcRenderer.invoke("cli:openCursorUsageSettings"),
  probeAuthentication: (args: unknown) =>
    ipcRenderer.invoke("cli:probeAuthentication", args),
  logout: (args: unknown) => ipcRenderer.invoke("cli:logout", args),
  check: (
    adapter: string,
    binary?: string,
    env?: Record<string, string>,
    runtimeAdapter?: string
  ) => ipcRenderer.invoke("cli:check", { adapter, binary, env, runtimeAdapter }),
  install: (adapter: string, command: string) =>
    ipcRenderer.invoke("cli:install", { adapter, command }),
  installStream: (
    adapter: string,
    command: string,
    cb: (event: CliInstallEvent) => void,
    targetVersion?: string
  ): (() => void) => {
    const channel = "cli://install";
    const requestId = nextCliInstallRequestId();
    const handler = (_e: IpcRendererEvent, payload: unknown) => {
      if (!payload || typeof payload !== "object") return;
      const event = payload as CliInstallWireEvent;
      if (event.requestId !== requestId) return;
      cb(event);
    };
    ipcRenderer.on(channel, handler);
    ipcRenderer.invoke("cli:installStream", { adapter, command, requestId, targetVersion }).catch((err) => {
      cb({ type: "stderr", content: String(err) });
      cb({ type: "done", exitCode: 1, failureCode: "spawn_error", failureDetail: String(err) });
    });
    return () => ipcRenderer.off(channel, handler);
  },

  run: (args: unknown) => ipcRenderer.invoke("cli:run", args),
  getCachedSessionConfigOptions: (args: unknown) =>
    ipcRenderer.invoke("cli:getCachedSessionConfigOptions", args),
  inspectSessionConfigOptions: (args: unknown) =>
    ipcRenderer.invoke("cli:inspectSessionConfigOptions", args),
  kill: (sessionId: string) => ipcRenderer.invoke("cli:kill", sessionId),
  permissionDecision: (args: unknown) =>
    ipcRenderer.invoke("cli:permissionDecision", args),
  authenticationDecision: (args: unknown) =>
    ipcRenderer.invoke("cli:authenticationDecision", args),
  authenticationTerminalInput: (args: unknown) =>
    ipcRenderer.invoke("cli:authenticationTerminalInput", args),
  authenticationTerminalCancel: (args: unknown) =>
    ipcRenderer.invoke("cli:authenticationTerminalCancel", args),

  listTasks: (args: unknown) => ipcRenderer.invoke("cli:listTasks", args),
  getTask: (id: string) => ipcRenderer.invoke("cli:getTask", id),
  readTaskLog: (args: unknown) => ipcRenderer.invoke("cli:readTaskLog", args),

  getToolSession: (agentId: string, workspacePath: string) =>
    ipcRenderer.invoke("cli:getToolSession", { agentId, workspacePath }),
  saveToolSession: (args: unknown) =>
    ipcRenderer.invoke("cli:saveToolSession", args),

  listProjects: () => ipcRenderer.invoke("cli:listProjects"),
  getProject: (id: string) => ipcRenderer.invoke("cli:getProject", id),
  createProject: (input: unknown) =>
    ipcRenderer.invoke("cli:createProject", input),
  ensureProjectForCwd: (cwd: string) =>
    ipcRenderer.invoke("cli:ensureProjectForCwd", cwd),
  updateProject: (input: unknown) =>
    ipcRenderer.invoke("cli:updateProject", input),
  deleteProject: (id: string) => ipcRenderer.invoke("cli:deleteProject", id),

  listConversations: (args?: unknown) =>
    ipcRenderer.invoke("cli:listConversations", args),
  listConversationOverviews: (conversationIds: string[]) =>
    ipcRenderer.invoke("cli:listConversationOverviews", conversationIds),
  getConversationDigest: (conversationId: string) =>
    ipcRenderer.invoke("cli:getConversationDigest", conversationId),
  refreshConversationDigest: (args: {
    conversationId: string;
    forceRebuild?: boolean;
  }) => ipcRenderer.invoke("cli:refreshConversationDigest", args),
  searchConversationTopics: (args: {
    query: string;
    limit?: number;
    includeArchived?: boolean;
  }) => ipcRenderer.invoke("cli:searchConversationTopics", args),
  getConversationDigestConfig: () =>
    ipcRenderer.invoke("cli:getConversationDigestConfig"),
  setConversationDigestConfig: (patch: {
    enabled?: boolean;
    providerId?: string;
    model?: string;
    minUserTurns?: number;
  }) => ipcRenderer.invoke("cli:setConversationDigestConfig", patch),
  getDailyWorkBrief: (localDate?: string) =>
    ipcRenderer.invoke("cli:getDailyWorkBrief", localDate),
  getConversationShareSummary: (conversationId: string) =>
    ipcRenderer.invoke("cli:getConversationShareSummary", conversationId),
  listDailyWorkBriefs: (limit?: number) =>
    ipcRenderer.invoke("cli:listDailyWorkBriefs", limit),
  generateDailyWorkBrief: (args?: { localDate?: string; force?: boolean }) =>
    ipcRenderer.invoke("cli:generateDailyWorkBrief", args),
  resolveDailyWorkBriefJump: (args: {
    conversationId?: string;
    topicId?: string;
    startMessageId?: string;
  }) => ipcRenderer.invoke("cli:resolveDailyWorkBriefJump", args),
  getDailyWorkBriefConfig: () =>
    ipcRenderer.invoke("cli:getDailyWorkBriefConfig"),
  setDailyWorkBriefConfig: (patch: {
    enabled?: boolean;
    scope?: "yesterday" | "today";
    timeLocal?: string;
    notify?: boolean;
  }) => ipcRenderer.invoke("cli:setDailyWorkBriefConfig", patch),
  onDailyWorkBriefChanged: (
    cb: (event: {
      localDate: string;
      status: string;
      source: string;
      updatedAt: string;
    }) => void
  ): (() => void) => {
    const channel = "dailyWorkBrief://changed";
    const handler = (
      _e: IpcRendererEvent,
      payload: {
        localDate: string;
        status: string;
        source: string;
        updatedAt: string;
      }
    ) => {
      if (payload?.localDate) cb(payload);
    };
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  getConversation: (id: string) => ipcRenderer.invoke("cli:getConversation", id),
  createConversation: (input: unknown) =>
    ipcRenderer.invoke("cli:createConversation", input),
  importCodexSession: (sessionId: string) =>
    ipcRenderer.invoke("cli:importCodexSession", sessionId),
  previewHandoffBrief: (input: unknown) =>
    ipcRenderer.invoke("cli:previewHandoffBrief", input),
  transferConversation: (input: unknown) =>
    ipcRenderer.invoke("cli:transferConversation", input),
  forkConversation: (input: unknown) =>
    ipcRenderer.invoke("cli:forkConversation", input),
  createConversationShare: (input: unknown) =>
    ipcRenderer.invoke("cli:createConversationShare", input),
  attachConversationShares: (input: unknown) =>
    ipcRenderer.invoke("cli:attachConversationShares", input),
  listConversationContextReferences: (conversationId: string) =>
    ipcRenderer.invoke("cli:listConversationContextReferences", conversationId),
  removeConversationContextReference: (input: unknown) =>
    ipcRenderer.invoke("cli:removeConversationContextReference", input),
  renameConversation: (
    id: string,
    title: string,
    titleSource?: "default" | "prompt" | "agent" | "user" | null
  ) =>
    ipcRenderer.invoke("cli:renameConversation", { id, title, titleSource }),
  updateConversationAgentName: (agentId: string, agentName: string) =>
    ipcRenderer.invoke("cli:updateConversationAgentName", { agentId, agentName }),
  archiveConversation: (id: string, archived: boolean) =>
    ipcRenderer.invoke("cli:archiveConversation", { id, archived }),
  setConversationPinned: (id: string, pinned: boolean) =>
    ipcRenderer.invoke("cli:setConversationPinned", { id, pinned }),
  setConversationTodo: (id: string, todo: boolean) =>
    ipcRenderer.invoke("cli:setConversationTodo", { id, todo }),
  moveConversationToProject: (id: string, projectId: string | null) =>
    ipcRenderer.invoke("cli:moveConversationToProject", { id, projectId }),
  setConversationOrder: (conversationIds: string[]) =>
    ipcRenderer.invoke("cli:setConversationOrder", { conversationIds }),
  resetConversationOrder: (conversationIds: string[]) =>
    ipcRenderer.invoke("cli:resetConversationOrder", { conversationIds }),
  deleteConversation: (id: string) =>
    ipcRenderer.invoke("cli:deleteConversation", id),
  setConversationApprovalMode: (
    id: string,
    approvalMode: "auto" | "ask" | null
  ) => ipcRenderer.invoke("cli:setConversationApprovalMode", { id, approvalMode }),
  setConversationConfigOptionOverrides: (
    id: string,
    overrides: Record<string, string> | null
  ) =>
    ipcRenderer.invoke("cli:setConversationConfigOptionOverrides", {
      id,
      overrides
    }),
  setConversationSkills: (id: string, skillIds: string[]) =>
    ipcRenderer.invoke("cli:setConversationSkills", { id, skillIds }),
  getConversationMcpServerIds: (conversationId: string) =>
    ipcRenderer.invoke("cli:getConversationMcpServerIds", conversationId),
  setConversationMcpServerIds: (id: string, mcpServerIds: string[]) =>
    ipcRenderer.invoke("cli:setConversationMcpServerIds", { id, mcpServerIds }),
  listMessages: (
    conversationId: string,
    options?: { limit?: number; beforeCreatedAt?: string; beforeId?: string }
  ) => ipcRenderer.invoke("cli:listMessages", conversationId, options),
  listMessagesAround: (conversationId: string, messageId: string) =>
    ipcRenderer.invoke("cli:listMessagesAround", conversationId, messageId),
  listMessage: (id: string) =>
    ipcRenderer.invoke("cli:listMessage", id),
  readMessageDetails: (messageId: string, offset?: number) =>
    ipcRenderer.invoke("cli:readMessageDetails", messageId, offset),
  listMessageFileEdits: (messageId: string, cursor?: number, groupFiles?: boolean) =>
    ipcRenderer.invoke("cli:listMessageFileEdits", messageId, cursor, groupFiles),
  readFileEditBlob: (conversationId: string, blobKey: string, offset?: number) =>
    ipcRenderer.invoke("cli:readFileEditBlob", conversationId, blobKey, offset),
  readMessageFileEdit: (messageId: string, path: string, turnKey: string, offset?: number) =>
    ipcRenderer.invoke("cli:readMessageFileEdit", messageId, path, turnKey, offset),
  listFollowupMessages: (conversationId: string, excludeMessageIds: string[]) =>
    ipcRenderer.invoke("cli:listFollowupMessages", conversationId, excludeMessageIds),
  appendMessage: (input: unknown) =>
    ipcRenderer.invoke("cli:appendMessage", input),
  listMessageQueues: () => ipcRenderer.invoke("cli:listMessageQueues"),
  getMessageQueue: (id: string) => ipcRenderer.invoke("cli:getMessageQueue", id),
  changeMessageQueue: (input: unknown) => ipcRenderer.invoke("cli:changeMessageQueue", input),
  claimConversationSend: (input: unknown) => ipcRenderer.invoke("cli:claimConversationSend", input),
  releaseConversationSend: (input: unknown) => ipcRenderer.invoke("cli:releaseConversationSend", input),
  updateMessage: (input: unknown) =>
    ipcRenderer.invoke("cli:updateMessage", input),

  selectDirectory: (defaultPath?: string) =>
    ipcRenderer.invoke("cli:selectDirectory", defaultPath),
  inspectTaskWorkspace: (cwd: string) =>
    ipcRenderer.invoke("cli:inspectTaskWorkspace", cwd),
  createTaskBranch: (input: unknown) =>
    ipcRenderer.invoke("cli:createTaskBranch", input),
  pullTaskBranch: (cwd: string) =>
    ipcRenderer.invoke("cli:pullTaskBranch", cwd),
  prepareTaskWorkspace: (input: unknown) =>
    ipcRenderer.invoke("cli:prepareTaskWorkspace", input),
  searchWorkspaceFiles: (cwd: string, query: string, limit?: number, roots?: string[]) =>
    ipcRenderer.invoke("cli:searchWorkspaceFiles", { cwd, query, limit, roots }),
  selectAttachments: () => ipcRenderer.invoke("cli:selectAttachments"),
  prepareAttachmentFiles: async (files: File[], limit?: number, existingPaths?: string[]) => {
    const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
    const createdManagedPaths: string[] = [];

    const trackCreatedManagedFromBatch = (batch: {
      candidates?: Array<{ managed?: boolean; created?: boolean; path?: string }>;
    }) => {
      for (const item of batch?.candidates ?? []) {
        if (item?.created && item?.managed && typeof item.path === "string") {
          createdManagedPaths.push(item.path);
        }
      }
    };

    const prepareFile = async (file: File) => {
      const filePath = webUtils.getPathForFile(file);
      if (filePath) {
        return ipcRenderer.invoke("cli:prepareAttachmentFiles", [
          { kind: "path", path: filePath }
        ]);
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        return {
          candidates: [],
          rejections: [
            {
              name: file.name || "clipboard-image",
              reason: "file_too_large"
            }
          ]
        };
      }
      const data = await file.arrayBuffer();
      const batch = await ipcRenderer.invoke("cli:prepareAttachmentFiles", [
        {
          kind: "buffer",
          name: file.name || "clipboard-image",
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          data
        }
      ]);
      trackCreatedManagedFromBatch(batch);
      return batch;
    };

    try {
      const result = await collectPreparedAttachmentsUntilLimit(
        files,
        limit,
        async (file) => {
          const batch = await prepareFile(file);
          return {
            candidates: batch?.candidates ?? [],
            rejections: batch?.rejections ?? []
          };
        },
        {
          existingPaths,
          getCandidatePath: (candidate: { path?: string }) =>
            typeof candidate?.path === "string" ? candidate.path : null
        }
      );

      for (const managedPath of managedPathsToDiscardAfterPrepare(
        createdManagedPaths,
        result.candidates
      )) {
        await ipcRenderer.invoke("cli:discardManagedAttachment", managedPath);
      }

      return result;
    } catch (error) {
      for (const managedPath of createdManagedPaths) {
        await ipcRenderer.invoke("cli:discardManagedAttachment", managedPath);
      }
      throw error;
    }
  },
  discardManagedAttachment: (filePath: string) =>
    ipcRenderer.invoke("cli:discardManagedAttachment", filePath),
  discardManagedAttachmentIfUnreferenced: (filePath: string) =>
    ipcRenderer.invoke("cli:discardManagedAttachmentIfUnreferenced", filePath),
  discardManagedAttachments: (paths: string[]) =>
    ipcRenderer.send("cli:discardManagedAttachments", paths),

  resolveBrowserEntry: (cwd: string) =>
    ipcRenderer.invoke("cli:resolveBrowserEntry", cwd),
  readBrowserMarkdown: (cwd: string, rel: string) =>
    ipcRenderer.invoke("cli:readBrowserMarkdown", { cwd, rel }),
  openBrowserExternal: (url: string) =>
    ipcRenderer.invoke("cli:openBrowserExternal", url),
  showNativeBrowser: (
    tab: NativeBrowserTab,
    args: NativeBrowserPage & { bounds?: { x: number; y: number; width: number; height: number } }
  ) => ipcRenderer.invoke("cli:showNativeBrowser", tab, args),
  setNativeBrowserBounds: (
    tab: NativeBrowserTab,
    bounds: {
      x: number;
      y: number;
      width: number;
      height: number;
    }
  ) => ipcRenderer.invoke("cli:setNativeBrowserBounds", tab, bounds),
  closeNativeBrowser: (tab: NativeBrowserTab) =>
    ipcRenderer.invoke("cli:closeNativeBrowser", tab),
  hideNativeBrowser: (tab: NativeBrowserTab) =>
    ipcRenderer.invoke("cli:hideNativeBrowser", tab),
  navigateNativeBrowser: (tab: NativeBrowserTab, url: string) =>
    ipcRenderer.invoke("cli:navigateNativeBrowser", tab, url),
  goBackNativeBrowser: (tab: NativeBrowserTab) =>
    ipcRenderer.invoke("cli:goBackNativeBrowser", tab),
  goForwardNativeBrowser: (tab: NativeBrowserTab) =>
    ipcRenderer.invoke("cli:goForwardNativeBrowser", tab),
  reloadNativeBrowser: (tab: NativeBrowserTab) =>
    ipcRenderer.invoke("cli:reloadNativeBrowser", tab),
  runNativeBrowserTool: (
    tab: NativeBrowserTab,
    args: {
      page?: NativeBrowserPage;
      action: BrowserToolAction;
      params: Record<string, unknown>;
    }
  ) => ipcRenderer.invoke("cli:runNativeBrowserTool", tab, args),
  getNativeBrowserState: (tab: NativeBrowserTab) =>
    ipcRenderer.invoke("cli:getNativeBrowserState", tab),
  onNativeBrowserState(cb: (state: unknown) => void): () => void {
    const handler = (_e: IpcRendererEvent, state: unknown) => cb(state);
    ipcRenderer.on("freebuddy://native-browser-state", handler);
    return () => ipcRenderer.off("freebuddy://native-browser-state", handler);
  },

  ensureAgentGuides: (cwd: string, options?: { nativeBrowserTools?: boolean }) =>
    ipcRenderer.invoke("cli:ensureAgentGuides", { cwd, options }),

  onEvent(sessionId: string, cb: (event: unknown) => void): () => void {
    const channel = `cli://${sessionId}`;
    const handler = (_e: IpcRendererEvent, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  onIdlePermission(cb: (event: unknown) => void): () => void {
    const channel = "freebuddy://acp-permission";
    const handler = (_e: IpcRendererEvent, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  }
};

const window = {
  getFullscreenState: (): Promise<boolean> => ipcRenderer.invoke("window:get-fullscreen"),
  setFullscreen: (fullscreen: boolean): Promise<boolean> => ipcRenderer.invoke("window:set-fullscreen", fullscreen),
  onChromeVisible(cb: (visible: boolean) => void): () => void {
    const handler = (_e: IpcRendererEvent, visible: boolean) => cb(visible);
    ipcRenderer.on("window:chrome", handler);
    return () => ipcRenderer.off("window:chrome", handler);
  },
  onBridge(
    cb: (event: { action: string; params: Record<string, string> }) => void
  ): () => void {
    const handler = (
      _e: IpcRendererEvent,
      payload: { action: string; params: Record<string, string> }
    ) => cb(payload);
    ipcRenderer.on("window:bridge", handler);
    ipcRenderer.on("freebuddy://bridge", handler);
    return () => {
      ipcRenderer.off("window:bridge", handler);
      ipcRenderer.off("freebuddy://bridge", handler);
    };
  },
  onBrowserTool(cb: (event: BrowserToolEvent) => void): () => void {
    const handler = (_e: IpcRendererEvent, payload: BrowserToolEvent) => cb(payload);
    ipcRenderer.on("freebuddy://browser-tool", handler);
    return () => {
      ipcRenderer.off("freebuddy://browser-tool", handler);
    };
  },
  resolveBrowserTool(resolution: BrowserToolResolution): Promise<boolean> {
    return ipcRenderer.invoke("browser-tool:resolve", resolution);
  },
  onOpenConversation(
    cb: (conversationId: string, embed?: boolean, messageId?: string) => void
  ): () => void {
    const handler = (
      _e: IpcRendererEvent,
      payload:
        | string
        | { conversationId: string; embed?: boolean; messageId?: string }
    ) => {
      if (typeof payload === "string") cb(payload);
      else if (payload && typeof payload.conversationId === "string") {
        cb(payload.conversationId, payload.embed, payload.messageId);
      }
    };
    ipcRenderer.on("window:open-conversation", handler);
    return () => ipcRenderer.off("window:open-conversation", handler);
  },
  onNewConversation(cb: () => void): () => void {
    const handler = () => cb();
    ipcRenderer.on("window:new-conversation", handler);
    return () => ipcRenderer.off("window:new-conversation", handler);
  },
  onExternalShare(
    cb: (payload: {
      id: string;
      timestamp: number;
      instruction?: string;
      text?: string;
      files?: Array<{ name: string; path: string; size?: number; managed?: boolean }>;
    }) => void
  ): () => void {
    const handler = (
      _e: IpcRendererEvent,
      payload: {
        id: string;
        timestamp: number;
        instruction?: string;
        text?: string;
        files?: Array<{ name: string; path: string; size?: number; managed?: boolean }>;
      }
    ) => cb(payload);
    ipcRenderer.on("freebuddy://external-share", handler);
    return () => ipcRenderer.off("freebuddy://external-share", handler);
  },
  onShellOpen(
    cb: (payload: {
      cwd?: string;
      files?: Array<{
        name: string;
        path: string;
        size?: number;
        mimeType?: string;
        managed?: boolean;
      }>;
    }) => void
  ): () => void {
    const handler = (
      _e: IpcRendererEvent,
      payload: {
        cwd?: string;
        files?: Array<{
          name: string;
          path: string;
          size?: number;
          mimeType?: string;
          managed?: boolean;
        }>;
      }
    ) => cb(payload);
    ipcRenderer.on("freebuddy://shell-open", handler);
    return () => ipcRenderer.off("freebuddy://shell-open", handler);
  },
  onOpenTaskReceipt(cb: () => void): () => void {
    const handler = () => cb();
    ipcRenderer.on("window:open-task-receipt", handler);
    return () => ipcRenderer.off("window:open-task-receipt", handler);
  },
  onOpenView(
    cb: (payload: {
      view: string;
      teamId?: string;
      create?: boolean;
      date?: string;
    }) => void
  ): () => void {
    const handler = (
      _e: IpcRendererEvent,
      payload: { view?: string; teamId?: string; create?: boolean; date?: string }
    ) =>
      cb({
        view: payload?.view ?? "chat",
        teamId: payload?.teamId,
        create: payload?.create === true,
        ...(typeof payload?.date === "string" ? { date: payload.date } : {})
      });
    ipcRenderer.on("freebuddy://open-view", handler);
    return () => ipcRenderer.off("freebuddy://open-view", handler);
  },
  onOpenSettings(cb: (tab: string) => void): () => void {
    const handler = (_e: IpcRendererEvent, payload: { tab?: string }) =>
      cb(payload?.tab ?? "cli");
    ipcRenderer.on("freebuddy://open-settings", handler);
    return () => ipcRenderer.off("freebuddy://open-settings", handler);
  },
  onMcpImport(cb: (payload: McpSchemeImportEvent) => void): () => void {
    const handler = (_e: IpcRendererEvent, payload: McpSchemeImportEvent) => cb(payload);
    ipcRenderer.on("freebuddy://mcp-import", handler);
    return () => ipcRenderer.off("freebuddy://mcp-import", handler);
  },
  consumePendingMcpImport(): Promise<McpSchemeImportEvent | null> {
    return ipcRenderer.invoke("window:consume-pending-mcp-import");
  },
  onAppearanceChanged(cb: (theme: string) => void): () => void {
    const handler = (_e: IpcRendererEvent, payload: { theme?: string }) =>
      cb(payload?.theme ?? "system");
    ipcRenderer.on("freebuddy://appearance-changed", handler);
    return () => ipcRenderer.off("freebuddy://appearance-changed", handler);
  },
  setUiPresence(snapshot: unknown): void {
    ipcRenderer.send("freebuddy:uiPresence", snapshot);
  },
  broadcastTheme(theme: string): void {
    ipcRenderer.send("freebuddy:themeBroadcast", theme);
  },
  notifyTask(payload: {
    kind: "success" | "failure";
    title: string;
    body?: string;
    conversationId?: string;
  }): Promise<void> {
    return ipcRenderer.invoke("window:notify", payload);
  },
  saveImage(payload: {
    dataUrl: string;
    suggestedName?: string;
  }): Promise<{ path?: string }> {
    return ipcRenderer.invoke("window:save-image", payload);
  }
};

type ButlerBuddyPreferencesPayload = {
  visible: boolean;
  shortcutEnabled: boolean;
  shortcut: string;
  shortcutRegistered: boolean;
  error?: "shortcutUnavailable";
  mainWindowShortcutEnabled: boolean;
  mainWindowShortcut: string;
  mainWindowShortcutRegistered: boolean;
  mainWindowShortcutError?: "shortcutUnavailable";
};

type ButlerBuddyRuntimeStatePayload = {
  visualState:
    | "idle"
    | "working"
    | "celebrating"
    | "comforting"
    | "sleeping";
  since: string;
  transientUntil?: string;
  taskText?: string;
  taskConversationId?: string;
  taskKind?: "running" | "completed" | "failure";
  taskCount?: number;
  inboxPendingCount?: number;
  inboxLatestTitle?: string;
};

let pendingButlerOpenPanel: ButlerCompanionPanel | null = null;
ipcRenderer.on(
  "butlerBuddy:openPanel",
  (_event: IpcRendererEvent, panel: unknown) => {
    if (panel === "inbox" || panel === "memory" || panel === "distill") {
      pendingButlerOpenPanel = panel;
    }
  }
);

type ButlerBuddyScreenBallSessionPayload = {
  sessionId: string;
  display: { id: number | string; x: number; y: number; width: number; height: number };
  petOrigin: { x: number; y: number };
};

type ButlerBuddyScreenBallHitRegionPayload = {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  kind: "ball" | "control";
};

const butlerBuddy = {
  toggleChat: () => ipcRenderer.send("butlerBuddy:toggleChat"),
  hideChat: () => ipcRenderer.send("butlerBuddy:hideChat"),
  beginDrag: () => ipcRenderer.send("butlerBuddy:beginDrag"),
  endDrag: () => ipcRenderer.send("butlerBuddy:endDrag"),
  openMenu: () => ipcRenderer.send("butlerBuddy:openMenu"),
  openCurrentTask: () => ipcRenderer.send("butlerBuddy:openCurrentTask"),
  openInbox: () => ipcRenderer.send("butlerBuddy:openInbox"),
  openConversationInMain: (conversationId: string) =>
    ipcRenderer.send("butlerBuddy:openConversationInMain", conversationId),
  startScreenBall: () => ipcRenderer.send("butlerBuddy:startScreenBall"),
  stopScreenBall: () => ipcRenderer.send("butlerBuddy:stopScreenBall"),
  getScreenBallSession: (): Promise<ButlerBuddyScreenBallSessionPayload | null> =>
    ipcRenderer.invoke("butlerBuddy:getScreenBallSession"),
  publishScreenBallHitRegions: (
    regions: ButlerBuddyScreenBallHitRegionPayload[]
  ) => ipcRenderer.send("butlerBuddy:screenBallHitRegions", regions),
  reportScreenBallPointer: (x: number, y: number) =>
    ipcRenderer.send("butlerBuddy:screenBallPointer", { x, y }),
  reportScreenBallHit: (sessionId: string, ballId: string) =>
    ipcRenderer.send("butlerBuddy:screenBallHit", { sessionId, ballId }),
  closeScreenBall: (sessionId: string) =>
    ipcRenderer.send("butlerBuddy:screenBallClose", sessionId),
  onScreenBallSession(
    cb: (payload: ButlerBuddyScreenBallSessionPayload) => void
  ): () => void {
    const handler = (
      _event: IpcRendererEvent,
      payload: ButlerBuddyScreenBallSessionPayload
    ) => cb(payload);
    ipcRenderer.on("butlerBuddy:screenBallSession", handler);
    return () => ipcRenderer.off("butlerBuddy:screenBallSession", handler);
  },
  onScreenBallHitAccepted(
    cb: (payload: { sessionId: string; ballId: string }) => void
  ): () => void {
    const handler = (
      _event: IpcRendererEvent,
      payload: { sessionId: string; ballId: string }
    ) => cb(payload);
    ipcRenderer.on("butlerBuddy:screenBallHitAccepted", handler);
    return () => ipcRenderer.off("butlerBuddy:screenBallHitAccepted", handler);
  },
  getPreferences: () => ipcRenderer.invoke("butlerBuddy:getPreferences"),
  getRuntimeState: (): Promise<ButlerBuddyRuntimeStatePayload | undefined> =>
    ipcRenderer.invoke("butlerBuddy:getRuntimeState"),
  reportTaskResult: (result: "success" | "failure") =>
    ipcRenderer.send("butlerBuddy:reportTaskResult", result),
  updatePreferences: (input: {
    visible?: boolean;
    shortcutEnabled?: boolean;
    shortcut?: string;
    mainWindowShortcutEnabled?: boolean;
    mainWindowShortcut?: string;
  }) => ipcRenderer.invoke("butlerBuddy:updatePreferences", input),
  onNewConversation(cb: () => void): () => void {
    const handler = () => cb();
    ipcRenderer.on("butlerBuddy:newConversation", handler);
    return () => ipcRenderer.off("butlerBuddy:newConversation", handler);
  },
  onPreferencesChanged(
    cb: (prefs: ButlerBuddyPreferencesPayload) => void
  ): () => void {
    const handler = (
      _event: unknown,
      prefs: ButlerBuddyPreferencesPayload
    ) => cb(prefs);
    ipcRenderer.on("butlerBuddy:preferencesChanged", handler);
    return () => ipcRenderer.off("butlerBuddy:preferencesChanged", handler);
  },
  onRuntimeStateChanged(
    cb: (state: ButlerBuddyRuntimeStatePayload) => void
  ): () => void {
    const handler = (
      _event: IpcRendererEvent,
      state: ButlerBuddyRuntimeStatePayload
    ) => cb(state);
    ipcRenderer.on("butlerBuddy:runtimeStateChanged", handler);
    return () => ipcRenderer.off("butlerBuddy:runtimeStateChanged", handler);
  },
  onOpenPanel(cb: (panel: ButlerCompanionPanel) => void): () => void {
    if (pendingButlerOpenPanel) {
      const next = pendingButlerOpenPanel;
      pendingButlerOpenPanel = null;
      queueMicrotask(() => cb(next));
    }
    const handler = (_event: IpcRendererEvent, panel: unknown) => {
      if (panel === "inbox" || panel === "memory" || panel === "distill") {
        pendingButlerOpenPanel = null;
        cb(panel);
      }
    };
    ipcRenderer.on("butlerBuddy:openPanel", handler);
    return () => ipcRenderer.off("butlerBuddy:openPanel", handler);
  },
  onInboxChanged(cb: (scope: "inbox" | "dispatch" | "settings") => void): () => void {
    const handler = (_event: IpcRendererEvent, scope: unknown) =>
      cb(scope === "dispatch" || scope === "settings" ? scope : "inbox");
    ipcRenderer.on("butlerBuddy:inboxChanged", handler);
    return () => ipcRenderer.off("butlerBuddy:inboxChanged", handler);
  },
  onMemoriesChanged(cb: () => void): () => void {
    const handler = () => cb();
    ipcRenderer.on("butlerBuddy:memoriesChanged", handler);
    return () => ipcRenderer.off("butlerBuddy:memoriesChanged", handler);
  },
  listMemories: (opts?: { includeDisabled?: boolean }) =>
    ipcRenderer.invoke("butler:listMemories", opts),
  upsertMemory: (input: ButlerMemoryUpsertInput) =>
    ipcRenderer.invoke("butler:upsertMemory", input),
  deleteMemory: (id: string) => ipcRenderer.invoke("butler:deleteMemory", id),
  listInbox: (opts?: { status?: ButlerInboxStatus | "all"; limit?: number }) =>
    ipcRenderer.invoke("butler:listInbox", opts),
  getInboxSummary: () => ipcRenderer.invoke("butler:inboxSummary"),
  createInboxItem: (input: ButlerInboxCreateInput) =>
    ipcRenderer.invoke("butler:createInboxItem", input),
  markInboxRead: (id?: string) => ipcRenderer.invoke("butler:markInboxRead", id),
  resolveInboxItem: (input: {
    id: string;
    status: "approved" | "dismissed" | "resolved";
    resolutionNote?: string;
  }) => ipcRenderer.invoke("butler:resolveInboxItem", input),
  approveInboxItem: (input: { id: string; resolutionNote?: string }) =>
    ipcRenderer.invoke("butler:approveInboxItem", input),
  getProactiveSettings: () => ipcRenderer.invoke("butler:getProactiveSettings"),
  setProactiveSettings: (patch: Partial<ButlerProactiveSettings>) =>
    ipcRenderer.invoke("butler:setProactiveSettings", patch),
  listDispatches: (opts?: {
    status?: ButlerDispatchStatus | "all";
    limit?: number;
  }) => ipcRenderer.invoke("butler:listDispatches", opts),
  cancelDispatch: (dispatchId: string) =>
    ipcRenderer.invoke("butler:cancelDispatch", dispatchId),
  inspectWorktree: (dispatchId: string) =>
    ipcRenderer.invoke("butler:inspectWorktree", dispatchId),
  applyWorktree: (input: {
    dispatchId: string;
    allowDirtyTarget?: boolean;
    cleanupAfterApply?: boolean;
  }) => ipcRenderer.invoke("butler:applyWorktree", input),
  cleanupWorktree: (dispatchId: string) =>
    ipcRenderer.invoke("butler:cleanupWorktree", dispatchId),
  deleteInboxItem: (id: string) =>
    ipcRenderer.invoke("butler:deleteInboxItem", id),
  draftSkillFromConversation: (input: {
    conversationId: string;
    hint?: string;
  }) => ipcRenderer.invoke("butler:draftSkillFromConversation", input),
  saveDistilledSkill: (input: {
    markdown: string;
    attachToButler?: boolean;
    conversationId?: string;
    allowOverwrite?: boolean;
  }) => ipcRenderer.invoke("butler:saveDistilledSkill", input),
  listLearnedSkills: () => ipcRenderer.invoke("butler:listLearnedSkills"),
  removeLearnedSkill: (skillId: string) =>
    ipcRenderer.invoke("butler:removeLearnedSkill", skillId)
};

const settings: {
  getSetting: (key: string) => Promise<unknown>;
  setSetting: (key: string, value: string) => Promise<unknown>;
} = {
  getSetting: (key) => ipcRenderer.invoke("settings:get", key),
  setSetting: (key, value) =>
    ipcRenderer.invoke("settings:set", { key, value })
};

const feed = {
  listSources: () => ipcRenderer.invoke("feed:listSources"),
  addSource: (input: unknown) => ipcRenderer.invoke("feed:addSource", input),
  updateSource: (input: unknown) => ipcRenderer.invoke("feed:updateSource", input),
  deleteSource: (id: string) => ipcRenderer.invoke("feed:deleteSource", id),
  listItems: (args?: unknown) => ipcRenderer.invoke("feed:listItems", args),
  refreshSource: (id: string) => ipcRenderer.invoke("feed:refreshSource", id),
  refreshAll: () => ipcRenderer.invoke("feed:refreshAll"),
  markInterpreted: (id: string) => ipcRenderer.invoke("feed:markInterpreted", id)
};

const infoCards = {
  list: () => ipcRenderer.invoke("infoCards:list"),
  create: (input: unknown) => ipcRenderer.invoke("infoCards:create", input),
  update: (input: unknown) => ipcRenderer.invoke("infoCards:update", input),
  delete: (id: string) => ipcRenderer.invoke("infoCards:delete", id),
  reorder: (ids: string[]) => ipcRenderer.invoke("infoCards:reorder", ids),
  snapshot: (id: string) => ipcRenderer.invoke("infoCards:snapshot", id),
  refresh: (id: string, timeZone?: string) =>
    ipcRenderer.invoke("infoCards:refresh", id, timeZone),
  marketProvider: () => ipcRenderer.invoke("infoCards:marketProvider"),
  searchMarketSymbols: (query: string) =>
    ipcRenderer.invoke("infoCards:searchMarketSymbols", query),
  onChanged: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on("infoCards://changed", handler);
    return () => ipcRenderer.off("infoCards://changed", handler);
  }
};

const workflow = {
  validate: (plan: unknown) => ipcRenderer.invoke("workflow:validate", plan),
  previewReviewLoop: (input: unknown) =>
    ipcRenderer.invoke("workflow:previewReviewLoop", input),
  coordinatorPrompt: (input: unknown) =>
    ipcRenderer.invoke("workflow:coordinatorPrompt", input),
  createRun: (input: unknown) => ipcRenderer.invoke("workflow:createRun", input),
  start: (runId: string) => ipcRenderer.invoke("workflow:start", runId),
  pause: (runId: string) => ipcRenderer.invoke("workflow:pause", runId),
  resume: (runId: string) => ipcRenderer.invoke("workflow:resume", runId),
  stop: (runId: string) => ipcRenderer.invoke("workflow:stop", runId),
  retryStep: (args: unknown) => ipcRenderer.invoke("workflow:retryStep", args),
  approveGate: (args: unknown) =>
    ipcRenderer.invoke("workflow:approveGate", args),
  requestGateChanges: (args: unknown) =>
    ipcRenderer.invoke("workflow:requestGateChanges", args),
  continueImplementReview: (runId: string) =>
    ipcRenderer.invoke("workflow:continueImplementReview", runId),
  getRun: (runId: string) => ipcRenderer.invoke("workflow:getRun", runId),
  listActiveRuns: () => ipcRenderer.invoke("workflow:listActiveRuns"),
  getSteps: (runId: string) => ipcRenderer.invoke("workflow:getSteps", runId),
  listRuns: (conversationId: string) =>
    ipcRenderer.invoke("workflow:listRuns", conversationId),
  previewTeamRun: (input: unknown) =>
    ipcRenderer.invoke("workflow:previewTeamRun", input),
  createTeamRun: (input: unknown) =>
    ipcRenderer.invoke("workflow:createTeamRun", input),
  createDelegationRun: (input: unknown) =>
    ipcRenderer.invoke("workflow:createDelegationRun", input),
  approveDelegateWrite: (input: unknown) =>
    ipcRenderer.invoke("workflow:approveDelegateWrite", input),
  onStepMessage(
    conversationId: string,
    cb: (event: { type: "appended" | "updated"; messageId: string }) => void
  ): () => void {
    const channel = `workflow://message/${conversationId}`;
    const handler = (_e: IpcRendererEvent, payload: unknown) =>
      cb(payload as any);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  onStepEvent(
    conversationId: string,
    cb: (event: { sessionId: string; event: unknown }) => void
  ): () => void {
    const channel = `workflow://event/${conversationId}`;
    const handler = (_e: IpcRendererEvent, payload: unknown) =>
      cb(payload as any);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  },
  onRunFinished(
    cb: (event: {
      runId: string;
      conversationId?: string;
      status: string;
      name: string;
    }) => void
  ): () => void {
    const channel = "workflow://finished";
    const handler = (_e: IpcRendererEvent, payload: unknown) =>
      cb(payload as any);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  }
};

const workflowTeams = {
  list: () => ipcRenderer.invoke("workflowTeams:list"),
  get: (id: string) => ipcRenderer.invoke("workflowTeams:get", id),
  create: (input: unknown) => ipcRenderer.invoke("workflowTeams:create", input),
  update: (args: unknown) => ipcRenderer.invoke("workflowTeams:update", args),
  delete: (id: string) => ipcRenderer.invoke("workflowTeams:delete", id),
  seedBuiltins: () => ipcRenderer.invoke("workflowTeams:seedBuiltins"),
  onChanged: (cb: () => void): (() => void) => {
    const channel = "workflowTeams://changed";
    const listener = () => cb();
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.off(channel, listener);
    };
  }
};

const delegation = {
  listTeams: () => ipcRenderer.invoke("delegation:listTeams"),
  getTeam: (id: string) => ipcRenderer.invoke("delegation:getTeam", id),
  createTeam: (input: unknown) => ipcRenderer.invoke("delegation:createTeam", input),
  updateTeam: (id: string, patch: unknown) =>
    ipcRenderer.invoke("delegation:updateTeam", { id, patch }),
  deleteTeam: (id: string) => ipcRenderer.invoke("delegation:deleteTeam", id),
  getRun: (id: string) => ipcRenderer.invoke("delegation:getRun", id),
  getRunByConversation: (conversationId: string) =>
    ipcRenderer.invoke("delegation:getRunByConversation", conversationId),
  listEvents: (runId: string) => ipcRenderer.invoke("delegation:listEvents", runId),
  listPendingApprovals: (runId: string) =>
    ipcRenderer.invoke("delegation:listPendingApprovals", runId),
  stopRun: (runId: string) => ipcRenderer.invoke("delegation:stopRun", runId),
  pauseRun: (runId: string) => ipcRenderer.invoke("delegation:pauseRun", runId),
  resumeRun: (runId: string) => ipcRenderer.invoke("delegation:resumeRun", runId),
  hasRunForConversation: (conversationId: string) =>
    ipcRenderer.invoke("delegation:hasRunForConversation", conversationId),
  followUp: (input: { conversationId: string; prompt: string }) =>
    ipcRenderer.invoke("delegation:followUp", input),
  onChanged: (cb: () => void): (() => void) => {
    const channel = "delegationTeams://changed";
    const listener = () => cb();
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.off(channel, listener);
    };
  },
  onRunFinished(
    cb: (event: {
      runId: string;
      conversationId?: string;
      status: string;
      name: string;
    }) => void
  ): () => void {
    const channel = "delegation://finished";
    const handler = (_e: IpcRendererEvent, payload: unknown) =>
      cb(payload as any);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  }
};

const skills = {
  list: () => ipcRenderer.invoke("skills:list"),
  import: (sourcePath: string) => ipcRenderer.invoke("skills:import", sourcePath),
  setEnabled: (id: string, enabled: boolean) =>
    ipcRenderer.invoke("skills:setEnabled", id, enabled),
  setTrusted: (id: string, trusted: boolean) =>
    ipcRenderer.invoke("skills:setTrusted", id, trusted),
  delete: (id: string) => ipcRenderer.invoke("skills:delete", id),
  read: (id: string) => ipcRenderer.invoke("skills:read", id),
  selectDirectory: (defaultPath?: string) =>
    ipcRenderer.invoke("skills:selectDirectory", defaultPath),
  selectArchive: () => ipcRenderer.invoke("skills:selectArchive"),
  reveal: (id: string) => ipcRenderer.invoke("skills:reveal", id),
  marketProviders: () => ipcRenderer.invoke("skills:marketProviders"),
  getMarketProvider: () => ipcRenderer.invoke("skills:getMarketProvider"),
  setMarketProvider: (provider: string) =>
    ipcRenderer.invoke("skills:setMarketProvider", provider),
  searchMarket: (args: unknown) => ipcRenderer.invoke("skills:searchMarket", args),
  installFromMarket: (request: unknown) =>
    ipcRenderer.invoke("skills:installFromMarket", request),
  openMarketUrl: (url: string) => ipcRenderer.invoke("skills:openMarketUrl", url),
  resolveMarketHomepage: (args: unknown) =>
    ipcRenderer.invoke("skills:resolveMarketHomepage", args),
  onChanged(cb: () => void): () => void {
    const handler = () => cb();
    ipcRenderer.on("skills://changed", handler);
    return () => ipcRenderer.off("skills://changed", handler);
  }
};

const plugins = {
  list: (agent: string) => ipcRenderer.invoke("plugins:list", agent),
  install: (input: unknown) => ipcRenderer.invoke("plugins:install", input),
  update: (input: unknown) => ipcRenderer.invoke("plugins:update", input),
  uninstall: (input: unknown) => ipcRenderer.invoke("plugins:uninstall", input),
  addMarketplace: (input: unknown) => ipcRenderer.invoke("plugins:addMarketplace", input),
  updateMarketplace: (input: unknown) =>
    ipcRenderer.invoke("plugins:updateMarketplace", input),
  removeMarketplace: (input: unknown) =>
    ipcRenderer.invoke("plugins:removeMarketplace", input)
};

const scheduledTasks = {
  list: () => ipcRenderer.invoke("scheduledTasks:list"),
  listRuns: (taskId: string) => ipcRenderer.invoke("scheduledTasks:listRuns", taskId),
  listAgents: () => ipcRenderer.invoke("scheduledTasks:listAgents"),
  create: (input: unknown) => ipcRenderer.invoke("scheduledTasks:create", input),
  update: (args: unknown) => ipcRenderer.invoke("scheduledTasks:update", args),
  delete: (id: string, options?: { preserveAttachments?: boolean }) =>
    ipcRenderer.invoke("scheduledTasks:delete", id, options),
  run: (id: string) => ipcRenderer.invoke("scheduledTasks:run", id),
  claimDispatch: (id: string, options?: { force?: boolean }) =>
    ipcRenderer.invoke("scheduledTasks:claimDispatch", id, options),
  completeDispatch: (args: unknown) =>
    ipcRenderer.invoke("scheduledTasks:completeDispatch", args),
  markWaiting: (id: string) => ipcRenderer.invoke("scheduledTasks:markWaiting", id),
  onChanged: (cb: (task: unknown) => void): (() => void) => {
    const channel = "scheduledTasks://changed";
    const handler = (_e: IpcRendererEvent, task: unknown) => cb(task);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  }
};

const runtimePack = {
  status: () => ipcRenderer.invoke("runtime:status"),
  prepare: (version?: string) => ipcRenderer.invoke("runtime:prepare", version),
  activate: (version: string) => ipcRenderer.invoke("runtime:activate", version),
  rollback: () => ipcRenderer.invoke("runtime:rollback"),
  check: () => ipcRenderer.invoke("runtime:check"),
  setChannel: (channel: string) => ipcRenderer.invoke("runtime:setChannel", channel)
};

const updater = {
  getVersion: () => ipcRenderer.invoke("app:getVersion") as Promise<string>,
  check: () =>
    ipcRenderer.invoke("updater:check") as Promise<
      | { ok: true; available: boolean; version: string | null }
      | { ok: false; error: string }
    >,
  download: () =>
    ipcRenderer.invoke("updater:download") as Promise<
      { ok: true } | { ok: false; error: string }
    >,
  quitAndInstall: () => ipcRenderer.invoke("updater:quitAndInstall") as Promise<boolean>,
  onEvent(cb: (event: unknown) => void): () => void {
    const channel = "updater://event";
    const handler = (_e: IpcRendererEvent, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  }
};

const shellApi = {
  showItemInFolder: (targetPath: string) =>
    ipcRenderer.invoke("shell:showItemInFolder", targetPath) as Promise<boolean>
};

const debugLogs = {
  write: (entries: unknown[]) => ipcRenderer.invoke("debugLog:write", entries),
  preview: (mode: "standard" | "full", opts?: { conversationId?: string }) =>
    ipcRenderer.invoke("debugLogs:preview", mode, opts?.conversationId),
  prepareSelfCheck: (opts: { conversationId: string }) =>
    ipcRenderer.invoke("debugLogs:prepareSelfCheck", opts.conversationId) as Promise<{ path: string }>,
  export: (mode: "standard" | "full", opts?: { conversationId?: string }) =>
    ipcRenderer.invoke("debugLogs:export", mode, opts?.conversationId) as Promise<{
      path?: string;
      canceled?: boolean;
    }>
};

const cloudRemote = {
  status: () => ipcRenderer.invoke("cloudRemote:status"),
  startPairing: (input: { endpoint: string; displayName: string }) =>
    ipcRenderer.invoke("cloudRemote:startPairing", input),
  cancelPairing: () => ipcRenderer.invoke("cloudRemote:cancelPairing"),
  clearLocalCredentials: () => ipcRenderer.invoke("cloudRemote:clearLocalCredentials"),
  connect: (input?: { displayName?: string }) => ipcRenderer.invoke("cloudRemote:connect", input),
  disconnect: () => ipcRenderer.invoke("cloudRemote:disconnect"),
  setPreventSleep: (enabled: boolean) =>
    ipcRenderer.invoke("cloudRemote:setPreventSleep", enabled)
};

const providers = {
  list: () => ipcRenderer.invoke("providers:list"),
  upsert: (input: unknown) => ipcRenderer.invoke("providers:upsert", input),
  remove: (id: string) => ipcRenderer.invoke("providers:delete", id),
  setEnabled: (input: { id: string; enabled: boolean }) =>
    ipcRenderer.invoke("providers:setEnabled", input),
  reorder: (ids: string[]) => ipcRenderer.invoke("providers:reorder", ids),
  test: (target: unknown) => ipcRenderer.invoke("providers:test", target),
  getApiKey: (id: string) => ipcRenderer.invoke("providers:getApiKey", id),
};

const speech = {
  onToggleDictation: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on("speech:toggleDictation", handler);
    return () => ipcRenderer.off("speech:toggleDictation", handler);
  },
  capture: (active: boolean) => ipcRenderer.invoke("speech:capture", active),
  captureStatus: () => ipcRenderer.invoke("speech:captureStatus"),
  onCaptureChanged: (cb: (active: boolean) => void) => {
    const handler = (_event: unknown, active: boolean) => cb(active);
    ipcRenderer.on("speech:captureChanged", handler);
    return () => ipcRenderer.off("speech:captureChanged", handler);
  },
  openMicrophoneSettings: () => ipcRenderer.invoke("speech:openMicrophoneSettings"),
  onConfigChanged: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on("speech:configChanged", handler);
    return () => ipcRenderer.off("speech:configChanged", handler);
  },
  getConfig: () => ipcRenderer.invoke("speech:getConfig"),
  saveProvider: (input: unknown) => ipcRenderer.invoke("speech:saveProvider", input),
  savePreferences: (patch: unknown) => ipcRenderer.invoke("speech:savePreferences", patch),
  testProvider: (req: unknown) => ipcRenderer.invoke("speech:testProvider", req),
  transcribe: (req: unknown) => ipcRenderer.invoke("speech:transcribe", req),
  synthesize: (req: unknown) => ipcRenderer.invoke("speech:synthesize", req),
  cancel: (requestId: string) => ipcRenderer.invoke("speech:cancel", requestId),
  microphoneStatus: () => ipcRenderer.invoke("speech:microphoneStatus"),
  requestMicrophone: () => ipcRenderer.invoke("speech:requestMicrophone"),
};

const mcpServers = {
  list: () => ipcRenderer.invoke("mcpServers:list"),
  get: (id: string) => ipcRenderer.invoke("mcpServers:get", id),
  create: (input: unknown) => ipcRenderer.invoke("mcpServers:create", input),
  update: (id: string, input: unknown) =>
    ipcRenderer.invoke("mcpServers:update", { id, input }),
  delete: (id: string) => ipcRenderer.invoke("mcpServers:delete", id),
  setEnabled: (id: string, enabled: boolean) =>
    ipcRenderer.invoke("mcpServers:setEnabled", { id, enabled }),
  selfCheck: (id: string, cwd?: string) =>
    ipcRenderer.invoke("mcpServers:selfCheck", { id, cwd }),
  oauthStatus: (id: string) => ipcRenderer.invoke("mcpServers:oauthStatus", id),
  authorize: (id: string) => ipcRenderer.invoke("mcpServers:authorize", id),
  disconnect: (id: string) => ipcRenderer.invoke("mcpServers:disconnect", id)
};

const docStudio = {
  openWindow: (target?: string | { filePath?: string }) =>
    ipcRenderer.invoke("docStudio:openWindow", target) as Promise<boolean>,
  openConversation: (conversationId: string) =>
    ipcRenderer.invoke("docStudio:openConversation", conversationId) as Promise<boolean>,
  setActiveConversation: (conversationId: string | null) =>
    ipcRenderer.invoke("docStudio:setActiveConversation", conversationId) as Promise<boolean>,
  isConversationEmbedded: (conversationId: string) =>
    ipcRenderer.invoke("docStudio:isConversationEmbedded", conversationId) as Promise<boolean>,
  getDefaultDirectory: () =>
    ipcRenderer.invoke("docStudio:defaultDirectory") as Promise<string | null>,
  resolveConversationFile: (conversationId: string) =>
    ipcRenderer.invoke("docStudio:resolveConversationFile", conversationId) as Promise<string | null>,
  attachFileToConversation: (conversationId: string, filePath: string) =>
    ipcRenderer.invoke("docStudio:attachFileToConversation", conversationId, filePath) as Promise<boolean>,
  showOpenDialog: (defaultPath?: string) =>
    ipcRenderer.invoke("docStudio:showOpenDialog", defaultPath) as Promise<string[] | null>,
  showItemInFolder: (filePath: string) =>
    ipcRenderer.invoke("docStudio:showItemInFolder", filePath) as Promise<boolean>,
  openConversationInMain: (conversationId: string, options?: { embed?: boolean }) =>
    ipcRenderer.invoke("docStudio:openConversationInMain", conversationId, options) as Promise<boolean>,
  watchFile: (filePath: string) =>
    ipcRenderer.invoke("docStudio:watchFile", filePath) as Promise<boolean>,
  unwatchFile: (filePath: string) =>
    ipcRenderer.invoke("docStudio:unwatchFile", filePath) as Promise<boolean>,
  getEnginePreview: (filePath: string) =>
    ipcRenderer.invoke("docStudio:officePreview", filePath) as Promise<{
      success: boolean;
      url?: string;
      error?: string;
    }>,
  getEngineEditorStatus: (filePath: string) =>
    ipcRenderer.invoke("docStudio:engineEditorStatus", filePath) as Promise<{
      success: boolean;
      isDirty?: boolean;
      lastSavedMs?: number;
      error?: string;
    }>,
  getOfficeEngineAddonStatus: () =>
    ipcRenderer.invoke("docStudio:officeEngineAddonStatus") as Promise<{
      supported: boolean;
      installed: boolean;
      installing: boolean;
      managedPath: string;
      activePath: string | null;
    }>,
  downloadOfficeEngineAddon: () =>
    ipcRenderer.invoke("docStudio:officeEngineAddonDownload") as Promise<{
      installedPath: string;
    }>,
  onOfficeEngineDownloadProgress: (cb: (progress: { receivedBytes: number; totalBytes: number | null }) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, progress: { receivedBytes: number; totalBytes: number | null }) => cb(progress);
    ipcRenderer.on("docStudio:officeEngineDownloadProgress", handler);
    return () => ipcRenderer.off("docStudio:officeEngineDownloadProgress", handler);
  },
  onFileChanged: (cb: (filePath: string) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, payload: { filePath?: string }) => {
      if (payload?.filePath) cb(payload.filePath);
    };
    ipcRenderer.on("docStudio:fileChanged", handler);
    return () => ipcRenderer.off("docStudio:fileChanged", handler);
  },
  onFileSavedAs: (cb: (filePath: string) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, payload: { filePath?: string }) => {
      if (payload?.filePath) cb(payload.filePath);
    };
    ipcRenderer.on("docStudio:fileSavedAs", handler);
    return () => ipcRenderer.off("docStudio:fileSavedAs", handler);
  }
};

contextBridge.exposeInMainWorld("freebuddy", {
  platform: process.platform,
  arch: process.arch,
  versions: {
    chrome: process.versions.chrome,
    electron: process.versions.electron,
    node: process.versions.node
  },
  appVersion: process.env.FB_APP_VERSION ?? "",
  cli,
  providers,
  speech,
  mcpServers,
  workflow,
  workflowTeams,
  skills,
  settings,
  delegation,
  plugins,
  scheduledTasks,
  feed,
  infoCards,
  window,
  updater,
  runtimePack,
  debugLogs,
  shell: shellApi,
  account: {
    im: (action: string, payload: unknown) => ipcRenderer.invoke("account:im", action, payload),
    current: () => ipcRenderer.invoke("account:current"),
    start: () => ipcRenderer.invoke("account:start"),
    poll: () => ipcRenderer.invoke("account:poll"),
    cancel: () => ipcRenderer.invoke("account:cancel"),
    logout: () => ipcRenderer.invoke("account:logout"),
    signInFromPairedHost: () => ipcRenderer.invoke("account:signInFromPairedHost"),
    devConfirm: (persona?: "admin" | "member") => ipcRenderer.invoke("account:devConfirm", persona)
  },
  cloudRemote,
  butlerBuddy,
  docStudio
});
