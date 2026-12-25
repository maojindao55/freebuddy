import { app, ipcMain, BrowserWindow, dialog, shell, type IpcMainInvokeEvent } from "electron";
import { registerHandler } from "../invokeRegistry.js";
import {
  acceptConversationSend, acknowledgeConversationSend, cancelConversationSend, changeMessageQueue, claimConversationSend,
  conversationSendEvent, getMessageQueue, listMessageQueues, pauseMessageQueue, releaseConversationSend
} from "./messageQueue.js";
import {
  cancelDesktopRun,
  finishDesktopRunForMessage,
  markDesktopRunStopped,
  onDesktopRunEvent,
  startDesktopRun
} from "../remote/desktopRuns.js";
import { getOwnerUser } from "./users.js";
import type { ConversationSendClaim, MessageQueueCommand } from "../shared/messageQueueTypes.js";
import { appendRendererLogEntries } from "../debugLog.js";
import {
  buildDebugLogPreview,
  exportDebugLogs,
  prepareAgentSelfCheckLogs
} from "../debugLogExport.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { cliAdapterDefinitions } from "./adapters.js";
import { readMessageDetails } from "./messageDetails.js";
import { listConversationOverviews } from "./conversationOverview.js";
import {
  getConversationDigest,
  getConversationDigestConfigState,
  scheduleConversationDigest,
  searchConversationTopics,
  setConversationDigestConfig
} from "./conversationDigest.js";
import {
  generateDailyWorkBrief,
  getDailyWorkBrief,
  getDailyWorkBriefConfigState,
  getConversationShareSummary,
  listDailyWorkBriefs,
  resolveDailyWorkBriefJump,
  setDailyWorkBriefConfig
} from "./dailyWorkBrief.js";
import { listMessageFileEdits, readMessageFileEdit, readFileEditBlob, readFileEditSnapshot, readTurnFileSnapshotForHandoff } from "./fileEditBlobs.js";
import { cliCheck, cliCheckUpdates, prepareCliUpgrade, verifyCliUpgrade, cliInstall, cliInstallStream, listRuntimes, resolveQoderCli } from "./check.js";
import { readQoderUsage } from "./qoderUsage.js";
import type { CliRuntimeUpdateRequest, CliUpgradePlan } from "../shared/cliRuntimeUpdate.js";
import {
  listOverrides,
  upsertOverride,
  resetOverride,
  getToolSession,
  saveToolSession,
  type CLIExecutorOverride
} from "./store.js";
import {
  listProviders,
  upsertProvider,
  deleteProvider,
  setProviderEnabled,
  reorderProviders,
  getProviderApiKey,
  type ProviderInput,
} from "./providers.js";
import { testProvider, type TestProviderOptions } from "./providerCheck.js";
import {
  cliKill,
  cliRun,
  type CliRunArgs
} from "./runtime.js";
import {
  getCachedSessionConfigOptions,
  inspectSessionConfigOptions,
  type SessionConfigProbeInput
} from "./sessionConfigProbe.js";
import {
  channelName,
  takeAuthenticationResolver,
  takePermissionResolver
} from "./runtimeShared.js";
import {
  getTask,
  listTasks,
  readTaskLog,
  type CliTaskListArgs
} from "./tasks.js";
import {
  appendMessage,
  archiveConversation,
  callerCanAccessMessage,
  clearConversationButlerSilentUnread,
  createConversation,
  deleteConversation,
  getConversation,
  getConversationMcpServerIds,
  listConversations,
  getMessageForIpc,
  listMessages,
  listMessagesAroundForIpc,
  listMessagesForIpc,
  listFollowupMessagesForIpc,
  moveConversationToProject,
  notifyConversationsChanged,
  renameConversation,
  requireOwnedConversation,
  setConversationApprovalMode,
  setConversationConfigOptionOverrides,
  setConversationMcpServerIds,
  setConversationPinned,
  setConversationSkills,
  setConversationTodo,
  setConversationOrder,
  resetConversationOrder,
  recoverInterruptedMessages,
  recoverInterruptedTasks,
  updateConversationAgentName,
  updateMessage,
  type AppendMessageInput,
  type Conversation,
  type ConversationTitleSource,
  type CreateConversationInput,
  type ListConversationsArgs,
  type ListMessagesIpcOptions,
  type UpdateMessageInput
} from "./conversations.js";
import {
  sanitizeMessageForIpc,
  sanitizeMessagesForIpc
} from "./messagePayloadSanitize.js";
import {
  createProject,
  cwdForProjectLookup,
  deleteProject,
  ensureProjectForCwd,
  findProjectByCwd,
  getProject,
  listProjects,
  resolveWorkspaceRootsForConversation,
  updateProject,
  type ProjectInput
} from "./projects.js";
import { isPrivateAccountSettingKey } from "../account.js";
import { getSetting, setSetting, getLanguage } from "./settings.js";
import { getCallerUserId, isCallerAdmin } from "./callerContext.js";
import {
  callerCanControlSession,
  recordSessionOwner,
  clearSessionOwner
} from "./sessionOwners.js";
import { isolateRemoteCwdForCaller } from "./remoteWorkspaceAccess.js";
import { importCodexSession } from "./codexRolloutImport.js";
import {
  forkConversation,
  type ForkConversationInput,
  type ForkConversationResult
} from "./conversationFork.js";
import { safeSendToWebContents } from "./ipcSend.js";
import { setTelemetryEnabled, trackTelemetryEvent } from "../telemetry.js";
import { normalizeTelemetryAdapter } from "../telemetryPrivacy.js";
import {
  addFeedSource,
  deleteFeedSource,
  listFeedItems,
  listFeedSources,
  markFeedItemInterpreted,
  refreshAllFeedSources,
  refreshFeedSource,
  updateFeedSource,
  type AddFeedSourceInput,
  type UpdateFeedSourceInput
} from "./feed.js";
import {
  createInfoCard,
  deleteInfoCard,
  getInfoCardSnapshot,
  getMarketProviderConfig,
  listInfoCards,
  reorderInfoCards,
  refreshInfoCard,
  searchMarketSymbols,
  updateInfoCard
} from "./infoCards.js";
import type {
  CreateInfoCardInput,
  UpdateInfoCardInput
} from "../shared/infoCardProtocol.js";
import {
  isWithinRoot,
  parseBrowserUrl,
  readBrowserMarkdown,
  resolveBrowserEntry
} from "../browserProtocol.js";
import {
  getNativeBrowserViewState,
  goBackNativeBrowserView,
  goForwardNativeBrowserView,
  hideNativeBrowserView,
  navigateNativeBrowserView,
  reloadNativeBrowserView,
  requireBrowserTab,
  closeNativeBrowserView,
  closeConversationBrowserViews,
  runNativeBrowserTool,
  setNativeBrowserViewBounds,
  showNativeBrowserView,
  type NativeBrowserViewBounds
} from "../nativeBrowserViewService.js";
import { resolveAttachmentFilePath } from "../freebuddyFileProtocol.js";
import { ensureAgentGuides } from "../agentGuides.js";
import {
  cleanupManagedAttachments,
  cleanupManagedAttachmentsIfUnreferenced,
  discardManagedAttachment,
  discardManagedAttachmentIfUnreferenced,
  prepareAttachmentFiles,
  type PrepareAttachmentPayload
} from "./attachments.js";
import { tMain } from "./i18n.js";
import { setApplicationMenuForLanguage } from "../menu.js";
import { registerWorkflowIpc } from "./workflowIpc.js";
import { registerDelegationIpc } from "./delegationIpc.js";
import { registerDelegationTeamIpc } from "./delegationTeamIpc.js";
import { readCodexUsage } from "./codexUsage.js";
import { readAntigravityUsage } from "./antigravityUsage.js";
import {
  deleteAccount,
  getAccountsState,
  importCurrentSystemAccount,
  recordActiveUsageSnapshot,
  refreshAccountQuota,
  renameAccount,
  startInteractiveAccountLogin,
  switchAccount
} from "./accounts/accountManager.js";
import type { CliAccountLoginInput } from "../shared/cliAccountTypes.js";
import {
  deleteSkill,
  importSkills,
  listSkills,
  readSkillMarkdown,
  setSkillEnabled,
  setSkillTrusted
} from "./skills.js";
import {
  getSkillMarketProvider,
  installSkillFromMarket,
  isAllowedSkillMarketHomepage,
  listSkillMarketProviders,
  resolveSkillMarketHomepage,
  searchSkillMarket,
  setSkillMarketProvider
} from "./skillMarket.js";
import type { SkillMarketProviderId } from "./skillTypes.js";
import { resolveBrowserToolRequest } from "../browserToolService.js";
import type { BrowserToolResolution, NativeBrowserPage } from "../shared/browserToolProtocol.js";
import {
  logoutAcpAgent,
  probeAcpAuthentication,
  type CliAuthControlArgs
} from "./acpAuth.js";
import {
  cancelAuthenticationTerminal,
  writeAuthenticationTerminal
} from "./acpAuthTerminal.js";
import { registerScheduledTaskIpc } from "./scheduledTasks.js";
import { registerRuntimeIpc } from "../runtime/runtimeIpc.js";
import { searchWorkspaceFiles } from "./workspaceFiles.js";
import { getDataDir, getDb } from "./db.js";
import {
  createTaskBranch,
  inspectTaskWorkspace,
  prepareTaskWorkspace,
  pullTaskBranch,
  type CreateTaskBranchInput,
  type PrepareTaskWorkspaceInput
} from "./taskWorkspace.js";
import { createSafeId } from "../shared/safeId.js";
import { extractHandoffBrief } from "./handoffBriefExtractor.js";
import { getHandoffBriefByTarget } from "./handoffBriefs.js";
import type {
  AttachConversationSharesInput,
  AttachConversationSharesResult,
  CreateConversationShareInput,
  CreateConversationShareResult,
  HandoffBrief,
  HandoffTranscriptRef,
  PreviewHandoffBriefInput,
  PreviewHandoffBriefResult,
  TransferConversationInput,
  TransferConversationResult
} from "../shared/handoffTypes.js";
import {
  createHandoffTranscriptSnapshot,
  deleteHandoffTranscriptSnapshot
} from "../shared/handoffTranscript.js";
import {
  attachConversationSharesFromText,
  buildTransferSeedPrompt,
  createConversationShareToken,
  deleteUnreferencedConversationContextSnapshots,
  insertConversationContextReference,
  insertConversationContextSnapshot,
  listResolvedConversationContextPayloads,
  listConversationContextReferences,
  conversationContextPromptPrefix,
  removeConversationContextReference
} from "./conversationContext.js";
import { applyAgentLanguagePreference } from "./agentLanguage.js";
import { BUTLERBUDDY_AGENT_ID } from "./agentProfiles.js";
import { MEMBER_RUNTIME_OVERRIDES_KEY } from "./members.js";
import {
  createButlerInboxItem,
  deleteButlerInboxItem,
  deleteButlerMemory,
  formatButlerMemoryPromptPrefix,
  getButlerInboxSummary,
  getButlerProactiveSettings,
  listButlerInboxItems,
  listButlerLearnedSkillIds,
  listButlerMemories,
  markButlerInboxRead,
  notifyButlerInboxRefresh,
  removeButlerLearnedSkillId,
  resolveButlerInboxItem,
  setButlerProactiveSettings,
  upsertButlerMemory
} from "./butlerStore.js";
import {
  applyDispatchedTaskWorktree,
  approveAndRunButlerInboxItem,
  cancelDispatchedButlerTask,
  cleanupDispatchedTaskWorktree,
  inspectDispatchedTaskWorktree,
  listDispatchedButlerTasks
} from "./butlerTaskDispatcher.js";
import {
  draftSkillFromConversation,
  saveDistilledButlerSkill
} from "./butlerSkillDistiller.js";
import type {
  ButlerDispatchStatus,
  ButlerInboxCreateInput,
  ButlerInboxStatus,
  ButlerMemoryUpsertInput,
  ButlerProactiveSettings
} from "../shared/butlerDotTypes.js";
import {
  formatMainWindowPresenceSummary,
  getMainWindowPresence
} from "../uiPresence.js";
import {
  connectCursorUsage,
  disconnectCursorUsage,
  getCursorUsageStatus,
  reconcileAgentUsage
} from "./usageReconciler.js";
import { getAgentUsageSummary } from "./usageStore.js";
import { normalizeAgentUsagePeriod } from "./usageCore.js";
import {
  addNativePluginMarketplace,
  installNativePlugin,
  listNativePlugins,
  removeNativePluginMarketplace,
  uninstallNativePlugin,
  updateNativePlugin,
  updateNativePluginMarketplace,
  type NativePluginAgent,
  type NativePluginScope
} from "./nativePlugins.js";
import {
  listUserMcpServers,
  getUserMcpServer,
  createUserMcpServer,
  updateUserMcpServer,
  deleteUserMcpServer,
  setUserMcpServerEnabled,
  selfCheckUserMcpServer,
  getMcpServersByIds,
  canUseHostMcp,
  isMcpSecretStorageEncrypted,
  type UserMcpServerInput
} from "./mcpServers.js";
import {
  getUserMcpOAuthStatus, authorizeUserMcpServer, disconnectUserMcpServer
} from "./mcpOAuth.js";

function senderWindow(event: IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

function requireSenderWindow(event: IpcMainInvokeEvent): BrowserWindow {
  const win = senderWindow(event);
  if (!win) throw new Error("no sender window");
  return win;
}

function nativePluginAgent(value: unknown): NativePluginAgent {
  if (value === "codex" || value === "claude") return value;
  throw new Error("Unsupported plugin agent");
}

function nativePluginScope(value: unknown): NativePluginScope | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "user" || value === "project" || value === "local" || value === "managed") {
    return value;
  }
  throw new Error("Unsupported plugin scope");
}

function requiredPluginString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}

function requiredProjectId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Project id is required");
  }
  return value.trim();
}

function parseProjectInput(input: unknown): ProjectInput {
  if (!input || typeof input !== "object") {
    throw new Error("Project input is required");
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.name !== "string") {
    throw new Error("Project name is required");
  }
  if (typeof raw.primaryPath !== "string") {
    throw new Error("primaryPath is required");
  }
  if (
    !Array.isArray(raw.folders) ||
    !raw.folders.every((folder) => typeof folder === "string")
  ) {
    throw new Error("folders must be an array of strings");
  }
  return {
    name: raw.name,
    folders: raw.folders,
    primaryPath: raw.primaryPath
  };
}

const ATTACHMENT_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "pdf",
  "txt",
  "md",
  "json",
  "csv",
  "log",
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "rs",
  "go",
  "java",
  "php",
  "html",
  "css",
  "scss",
  "yaml",
  "yml",
  "toml",
  "xml",
  "sh",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx"
];

function attachmentMimeFromExtension(extension: string): string {
  switch (extension.toLowerCase()) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "pdf":
      return "application/pdf";
    case "md":
      return "text/markdown";
    case "json":
      return "application/json";
    case "csv":
      return "text/csv";
    case "doc":
      return "application/msword";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "xls":
      return "application/vnd.ms-excel";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "ppt":
      return "application/vnd.ms-powerpoint";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    default:
      return "text/plain";
  }
}

function attachmentCandidate(filePath: string) {
  const extension = path.extname(filePath).replace(/^\./, "").toLowerCase();
  const stat = fs.statSync(filePath);
  return {
    path: filePath,
    name: path.basename(filePath),
    size: stat.size,
    extension,
    mimeType: attachmentMimeFromExtension(extension)
  };
}

export function registerCliIpc() {
  recoverInterruptedMessages();
  recoverInterruptedTasks();
  registerHandler("plugins:list", (_event, agent: unknown) =>
    listNativePlugins(nativePluginAgent(agent))
  );
  registerHandler("plugins:install", (_event, args: Record<string, unknown> = {}) =>
    installNativePlugin(
      nativePluginAgent(args.agent),
      requiredPluginString(args.pluginId, "Plugin id"),
      nativePluginScope(args.scope)
    )
  );
  registerHandler("plugins:update", (_event, args: Record<string, unknown> = {}) =>
    updateNativePlugin(
      nativePluginAgent(args.agent),
      requiredPluginString(args.pluginId, "Plugin id"),
      typeof args.marketplace === "string" ? args.marketplace : undefined,
      nativePluginScope(args.scope)
    )
  );
  registerHandler("plugins:uninstall", (_event, args: Record<string, unknown> = {}) =>
    uninstallNativePlugin(
      nativePluginAgent(args.agent),
      requiredPluginString(args.pluginId, "Plugin id"),
      nativePluginScope(args.scope)
    )
  );
  registerHandler("plugins:addMarketplace", (_event, args: Record<string, unknown> = {}) =>
    addNativePluginMarketplace(
      nativePluginAgent(args.agent),
      requiredPluginString(args.source, "Marketplace source"),
      typeof args.ref === "string" ? args.ref : undefined,
      nativePluginScope(args.scope)
    )
  );
  registerHandler("plugins:updateMarketplace", (_event, args: Record<string, unknown> = {}) =>
    updateNativePluginMarketplace(
      nativePluginAgent(args.agent),
      typeof args.marketplace === "string" ? args.marketplace : undefined
    )
  );
  registerHandler("plugins:removeMarketplace", (_event, args: Record<string, unknown> = {}) =>
    removeNativePluginMarketplace(
      nativePluginAgent(args.agent),
      requiredPluginString(args.marketplace, "Marketplace")
    )
  );
  registerHandler("skills:list", () => listSkills());
  registerHandler("skills:import", (_event, sourcePath: string) =>
    importSkills(sourcePath)
  );
  registerHandler("skills:setEnabled", (_event, id: string, enabled: boolean) =>
    setSkillEnabled(id, enabled)
  );
  registerHandler("skills:setTrusted", (_event, id: string, trusted: unknown) => {
    if (typeof id !== "string" || !id.trim()) return undefined;
    if (trusted !== true && trusted !== false) {
      throw new Error("skills:setTrusted requires a strict boolean");
    }
    return setSkillTrusted(id.trim(), trusted);
  });
  registerHandler("skills:delete", (_event, id: string) => deleteSkill(id));
  registerHandler("skills:read", (_event, id: string) => readSkillMarkdown(id));

  const LAST_SELECTED_WORKSPACE_KEY = "workspace.lastSelectedDirectory";

  function getValidParentOrDir(targetPath: string): string {
    try {
      const resolved = path.resolve(targetPath);
      if (!fs.existsSync(resolved)) return resolved;
      const stat = fs.statSync(resolved);
      const dir = stat.isDirectory() ? resolved : path.dirname(resolved);
      const parent = path.dirname(dir);
      if (parent && parent !== dir && fs.existsSync(parent)) {
        const parentStat = fs.statSync(parent);
        if (parentStat.isDirectory()) {
          return parent;
        }
      }
      return dir;
    } catch {
      return targetPath;
    }
  }

  function resolveDefaultOpenDirectory(explicitPath?: string): string {
    // 1. Explicit path passed from frontend (use its parent so user can choose among sibling projects)
    if (explicitPath && typeof explicitPath === "string" && explicitPath.trim()) {
      try {
        const candidate = path.resolve(explicitPath.trim());
        if (fs.existsSync(candidate)) {
          return getValidParentOrDir(candidate);
        }
      } catch {
        // ignore
      }
    }

    // 2. Last explicitly selected workspace path's parent
    try {
      const lastSelected = getSetting(LAST_SELECTED_WORKSPACE_KEY);
      if (lastSelected && fs.existsSync(lastSelected)) {
        return getValidParentOrDir(lastSelected);
      }
    } catch {
      // ignore
    }

    // 3. Most recently used workspace from conversations database's parent
    try {
      const db = getDb();
      const rows = db
        .prepare(
          `SELECT cwd FROM conversations
           WHERE cwd IS NOT NULL AND TRIM(cwd) <> ''
           ORDER BY updated_at DESC LIMIT 5`
        )
        .all() as Array<{ cwd: string }>;
      for (const row of rows) {
        const candidate = row.cwd?.trim();
        if (candidate && fs.existsSync(candidate)) {
          return getValidParentOrDir(candidate);
        }
      }
    } catch {
      // ignore
    }

    // 4. Projects database's parent
    try {
      const db = getDb();
      const rows = db
        .prepare(
          `SELECT primary_path FROM projects
           WHERE primary_path IS NOT NULL AND TRIM(primary_path) <> ''
           ORDER BY updated_at DESC LIMIT 5`
        )
        .all() as Array<{ primary_path: string }>;
      for (const row of rows) {
        const candidate = row.primary_path?.trim();
        if (candidate && fs.existsSync(candidate)) {
          return getValidParentOrDir(candidate);
        }
      }
    } catch {
      // ignore
    }

    // 5. Conventional dev folders under user home directory
    const homeDir = app?.getPath?.("home") || process.env.USERPROFILE || process.env.HOME || "";
    if (homeDir) {
      const candidates = [
        path.join(homeDir, "www"),
        path.join(homeDir, "Projects"),
        path.join(homeDir, "Workspace"),
        path.join(homeDir, "source", "repos"),
        path.join(homeDir, "Documents", "Projects"),
        path.join(homeDir, "Desktop")
      ];
      for (const cand of candidates) {
        if (fs.existsSync(cand)) {
          try {
            if (fs.statSync(cand).isDirectory()) return cand;
          } catch {
            // ignore
          }
        }
      }
      return homeDir;
    }

    return process.cwd();
  }

  registerHandler(
    "skills:selectDirectory",
    async (event, args?: { defaultPath?: unknown } | string) => {
      const win = senderWindow(event);
      if (!win) return null;
      const rawPath =
        typeof args === "string"
          ? args
          : typeof args?.defaultPath === "string"
            ? args.defaultPath
            : undefined;
      const defaultPath = resolveDefaultOpenDirectory(rawPath);
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        properties: ["openDirectory"],
        defaultPath
      });
      if (canceled) return null;
      const selected = filePaths[0] ?? null;
      if (selected) {
        try {
          setSetting(LAST_SELECTED_WORKSPACE_KEY, selected);
        } catch {
          // ignore
        }
      }
      return selected;
    }
  );
  registerHandler("skills:selectArchive", async (event) => {
    const win = senderWindow(event);
    if (!win) return null;
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ["openFile"],
      filters: [{ name: "Skill ZIP", extensions: ["zip"] }]
    });
    return canceled ? null : filePaths[0] ?? null;
  });
  registerHandler("skills:reveal", (_event, id: string) => {
    const skill = listSkills().find((entry) => entry.id === id);
    if (!skill) return false;
    shell.showItemInFolder(path.join(skill.rootPath, "SKILL.md"));
    return true;
  });
  registerHandler("shell:showItemInFolder", (_event, targetPath: unknown) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) return false;
    const resolved = path.resolve(targetPath.trim());
    if (!path.isAbsolute(resolved)) return false;
    if (!fs.existsSync(resolved)) return false;
    shell.showItemInFolder(resolved);
    return true;
  });
  registerHandler("skills:marketProviders", () => listSkillMarketProviders());
  registerHandler("skills:getMarketProvider", () => getSkillMarketProvider());
  registerHandler(
    "skills:setMarketProvider",
    (_event, provider: SkillMarketProviderId) => setSkillMarketProvider(provider)
  );
  registerHandler(
    "skills:searchMarket",
    (
      _event,
      args: {
        provider?: SkillMarketProviderId;
        query?: string;
        cursor?: string;
        limit?: number;
      } = {}
    ) =>
      searchSkillMarket({
        provider: args.provider,
        query: typeof args.query === "string" ? args.query.slice(0, 200) : undefined,
        cursor: typeof args.cursor === "string" ? args.cursor.slice(0, 2048) : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined
      })
  );
  registerHandler("skills:installFromMarket", (_event, request: unknown) =>
    installSkillFromMarket(request)
  );
  registerHandler("skills:openMarketUrl", async (_event, url: string) => {
    if (typeof url !== "string" || !isAllowedSkillMarketHomepage(url)) return false;
    await shell.openExternal(url);
    return true;
  });
  registerHandler(
    "skills:resolveMarketHomepage",
    (
      _event,
      args: {
        provider?: SkillMarketProviderId;
        slug?: string;
        ownerHandle?: string;
        version?: string;
        downloadsHint?: number;
      } = {}
    ) => {
      if (!args.provider || typeof args.slug !== "string") return null;
      return resolveSkillMarketHomepage({
        provider: args.provider,
        slug: args.slug.slice(0, 200),
        ownerHandle:
          typeof args.ownerHandle === "string" ? args.ownerHandle.slice(0, 200) : undefined,
        version: typeof args.version === "string" ? args.version.slice(0, 64) : undefined,
        downloadsHint:
          typeof args.downloadsHint === "number" && Number.isFinite(args.downloadsHint)
            ? args.downloadsHint
            : undefined
      });
    }
  );

  registerHandler(
    "cli:searchWorkspaceFiles",
    (
      _event,
      args:
        | { cwd?: unknown; query?: unknown; limit?: unknown; roots?: unknown }
        | undefined
    ) => {
      const cwd = typeof args?.cwd === "string" ? args.cwd : "";
      const query = typeof args?.query === "string" ? args.query.slice(0, 256) : "";
      const limit = typeof args?.limit === "number" ? args.limit : undefined;
      const roots = Array.isArray(args?.roots)
        ? args.roots.filter((entry): entry is string => typeof entry === "string")
        : undefined;
      return searchWorkspaceFiles(cwd, query, limit, roots);
    }
  );

  registerHandler(
    "cli:selectDirectory",
    async (event, args?: { defaultPath?: unknown } | string) => {
      const win = senderWindow(event);
      if (!win) return null;
      const rawPath =
        typeof args === "string"
          ? args
          : typeof args?.defaultPath === "string"
            ? args.defaultPath
            : undefined;
      const defaultPath = resolveDefaultOpenDirectory(rawPath);
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        properties: ["openDirectory"],
        defaultPath
      });
      if (canceled) return null;
      const selected = filePaths[0] ?? null;
      if (selected) {
        try {
          setSetting(LAST_SELECTED_WORKSPACE_KEY, selected);
        } catch {
          // ignore
        }
      }
      return selected;
    }
  );

  registerHandler("cli:inspectTaskWorkspace", async (_event, rawCwd: unknown) => {
    if (typeof rawCwd !== "string" || !rawCwd.trim()) {
      return { isGitRepository: false, branches: [] };
    }
    return inspectTaskWorkspace(rawCwd);
  });

  registerHandler("cli:createTaskBranch", async (_event, rawInput: unknown) => {
    if (!rawInput || typeof rawInput !== "object") {
      throw new Error("Git branch input is required");
    }
    const input = rawInput as Record<string, unknown>;
    if (typeof input.cwd !== "string" || !input.cwd.trim()) {
      throw new Error("Task workspace directory is required");
    }
    if (typeof input.name !== "string" || !input.name.trim()) {
      throw new Error("Git branch name is required");
    }
    const parsed: CreateTaskBranchInput = {
      cwd: input.cwd,
      name: input.name,
      ...(typeof input.startPoint === "string"
        ? { startPoint: input.startPoint }
        : {})
    };
    return createTaskBranch(parsed);
  });

  registerHandler("cli:pullTaskBranch", async (_event, rawCwd: unknown) => {
    if (typeof rawCwd !== "string" || !rawCwd.trim()) {
      throw new Error("Task workspace directory is required");
    }
    return pullTaskBranch(rawCwd);
  });

  registerHandler(
    "cli:prepareTaskWorkspace",
    async (_event, rawInput: unknown) => {
      if (!rawInput || typeof rawInput !== "object") {
        throw new Error("Task workspace input is required");
      }
      const input = rawInput as Record<string, unknown>;
      if (typeof input.cwd !== "string" || !input.cwd.trim()) {
        throw new Error("Task workspace directory is required");
      }
      if (input.mode !== "local" && input.mode !== "worktree") {
        throw new Error("Task workspace mode is invalid");
      }
      if (typeof input.taskKey !== "string") {
        throw new Error("Task workspace key is required");
      }
      const parsed: PrepareTaskWorkspaceInput = {
        cwd: input.cwd,
        mode: input.mode,
        taskKey: input.taskKey,
        ...(typeof input.branch === "string" ? { branch: input.branch } : {})
      };
      return prepareTaskWorkspace(
        parsed,
        path.join(getDataDir(), "task-worktrees")
      );
    }
  );

  registerHandler("cli:selectAttachments", async (event) => {
    const win = senderWindow(event);
    if (!win) return [];
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: tMain("dialog.supportedAttachments", getLanguage()), extensions: ATTACHMENT_EXTENSIONS },
        { name: tMain("dialog.allFiles", getLanguage()), extensions: ["*"] }
      ]
    });
    if (canceled) return [];
    return filePaths
      .filter((filePath) => {
        try {
          return fs.statSync(filePath).isFile();
        } catch {
          return false;
        }
      })
      .map(attachmentCandidate);
  });

  registerHandler(
    "cli:prepareAttachmentFiles",
    (_e, payloads: PrepareAttachmentPayload[]) =>
      prepareAttachmentFiles(Array.isArray(payloads) ? payloads : [])
  );

  registerHandler("cli:discardManagedAttachment", (_e, filePath: string) =>
    discardManagedAttachment(typeof filePath === "string" ? filePath : "")
  );

  registerHandler(
    "cli:discardManagedAttachmentIfUnreferenced",
    (_e, filePath: string) =>
      discardManagedAttachmentIfUnreferenced(typeof filePath === "string" ? filePath : "")
  );

  ipcMain.on("cli:discardManagedAttachments", (_e, paths: unknown) => {
    if (!Array.isArray(paths)) return;
    cleanupManagedAttachmentsIfUnreferenced(
      paths.filter((entry): entry is string => typeof entry === "string")
    );
  });

  registerHandler("cli:listAdapters", () => cliAdapterDefinitions);
  registerHandler("debugLog:write", (_event, entries: unknown) => {
    appendRendererLogEntries(entries);
  });
  registerHandler("debugLogs:preview", (_event, mode: unknown, conversationId: unknown) =>
    buildDebugLogPreview(
      mode === "full" ? "full" : "standard",
      typeof conversationId === "string" ? conversationId : undefined
    )
  );
  registerHandler("debugLogs:prepareSelfCheck", (_event, conversationId: unknown) => {
    if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
      throw new Error("conversation id is required");
    }
    return prepareAgentSelfCheckLogs(conversationId);
  });

  registerHandler("debugLogs:export", (event, mode: unknown, conversationId: unknown) => {
    const win = event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    if (!win) throw new Error("no window");
    return exportDebugLogs(
      win,
      mode === "full" ? "full" : "standard",
      typeof conversationId === "string" ? conversationId : undefined
    );
  });
  registerHandler("cli:usageSummary", (_event, rawPeriod: unknown) => {
    const period = normalizeAgentUsagePeriod(rawPeriod);
    return getAgentUsageSummary(period);
  });
  registerHandler("cli:refreshUsage", async (_event, rawPeriod: unknown) => {
    const period = normalizeAgentUsagePeriod(rawPeriod);
    await reconcileAgentUsage(period);
    return getAgentUsageSummary(period);
  });
  registerHandler("cli:cursorUsageStatus", () => getCursorUsageStatus());
  registerHandler("cli:connectCursorUsage", (_event, rawInput: unknown) => {
    const input = rawInput && typeof rawInput === "object"
      ? rawInput as Record<string, unknown>
      : {};
    return connectCursorUsage({
      token: typeof input.token === "string" ? input.token : "",
      accountName: typeof input.accountName === "string" ? input.accountName : undefined
    });
  });
  registerHandler("cli:disconnectCursorUsage", () => disconnectCursorUsage());
  registerHandler("cli:openCursorUsageSettings", () =>
    shell.openExternal("https://www.cursor.com/settings")
  );

  registerHandler("cli:listOverrides", () => listOverrides());
  registerHandler(
    "cli:upsertOverride",
    (_e, override: CLIExecutorOverride) => upsertOverride(override)
  );
  registerHandler("cli:resetOverride", (_e, id: string) => resetOverride(id));

  // ---- 服务商 / Provider ----
  registerHandler("providers:list", () => listProviders());
  registerHandler("providers:upsert", (_e, input: ProviderInput) => upsertProvider(input));
  registerHandler("providers:delete", (_e, id: string) => deleteProvider(id));
  registerHandler("providers:setEnabled", (_e, args: { id: string; enabled: boolean }) =>
    setProviderEnabled(args.id, args.enabled)
  );
  registerHandler("providers:reorder", (_e, ids: string[]) => reorderProviders(ids));
  registerHandler("providers:test", (_e, target: unknown) =>
    testProvider(target as string | TestProviderOptions)
  );
  registerHandler("providers:getApiKey", (_e, id: string) => getProviderApiKey(id));

  registerHandler("cli:listRuntimes", () => listRuntimes());
  registerHandler("cli:checkUpdates", (_e, args: CliRuntimeUpdateRequest) => cliCheckUpdates(args));
  registerHandler("cli:prepareUpgrade", (_e, args: CliRuntimeUpdateRequest) => prepareCliUpgrade(args));
  registerHandler("cli:verifyUpgrade", (_e, args: { request: CliRuntimeUpdateRequest; plan: CliUpgradePlan }) => verifyCliUpgrade(args.request, args.plan));
  registerHandler("cli:codexUsage", () => readCodexUsage());
  registerHandler("cli:qoderUsage", () => readQoderUsage(resolveQoderCli));
  registerHandler("cli:antigravityUsage", async () => {
    const result = await readAntigravityUsage();
    recordActiveUsageSnapshot("agy-acp", result);
    return result;
  });
  registerHandler("cliAccounts:getState", (_e, adapter: string) =>
    getAccountsState(adapter)
  );
  registerHandler(
    "cliAccounts:importCurrent",
    (_e, args: { adapter: string; label?: string }) =>
      importCurrentSystemAccount(args.adapter, args.label)
  );
  registerHandler(
    "cliAccounts:switch",
    (_e, args: { adapter: string; accountId: string }) =>
      switchAccount(args.adapter, args.accountId)
  );
  registerHandler(
    "cliAccounts:startLogin",
    (event, args: CliAccountLoginInput) =>
      startInteractiveAccountLogin(args, (cliEvent) => {
        safeSendToWebContents(
          event.sender,
          "cli-accounts://auth-terminal",
          cliEvent
        );
      })
  );
  registerHandler(
    "cliAccounts:refreshQuota",
    (_e, args: { adapter: string; accountId?: string }) =>
      refreshAccountQuota(args.adapter, args.accountId)
  );
  registerHandler(
    "cliAccounts:rename",
    (_e, args: { id: string; label: string }) =>
      renameAccount(args.id, args.label)
  );
  registerHandler("cliAccounts:delete", (_e, id: string) =>
    deleteAccount(id)
  );
  registerHandler("cli:probeAuthentication", (_e, args: CliAuthControlArgs) =>
    probeAcpAuthentication(args)
  );
  registerHandler("cli:logout", (_e, args: CliAuthControlArgs) =>
    logoutAcpAgent(args)
  );
  registerHandler(
    "cli:check",
    async (
      _e,
      args: {
        adapter: string;
        binary?: string;
        env?: Record<string, string>;
        runtimeAdapter?: string;
      }
    ) => cliCheck(args.adapter, args.binary, args.env, args.runtimeAdapter)
  );
  registerHandler("cli:install", async (_e, args: { adapter: string; command: string }) =>
    cliInstall(args.command, args.adapter)
  );
  registerHandler("cli:installStream", async (event, args: {
    adapter: string;
    command: string;
    requestId: string;
    targetVersion?: string;
  }) =>
    cliInstallStream(
      args.command,
      event.sender,
      args.adapter,
      args.requestId,
      args.targetVersion
    )
  );

  registerHandler("cli:run", async (event, args: CliRunArgs) => {
    const win = senderWindow(event);
    if (!win) throw new Error("no sender window");
    const conversation = args.conversationId
      ? requireOwnedConversation(args.conversationId)
      : undefined;
    if (args.conversationId && !conversation) {
      throw new Error("conversation_not_found");
    }
    // Claim synchronously, before workspace resolution can yield to another sender.
    if (args.conversationId && !claimConversationSend({ conversationId: args.conversationId, sessionId: args.sessionId }, event.sender.id)) {
      throw new Error("conversation_busy");
    }
    try {
    recordSessionOwner(args.sessionId, conversation?.ownerId ?? getCallerUserId());
    const {
      contextReferences: _rendererContextReferences,
      ...rendererArgs
    } = args;
    // A network caller cannot swap the cwd after a conversation was created.
    // The persisted conversation points at that user's managed clone.
    let runArgs: CliRunArgs = {
      ...rendererArgs,
      cwd: conversation?.cwd ?? rendererArgs.cwd
    };

    // Delegation follow-ups must go through delegation:followUp (bus park/wake).
    // Do not inject MCP into bare cli:run — that path has no wake loop.
    const resolvedWorkspaceRoots = conversation
      ? resolveWorkspaceRootsForConversation(conversation)
      : resolveWorkspaceRootsForConversation({
          cwd: runArgs.cwd,
          projectId: undefined
        });
    const workspaceRoots = (
      await Promise.all(
        resolvedWorkspaceRoots.map((root) => isolateRemoteCwdForCaller(root))
      )
    ).filter((root): root is string => Boolean(root));
    // Authoritative roots always overwrite renderer workspaceRoots (empty clears untrusted roots).
    runArgs = { ...runArgs, workspaceRoots };
    const contextReferences = args.conversationId
      ? listResolvedConversationContextPayloads(args.conversationId)
      : [];
    if (contextReferences.length > 0) {
      runArgs = {
        ...runArgs,
        prompt: applyAgentLanguagePreference(
          `${conversationContextPromptPrefix(contextReferences)}` +
            rendererArgs.prompt,
          getLanguage()
        ),
        contextReferences
      };
    }
    if (runArgs.agentId === BUTLERBUDDY_AGENT_ID) {
      const memoryPrefix = formatButlerMemoryPromptPrefix();
      const presence = getMainWindowPresence();
      const presencePrefix = presence
        ? `${formatMainWindowPresenceSummary(presence)}\n\n`
        : "";
      const prefix = `${memoryPrefix}${presencePrefix}`;
      if (prefix) {
        runArgs = {
          ...runArgs,
          prompt: `${prefix}${runArgs.prompt}`
        };
      }
    }
    // Don't await: spawn returns immediately, streaming continues via events.
    if (args.conversationId) {
      acceptConversationSend({ conversationId: args.conversationId, sessionId: args.sessionId }, event.sender.id);
      startDesktopRun({
        runId: args.sessionId,
        conversationId: args.conversationId,
        ownerId: conversation?.ownerId ?? getCallerUserId() ?? getOwnerUser()?.id ?? undefined,
        agentId: runArgs.agentId ?? conversation?.agentId,
        cwd: runArgs.cwd,
        workspaceRoots: runArgs.workspaceRoots
      });
    }
    void cliRun(win.webContents, runArgs, (e) => {
      if (args.conversationId) {
        conversationSendEvent(args.conversationId, args.sessionId, e);
        onDesktopRunEvent(args.sessionId, e);
      }
    }).catch((error) => {
      const message = (error as Error)?.message || String(error);
      console.error(`[cli] run failed for ${args.sessionId}:`, error);
      if (args.conversationId) {
        conversationSendEvent(args.conversationId, args.sessionId, { type: "done", exitCode: -1 });
        onDesktopRunEvent(args.sessionId, { type: "done", exitCode: -1 });
      }
      safeSendToWebContents(
        win.webContents,
        channelName(args.sessionId),
        { type: "error", message }
      );
      safeSendToWebContents(
        win.webContents,
        channelName(args.sessionId),
        { type: "done", exitCode: -1 }
      );
      clearSessionOwner(args.sessionId);
    });
    return { sessionId: args.sessionId };
    } catch (error) {
      if (args.conversationId) {
        releaseConversationSend({ conversationId: args.conversationId, sessionId: args.sessionId }, event.sender.id);
        cancelDesktopRun(args.sessionId);
      }
      throw error;
    }
  });
  registerHandler(
    "cli:getCachedSessionConfigOptions",
    (_event, args: SessionConfigProbeInput) =>
      getCachedSessionConfigOptions(args)
  );
  registerHandler(
    "cli:inspectSessionConfigOptions",
    (_event, args: SessionConfigProbeInput) =>
      inspectSessionConfigOptions(args)
  );
  registerHandler("cli:kill", (_e, sessionId: string) => {
    if (!callerCanControlSession(sessionId)) return false;
    cancelConversationSend(sessionId);
    markDesktopRunStopped(sessionId);
    const killed = cliKill(sessionId);
    // A live run clears its owner after broadcasting its terminal event.
    // Clean up here only when there is no process that can do so.
    if (!killed) clearSessionOwner(sessionId);
    return killed;
  });
  registerHandler(
    "browser-tool:resolve",
    (event, resolution: BrowserToolResolution) =>
      resolveBrowserToolRequest(event.sender, resolution)
  );

  registerHandler(
    "cli:permissionDecision",
    (
      _e,
      args: {
        sessionId: string;
        requestId: string;
        outcome: "selected" | "cancelled";
        optionId?: string;
      }
    ) => {
      if (!callerCanControlSession(args.sessionId)) return false;
      const resolver = takePermissionResolver(args.sessionId, args.requestId);
      if (!resolver) return false;
      if (args.outcome === "selected" && args.optionId) {
        resolver({ outcome: "selected", optionId: args.optionId });
      } else {
        resolver({ outcome: "cancelled" });
      }
      return true;
    }
  );

  registerHandler(
    "cli:authenticationDecision",
    (
      _e,
      args: {
        sessionId: string;
        requestId: string;
        outcome: "selected" | "cancelled";
        methodId?: string;
      }
    ) => {
      if (!callerCanControlSession(args.sessionId)) return false;
      const resolver = takeAuthenticationResolver(args.sessionId, args.requestId);
      if (!resolver) return false;
      if (args.outcome === "selected" && args.methodId) {
        resolver({ outcome: "selected", methodId: args.methodId });
      } else {
        resolver({ outcome: "cancelled" });
      }
      return true;
    }
  );

  registerHandler(
    "cli:authenticationTerminalInput",
    (_e, args: { sessionId: string; requestId: string; data: string }) =>
      callerCanControlSession(args.sessionId)
        ? writeAuthenticationTerminal(args.sessionId, args.requestId, args.data)
        : false
  );
  registerHandler(
    "cli:authenticationTerminalCancel",
    (_e, args: { sessionId: string; requestId: string }) =>
      callerCanControlSession(args.sessionId)
        ? cancelAuthenticationTerminal(args.sessionId, args.requestId)
        : false
  );

  registerHandler("cli:listTasks", (_e, args: CliTaskListArgs = {}) =>
    listTasks(args)
  );
  registerHandler("cli:getTask", (_e, id: string) => getTask(id));
  registerHandler(
    "cli:readTaskLog",
    (_e, args: { taskId: string; startLine?: number; limit?: number; maxBytes?: number }) =>
      readTaskLog(args.taskId, args)
  );

  registerHandler(
    "cli:getToolSession",
    (_e, args: { agentId: string; workspacePath: string }) =>
      getToolSession(args.agentId, args.workspacePath)
  );
  registerHandler(
    "cli:saveToolSession",
    (
      _e,
      args: {
        agentId: string;
        workspacePath: string;
        adapter: string;
        sessionId: string;
        title?: string;
      }
    ) =>
      saveToolSession(
        args.agentId,
        args.workspacePath,
        args.adapter,
        args.sessionId,
        args.title
      )
  );

  registerHandler("cli:resolveBrowserEntry", (_e, cwd: string) =>
    resolveBrowserEntry(cwd ?? "")
  );

  registerHandler(
    "cli:readBrowserMarkdown",
    (_e, args: { cwd?: string; rel?: string }) =>
      readBrowserMarkdown(args?.cwd ?? "", args?.rel ?? "")
  );

  registerHandler("cli:openBrowserExternal", async (_e, url: string) => {
    if (!url) return false;
    if (/^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    if (url.startsWith("freebuddy-file://")) {
      const filePath = resolveAttachmentFilePath(url);
      await shell.openExternal(pathToFileURL(filePath).toString());
      return true;
    }
    if (url.startsWith("freebuddy-browser://")) {
      const { root, rel } = parseBrowserUrl(url);
      const filePath = path.resolve(root, rel);
      if (!isWithinRoot(filePath, root)) return false;

      // When the file is packaged inside app.asar, external browsers cannot read it
      // via file://. Extract the enclosing directory to a temporary folder so the
      // external browser can load all resources (HTML, CSS, JS) normally.
      if (filePath.includes("app.asar") || filePath.includes("app.asar.unpacked")) {
        try {
          const tempBase = path.join(os.tmpdir(), "freebuddy-browser-preview");
          const relFromDist = filePath.split(/[\\/]app\.asar[\\/]dist[\\/]/i)[1] || rel;
          const targetTempFile = path.join(tempBase, relFromDist);
          const targetTempDir = path.dirname(targetTempFile);
          await fs.promises.mkdir(targetTempDir, { recursive: true });

          const srcDir = path.dirname(filePath);
          const entries = await fs.promises.readdir(srcDir);
          for (const entry of entries) {
            const srcPath = path.join(srcDir, entry);
            const dstPath = path.join(targetTempDir, entry);
            try {
              const data = await fs.promises.readFile(srcPath);
              await fs.promises.writeFile(dstPath, data);
            } catch {}
          }
          await shell.openExternal(pathToFileURL(targetTempFile).toString());
          return true;
        } catch {
          // Fall back to opening directly
        }
      }

      await shell.openExternal(pathToFileURL(filePath).toString());
      return true;
    }
    return false;
  });

  registerHandler(
    "cli:ensureAgentGuides",
    (
      _e,
      input: { cwd?: string; options?: { nativeBrowserTools?: boolean } } | string
    ) =>
      typeof input === "string"
        ? ensureAgentGuides(input)
        : ensureAgentGuides(input?.cwd ?? "", input?.options)
  );

  registerHandler(
    "cli:showNativeBrowser",
    (
      event,
      tab: unknown,
      args: (NativeBrowserPage & { bounds?: NativeBrowserViewBounds }) | undefined
    ) => {
      const win = requireSenderWindow(event);
      const target = requireBrowserTab(tab);
      if (typeof args?.url !== "string") {
        throw new Error("url is required");
      }
      return showNativeBrowserView(win, target, args);
    }
  );
  registerHandler(
    "cli:setNativeBrowserBounds",
    (event, tab: unknown, bounds: NativeBrowserViewBounds) => {
      const win = requireSenderWindow(event);
      return setNativeBrowserViewBounds(win, requireBrowserTab(tab), bounds);
    }
  );
  registerHandler("cli:closeNativeBrowser", (event, tab: unknown) =>
    closeNativeBrowserView(requireSenderWindow(event), requireBrowserTab(tab))
  );
  registerHandler("cli:hideNativeBrowser", (event, tab: unknown) =>
    hideNativeBrowserView(requireSenderWindow(event), requireBrowserTab(tab))
  );
  registerHandler("cli:navigateNativeBrowser", (event, tab: unknown, url: string) =>
    navigateNativeBrowserView(
      requireSenderWindow(event),
      requireBrowserTab(tab),
      url
    )
  );
  registerHandler("cli:goBackNativeBrowser", (event, tab: unknown) =>
    goBackNativeBrowserView(requireSenderWindow(event), requireBrowserTab(tab))
  );
  registerHandler("cli:goForwardNativeBrowser", (event, tab: unknown) =>
    goForwardNativeBrowserView(requireSenderWindow(event), requireBrowserTab(tab))
  );
  registerHandler("cli:reloadNativeBrowser", (event, tab: unknown) =>
    reloadNativeBrowserView(requireSenderWindow(event), requireBrowserTab(tab))
  );
  registerHandler(
    "cli:runNativeBrowserTool",
    (
      event,
      tab: unknown,
      input: { page?: NativeBrowserPage; action?: unknown; params?: Record<string, unknown> } | undefined
    ) => {
      const win = requireSenderWindow(event);
      const target = requireBrowserTab(tab);
      if (typeof input?.action !== "string") {
        throw new Error("native browser action is required");
      }
      return runNativeBrowserTool(win, target, {
        page: input.page,
        action: input.action as Parameters<typeof runNativeBrowserTool>[2]["action"],
        params:
          input.params && typeof input.params === "object" && !Array.isArray(input.params)
            ? input.params
            : {}
      });
    }
  );
  registerHandler("cli:getNativeBrowserState", (event, tab: unknown) =>
    getNativeBrowserViewState(requireSenderWindow(event), requireBrowserTab(tab))
  );

  // ---- Projects ----------------------------------------------------------

  registerHandler("cli:listProjects", () => listProjects());
  registerHandler("cli:getProject", (_e, id: unknown) =>
    getProject(requiredProjectId(id))
  );
  registerHandler("cli:createProject", (_e, input: unknown) =>
    createProject(parseProjectInput(input))
  );
  registerHandler("cli:ensureProjectForCwd", (_e, cwd: unknown) => {
    if (typeof cwd !== "string" || !cwd.trim()) {
      throw new Error("Folder path is required");
    }
    return ensureProjectForCwd(cwd);
  });
  registerHandler("cli:updateProject", (_e, args: unknown) => {
    if (!args || typeof args !== "object") {
      throw new Error("Project update args are required");
    }
    const raw = args as Record<string, unknown>;
    const id = requiredProjectId(raw.id);
    return updateProject(id, parseProjectInput(raw));
  });
  registerHandler("cli:deleteProject", (_e, id: unknown) => {
    deleteProject(requiredProjectId(id));
    return { ok: true as const };
  });

  // ---- Conversations -----------------------------------------------------

  registerHandler("cli:listMessageQueues", () => listMessageQueues());
  registerHandler("cli:getMessageQueue", (_e, id: string) => getMessageQueue(id));
  registerHandler("cli:changeMessageQueue", (event, command: MessageQueueCommand) => changeMessageQueue(command, event.sender.id));
  registerHandler("cli:claimConversationSend", (event, input: ConversationSendClaim) => {
    const accepted = claimConversationSend(input, event.sender.id);
    if (accepted) recordSessionOwner(input.sessionId, requireOwnedConversation(input.conversationId)?.ownerId ?? getCallerUserId());
    return accepted;
  });
  registerHandler("cli:releaseConversationSend", (event, input: ConversationSendClaim) => {
    if (!requireOwnedConversation(input.conversationId)) throw new Error("conversation_not_found");
    releaseConversationSend(input, event.sender.id);
  });

  registerHandler("cli:listConversations", (_e, args: ListConversationsArgs = {}) =>
    listConversations(args)
  );
  registerHandler("cli:listConversationOverviews", (_e, conversationIds: string[]) =>
    listConversationOverviews(conversationIds)
  );
  registerHandler("cli:getConversationDigest", (_e, conversationId: string) =>
    getConversationDigest(conversationId)
  );
  registerHandler(
    "cli:refreshConversationDigest",
    (_e, args: { conversationId: string; forceRebuild?: boolean }) => {
      const conversationId = String(args?.conversationId ?? "").trim();
      if (!conversationId || !requireOwnedConversation(conversationId)) {
        return null;
      }
      const queued = scheduleConversationDigest(conversationId, {
        immediate: true,
        forceRebuild: Boolean(args?.forceRebuild)
      });
      const current = getConversationDigest(conversationId);
      if (current && queued && current.status !== "running") {
        return { ...current, status: "queued" as const };
      }
      return current;
    }
  );
  registerHandler(
    "cli:searchConversationTopics",
    (
      _e,
      args: { query: string; limit?: number; includeArchived?: boolean }
    ) => searchConversationTopics(args ?? { query: "" })
  );
  registerHandler("cli:getConversationDigestConfig", () =>
    getConversationDigestConfigState()
  );
  registerHandler(
    "cli:setConversationDigestConfig",
    (
      _e,
      patch: {
        enabled?: boolean;
        providerId?: string;
        model?: string;
        minUserTurns?: number;
      }
    ) => setConversationDigestConfig(patch ?? {})
  );
  registerHandler("cli:getDailyWorkBrief", (_e, localDate?: string) =>
    getDailyWorkBrief(localDate)
  );
  registerHandler("cli:getConversationShareSummary", (_e, conversationId?: unknown) =>
    getConversationShareSummary(typeof conversationId === "string" ? conversationId : "")
  );
  registerHandler("cli:listDailyWorkBriefs", (_e, limit?: number) =>
    listDailyWorkBriefs(limit)
  );
  registerHandler(
    "cli:resolveDailyWorkBriefJump",
    (
      _e,
      args?: {
        conversationId?: string;
        topicId?: string;
        startMessageId?: string;
      }
    ) => resolveDailyWorkBriefJump(args ?? {})
  );
  registerHandler(
    "cli:generateDailyWorkBrief",
    (_e, args?: { localDate?: string; force?: boolean }) =>
      generateDailyWorkBrief({
        localDate: args?.localDate,
        force: args?.force === true,
        trigger: "manual"
      })
  );
  registerHandler("cli:getDailyWorkBriefConfig", () =>
    getDailyWorkBriefConfigState()
  );
  registerHandler(
    "cli:setDailyWorkBriefConfig",
    (
      _e,
      patch: {
        enabled?: boolean;
        scope?: "yesterday" | "today";
        timeLocal?: string;
        notify?: boolean;
      }
    ) => setDailyWorkBriefConfig(patch ?? {})
  );
  registerHandler("cli:getConversation", (_e, id: string) =>
    requireOwnedConversation(id)
  );
  registerHandler(
    "cli:createConversation",
    async (_e, input: CreateConversationInput) => {
      const lookupCwd = cwdForProjectLookup(input);
      const remoteMember = Boolean(getCallerUserId()) && !isCallerAdmin();
      const matchedProjectId =
        input.projectId ||
        (lookupCwd
          ? remoteMember
            ? findProjectByCwd(lookupCwd)?.id
            : ensureProjectForCwd(lookupCwd).id
          : undefined);
      const isolatedCwd = await isolateRemoteCwdForCaller(input.cwd);
      const conversation = createConversation({
        ...input,
        cwd: isolatedCwd,
        projectId: matchedProjectId ?? input.projectId
      });
      trackTelemetryEvent("conversation_created", {
        adapter: normalizeTelemetryAdapter(input.adapter),
        has_workspace: Boolean(isolatedCwd),
        approval_mode: input.approvalMode ?? "default"
      });
      notifyConversationsChanged();
      return conversation;
    }
  );
  registerHandler(
    "cli:importCodexSession",
    async (_e, sessionId: string) => {
      const result = importCodexSession(sessionId);
      trackTelemetryEvent("codex_session_imported", {
        created: result.created,
        turns: result.turns,
        messages: result.messages
      });
      if (result.created) notifyConversationsChanged();
      return result;
    }
  );
  registerHandler(
    "cli:previewHandoffBrief",
    (_e, input: PreviewHandoffBriefInput): PreviewHandoffBriefResult => {
      const conversation = requireOwnedConversation(input.sourceConversationId);
      if (!conversation) {
        return { brief: null, warning: "brief_extraction_failed" };
      }
      const messages = listMessages(input.sourceConversationId);
      try {
        return { brief: extractHandoffBrief({ conversation, messages }) };
      } catch {
        return { brief: null, warning: "brief_extraction_failed" };
      }
    }
  );
  registerHandler(
    "cli:transferConversation",
    (_e, input: TransferConversationInput): TransferConversationResult => {
      const source = requireOwnedConversation(input.sourceConversationId);
      if (!source) {
        throw new Error("Source conversation not found");
      }
      const messages = listMessages(input.sourceConversationId);

      let brief: HandoffBrief | null = null;
      try {
        brief = extractHandoffBrief({ conversation: source, messages });
      } catch {
        brief = null;
      }

      let briefId: string | null = null;
      if (brief) {
        briefId = createSafeId();
      }
      let transcript: HandoffTranscriptRef | undefined;
      if (briefId) {
        try {
          transcript = createHandoffTranscriptSnapshot(
            getDataDir(),
            briefId,
            messages,
            readFileEditSnapshot,
            readTurnFileSnapshotForHandoff
          );
        } catch {
          transcript = undefined;
        }
      }
      // Remote callers cannot inherit or override host MCP servers.
      let mcpServerIds: string[] = [];
      if (canUseHostMcp()) {
        const carriedIds = Array.isArray(input.mcpServerIds)
          ? input.mcpServerIds.filter(
              (id): id is string => typeof id === "string"
            )
          : getConversationMcpServerIds(source.id);
        const existingIds = new Set(
          getMcpServersByIds(carriedIds).map((server) => server.id)
        );
        mcpServerIds = carriedIds.filter((id) => existingIds.has(id));
      }
      const transferMetadata: Record<string, unknown> = {};
      if (mcpServerIds.length > 0) {
        transferMetadata.mcpServerIds = mcpServerIds;
      }

      let txResult: { conversation: ReturnType<typeof createConversation> };
      try {
        txResult = getDb().transaction(() => {
          // Order matters: handoff_briefs has FK target_conversation_id REFERENCES
          // conversations(id), so B must exist before the brief row is inserted.
          // conversations.source_brief_id is a plain TEXT column (no FK), so it
          // can reference a brief that doesn't exist yet.
          const overrides = Object.fromEntries(
            Object.entries(input.configOptionOverrides ?? {}).filter(
              ([id, value]) => id.trim() !== "" && value.trim() !== ""
            )
          );
          const conversation = createConversation({
            id: input.targetConversationId,
            title: source.title,
            agentId: input.targetAgentId,
            agentName: input.targetAgentName,
            adapter: input.targetAdapter,
            // Transfers always inherit the source workspace so referenced
            // files and the target agent's execution directory stay aligned.
            cwd: source.cwd,
            // Handoff carries MCP selection by default
            metadata: Object.keys(transferMetadata).length > 0
              ? transferMetadata
              : undefined,
            skillIds: [],
            titleSource: "default",
            ...(Object.keys(overrides).length > 0
              ? { configOptionOverrides: overrides }
              : {}),
            sourceConversationId: source.id,
            sourceAgentId: source.agentId,
            sourceAgentName: source.agentName,
            sourceAdapter: source.adapter,
            sourceBriefId: briefId ?? undefined
          });
          if (brief && briefId) {
            insertConversationContextSnapshot({
              id: briefId,
              brief,
              sourceLastMessageId: messages[messages.length - 1]?.id,
              transcript
            });
            insertConversationContextReference({
              targetConversationId: input.targetConversationId,
              snapshotId: briefId,
              referenceType: "transfer"
            });
          }
          return { conversation };
        })();
      } catch (error) {
        deleteHandoffTranscriptSnapshot(getDataDir(), transcript?.path);
        throw error;
      }

      notifyConversationsChanged();
      return {
        conversation: txResult.conversation,
        briefId,
        seedPrompt: buildTransferSeedPrompt(source, brief),
        warning: brief ? undefined : "brief_extraction_failed"
      };
    }
  );
  registerHandler(
    "cli:forkConversation",
    (_e, input: ForkConversationInput): ForkConversationResult => {
      const result = forkConversation(input);
      trackTelemetryEvent("conversation_forked", {
        copied_messages: result.copiedMessages
      });
      notifyConversationsChanged();
      return result;
    }
  );
  registerHandler(
    "cli:createConversationShare",
    (
      _e,
      input: CreateConversationShareInput
    ): CreateConversationShareResult => {
      const source = requireOwnedConversation(input.sourceConversationId);
      if (!source) throw new Error("Source conversation not found");
      const messages = listMessages(source.id);
      const brief = extractHandoffBrief({ conversation: source, messages });
      const snapshotId = createSafeId();
      let transcript: HandoffTranscriptRef | undefined;
      try {
        transcript = createHandoffTranscriptSnapshot(
          getDataDir(),
          snapshotId,
          messages,
          readFileEditSnapshot,
          readTurnFileSnapshotForHandoff
        );
      } catch {
        transcript = undefined;
      }
      try {
        const link = getDb().transaction(() => {
          insertConversationContextSnapshot({
            id: snapshotId,
            brief,
            sourceLastMessageId: messages[messages.length - 1]?.id,
            transcript
          });
          return createConversationShareToken(snapshotId);
        })();
        return {
          link,
          snapshotId,
          source: brief.source,
          transcriptAvailable: Boolean(transcript),
          transcriptTruncated: transcript?.truncated ?? false
        };
      } catch (error) {
        deleteHandoffTranscriptSnapshot(getDataDir(), transcript?.path);
        throw error;
      }
    }
  );
  registerHandler(
    "cli:attachConversationShares",
    (
      _e,
      input: AttachConversationSharesInput
    ): AttachConversationSharesResult => {
      if (!requireOwnedConversation(input.targetConversationId)) {
        throw new Error("Target conversation not found");
      }
      return attachConversationSharesFromText(
        input.targetConversationId,
        input.text,
        input.targetMessageId
      );
    }
  );
  registerHandler(
    "cli:listConversationContextReferences",
    (_e, conversationId: string) =>
      requireOwnedConversation(conversationId)
        ? listConversationContextReferences(conversationId)
        : []
  );
  registerHandler(
    "cli:removeConversationContextReference",
    (
      _e,
      input: { targetConversationId: string; referenceId: string }
    ) => {
      if (!requireOwnedConversation(input.targetConversationId)) return [];
      return removeConversationContextReference(
        input.targetConversationId,
        input.referenceId
      );
    }
  );
  registerHandler(
    "cli:renameConversation",
    (
      _e,
      args: {
        id: string;
        title: string;
        titleSource?: ConversationTitleSource | null;
      }
    ) => {
      if (!requireOwnedConversation(args.id)) return;
      renameConversation(args.id, args.title, args.titleSource);
      notifyConversationsChanged(args.id);
    }
  );
  registerHandler(
    "cli:updateConversationAgentName",
    (_e, args: { agentId: string; agentName: string }) =>
      updateConversationAgentName(args.agentId, args.agentName)
  );
  registerHandler(
    "cli:archiveConversation",
    (_e, args: { id: string; archived: boolean }) => {
      if (!requireOwnedConversation(args.id)) return;
      archiveConversation(args.id, args.archived);
      notifyConversationsChanged();
    }
  );
  registerHandler(
    "cli:setConversationPinned",
    (_e, args: { id: string; pinned: boolean }): Conversation => {
      if (typeof args.id !== "string" || !args.id.trim()) {
        throw new Error("A conversation id is required.");
      }
      if (typeof args.pinned !== "boolean") {
        throw new Error("pinned must be a boolean.");
      }
      const conversation = setConversationPinned(args.id, args.pinned);
      trackTelemetryEvent("conversation_pin_toggled", {
        pinned: args.pinned
      });
      notifyConversationsChanged();
      return conversation;
    }
  );
  registerHandler(
    "cli:setConversationTodo",
    (_e, args: { id: string; todo: boolean }): Conversation => {
      if (typeof args.id !== "string" || !args.id.trim()) {
        throw new Error("A conversation id is required.");
      }
      if (typeof args.todo !== "boolean") {
        throw new Error("todo must be a boolean.");
      }
      const conversation = setConversationTodo(args.id, args.todo);
      trackTelemetryEvent("conversation_todo_toggled", {
        todo: args.todo
      });
      notifyConversationsChanged();
      return conversation;
    }
  );
  registerHandler(
    "cli:setConversationOrder",
    (_e, args: { conversationIds: string[] }): Conversation[] => {
      const updated = setConversationOrder(args.conversationIds);
      if (updated.length > 0) {
        trackTelemetryEvent("conversation_reordered", {
          ordered: updated.length
        });
        notifyConversationsChanged();
      }
      return updated;
    }
  );
  registerHandler(
    "cli:resetConversationOrder",
    (_e, args: { conversationIds: string[] }): Conversation[] => {
      const updated = resetConversationOrder(args.conversationIds);
      if (updated.length > 0) {
        trackTelemetryEvent("conversation_order_reset", {
          ordered: updated.length
        });
        notifyConversationsChanged();
      }
      return updated;
    }
  );
  registerHandler(
    "cli:moveConversationToProject",
    (_e, args: { id: string; projectId: string | null }): Conversation => {
      if (typeof args.id !== "string" || !args.id.trim()) {
        throw new Error("A conversation id is required.");
      }
      if (
        args.projectId !== null &&
        (typeof args.projectId !== "string" || !args.projectId.trim())
      ) {
        throw new Error("Invalid project id.");
      }
      // Extending a project's folders rewrites host-global configuration
      // (cli:updateProject is admin-only), so remote non-admin members move
      // conversations without it — same split as cli:createConversation.
      const remoteMember = Boolean(getCallerUserId()) && !isCallerAdmin();
      const conversation = moveConversationToProject(
        args.id,
        args.projectId === null ? null : args.projectId,
        { extendProjectFolders: !remoteMember }
      );
      trackTelemetryEvent("conversation_moved_to_project", {
        has_project: Boolean(args.projectId)
      });
      notifyConversationsChanged();
      return conversation;
    }
  );
  registerHandler("cli:deleteConversation", (_e, id: string) => {
    if (!requireOwnedConversation(id)) return;
    const transcriptPath = getHandoffBriefByTarget(id)?.transcript?.path;
    deleteConversation(id);
    closeConversationBrowserViews(id);
    deleteHandoffTranscriptSnapshot(getDataDir(), transcriptPath);
    for (const orphanPath of deleteUnreferencedConversationContextSnapshots()) {
      deleteHandoffTranscriptSnapshot(getDataDir(), orphanPath);
    }
    notifyConversationsChanged();
  });

  registerHandler(
    "cli:setConversationApprovalMode",
    (_e, args: { id: string; approvalMode: "auto" | "ask" | null }) => {
      if (!requireOwnedConversation(args.id)) return;
      setConversationApprovalMode(args.id, args.approvalMode);
    }
  );

  registerHandler(
    "cli:setConversationConfigOptionOverrides",
    (
      _e,
      args: { id: string; overrides: Record<string, string> | null }
    ) => {
      if (!requireOwnedConversation(args.id)) return undefined;
      setConversationConfigOptionOverrides(args.id, args.overrides);
      return getConversation(args.id);
    }
  );
  registerHandler(
    "cli:setConversationSkills",
    (_e, args: { id: string; skillIds: string[] }) => {
      if (!requireOwnedConversation(args.id)) return undefined;
      return setConversationSkills(
        args.id,
        Array.isArray(args.skillIds) ? args.skillIds : []
      );
    }
  );

  registerHandler(
    "cli:getConversationMcpServerIds",
    (_e, conversationId: string) => {
      if (!canUseHostMcp()) return [];
      if (!requireOwnedConversation(conversationId)) return [];
      return getConversationMcpServerIds(conversationId);
    }
  );

  registerHandler(
    "cli:setConversationMcpServerIds",
    (_e, args: { id: string; mcpServerIds: string[] }) => {
      if (!canUseHostMcp()) return;
      if (!requireOwnedConversation(args.id)) return;
      setConversationMcpServerIds(
        args.id,
        Array.isArray(args.mcpServerIds) ? args.mcpServerIds : []
      );
    }
  );

  registerHandler(
    "cli:listMessages",
    (_e, conversationId: string, options?: ListMessagesIpcOptions) => {
      if (!requireOwnedConversation(conversationId)) {
        return { messages: [], hasMore: false };
      }
      const page = listMessagesForIpc(conversationId, options);
      return {
        messages: sanitizeMessagesForIpc(page.messages),
        hasMore: page.hasMore
      };
    }
  );
  registerHandler(
    "cli:listMessagesAround",
    (_e, conversationId: string, targetMessageId: string) => {
      if (!requireOwnedConversation(conversationId)) {
        return { messages: [], hasMore: false };
      }
      const page = listMessagesAroundForIpc(conversationId, targetMessageId);
      return {
        messages: sanitizeMessagesForIpc(page.messages),
        hasMore: page.hasMore
      };
    }
  );
  registerHandler("cli:listMessage", (_e, id: string) => {
    if (!callerCanAccessMessage(id)) return undefined;
    const message = getMessageForIpc(id);
    return message ? sanitizeMessageForIpc(message) : undefined;
  });
  registerHandler("cli:readMessageDetails", (_e, messageId: string, offset?: number) =>
    readMessageDetails(messageId, offset)
  );
  registerHandler("cli:listMessageFileEdits", (_e, messageId: string, cursor?: number, groupFiles?: boolean) =>
    listMessageFileEdits(messageId, cursor, groupFiles)
  );
  registerHandler("cli:readFileEditBlob", (_e, conversationId: string, blobKey: string, offset?: number) =>
    readFileEditBlob(conversationId, blobKey, offset)
  );
  registerHandler("cli:readMessageFileEdit", (_e, messageId: string, path: string, turnKey: string, offset?: number) =>
    readMessageFileEdit(messageId, path, turnKey, offset)
  );
  registerHandler(
    "cli:listFollowupMessages",
    (_e, conversationId: string, excludeMessageIds: string[] = []) => {
      if (!requireOwnedConversation(conversationId)) return [];
      return sanitizeMessagesForIpc(
        listFollowupMessagesForIpc(conversationId, excludeMessageIds)
      );
    }
  );
  registerHandler("cli:appendMessage", (_e, input: AppendMessageInput) => {
    if (!requireOwnedConversation(input.conversationId)) return undefined;
    if (input.role === "user") {
      clearConversationButlerSilentUnread(input.conversationId);
    }
    return sanitizeMessageForIpc(appendMessage(input));
  });
  registerHandler("cli:updateMessage", (_e, input: UpdateMessageInput) => {
    if (!callerCanAccessMessage(input.id)) return;
    updateMessage(input);
    if (input.status === "done" || input.status === "failed" || input.status === "killed") {
      acknowledgeConversationSend(input.id);
      finishDesktopRunForMessage(input.id, input.status);
    }
  });

  registerHandler("settings:get", (_e, key: string) => isPrivateAccountSettingKey(key) ? null : getSetting(key));
  registerHandler("settings:set", (_e, args: { key: string; value: string }) => {
    if (isPrivateAccountSettingKey(args.key)) throw new Error("Account credential is private");
    if (args.key === "telemetry.enabled") {
      setTelemetryEnabled(args.value === "true");
      return;
    }
    setSetting(args.key, args.value);
    if (args.key === MEMBER_RUNTIME_OVERRIDES_KEY) notifyButlerInboxRefresh("settings");
    if (
      args.key === "language" &&
      (args.value === "system" || args.value === "en" || args.value === "zh-CN")
    ) {
      setApplicationMenuForLanguage(getLanguage());
    }
  });

  registerHandler("feed:listSources", () => listFeedSources());
  registerHandler("feed:addSource", (_e, input: AddFeedSourceInput) =>
    addFeedSource(input)
  );
  registerHandler("feed:updateSource", (_e, input: UpdateFeedSourceInput) =>
    updateFeedSource(input)
  );
  registerHandler("feed:deleteSource", (_e, id: string) =>
    deleteFeedSource(id)
  );
  registerHandler("feed:listItems", (_e, args: { limit?: number; offset?: number } = {}) =>
    listFeedItems(args)
  );
  registerHandler("feed:refreshSource", (_e, id: string) =>
    refreshFeedSource(id)
  );
  registerHandler("feed:refreshAll", () => refreshAllFeedSources());
  registerHandler("feed:markInterpreted", (_e, id: string) =>
    markFeedItemInterpreted(id)
  );

  registerHandler("infoCards:list", () => listInfoCards());
  registerHandler("infoCards:create", (_e, input: CreateInfoCardInput) =>
    createInfoCard(input)
  );
  registerHandler("infoCards:update", (_e, input: UpdateInfoCardInput) =>
    updateInfoCard(input)
  );
  registerHandler("infoCards:delete", (_e, id: string) => deleteInfoCard(id));
  registerHandler("infoCards:reorder", (_e, ids: string[]) =>
    reorderInfoCards(ids)
  );
  registerHandler("infoCards:snapshot", (_e, id: string) =>
    getInfoCardSnapshot(id)
  );
  registerHandler("infoCards:refresh", (_e, id: string, timeZone?: string) =>
    refreshInfoCard(id, timeZone)
  );
  registerHandler("infoCards:marketProvider", () => getMarketProviderConfig());
  registerHandler("infoCards:searchMarketSymbols", (_e, query: string) =>
    searchMarketSymbols(query)
  );

  // ---- User MCP Servers ----
  function assertHostMcpAccess(): void {
    if (!canUseHostMcp()) {
      throw new Error("MCP servers are not available for remote users");
    }
  }
  registerHandler("mcpServers:list", () => {
    assertHostMcpAccess();
    return {
      servers: listUserMcpServers(),
      secretStorageEncrypted: isMcpSecretStorageEncrypted()
    };
  });
  registerHandler("mcpServers:get", (_e, id: string) => {
    assertHostMcpAccess();
    return getUserMcpServer(id);
  });
  registerHandler("mcpServers:oauthStatus", (_e, id: string) => {
    assertHostMcpAccess();
    return getUserMcpOAuthStatus(id);
  });
  registerHandler("mcpServers:authorize", (_e, id: string) => {
    assertHostMcpAccess();
    return authorizeUserMcpServer(id);
  });
  registerHandler("mcpServers:disconnect", (_e, id: string) => {
    assertHostMcpAccess();
    return disconnectUserMcpServer(id);
  });
  registerHandler("mcpServers:create", (_e, input: UserMcpServerInput) => {
    assertHostMcpAccess();
    return createUserMcpServer(input);
  });
  registerHandler(
    "mcpServers:update",
    (_e, args: { id: string; input: Partial<UserMcpServerInput> }) => {
      assertHostMcpAccess();
      return updateUserMcpServer(args.id, args.input);
    }
  );
  registerHandler("mcpServers:delete", (_e, id: string) => {
    assertHostMcpAccess();
    return deleteUserMcpServer(id);
  });
  registerHandler(
    "mcpServers:setEnabled",
    (_e, args: { id: string; enabled: boolean }) => {
      assertHostMcpAccess();
      return setUserMcpServerEnabled(args.id, args.enabled);
    }
  );
  registerHandler(
    "mcpServers:selfCheck",
    async (_e, args: { id: string; cwd?: string }) => {
      assertHostMcpAccess();
      return selfCheckUserMcpServer(args.id, args.cwd);
    }
  );

  // ---- ButlerBuddy 2.0 (Memory, Proactive Inbox, Skill Distillation) ----
  registerHandler(
    "butler:listMemories",
    (_e, opts?: { includeDisabled?: boolean }) =>
      listButlerMemories({ includeDisabled: Boolean(opts?.includeDisabled) })
  );
  registerHandler("butler:upsertMemory", (_e, input: ButlerMemoryUpsertInput) =>
    upsertButlerMemory(input ?? { title: "", content: "" })
  );
  registerHandler("butler:deleteMemory", (_e, id: string) =>
    deleteButlerMemory(String(id ?? ""))
  );
  registerHandler(
    "butler:listInbox",
    (_e, opts?: { status?: ButlerInboxStatus | "all"; limit?: number }) =>
      listButlerInboxItems(opts)
  );
  registerHandler("butler:inboxSummary", () => getButlerInboxSummary());
  registerHandler("butler:createInboxItem", (_e, input: ButlerInboxCreateInput) =>
    createButlerInboxItem(input)
  );
  registerHandler("butler:markInboxRead", (_e, id?: string) =>
    markButlerInboxRead(typeof id === "string" ? id : undefined)
  );
  registerHandler(
    "butler:resolveInboxItem",
    (
      _e,
      input: {
        id: string;
        status: "approved" | "dismissed" | "resolved";
        resolutionNote?: string;
      }
    ) => resolveButlerInboxItem(input)
  );
  registerHandler(
    "butler:approveInboxItem",
    (
      event,
      input: {
        id: string;
        resolutionNote?: string;
      }
    ) =>
      approveAndRunButlerInboxItem(
        {
          id: String(input?.id ?? ""),
          resolutionNote:
            typeof input?.resolutionNote === "string"
              ? input.resolutionNote
              : undefined
        },
        { webContents: event.sender }
      )
  );
  registerHandler("butler:getProactiveSettings", () =>
    getButlerProactiveSettings()
  );
  registerHandler(
    "butler:setProactiveSettings",
    (_e, patch: Partial<ButlerProactiveSettings>) =>
      setButlerProactiveSettings(patch ?? {})
  );
  registerHandler(
    "butler:listDispatches",
    (_e, opts?: { status?: ButlerDispatchStatus | "all"; limit?: number }) =>
      listDispatchedButlerTasks(opts)
  );
  registerHandler("butler:cancelDispatch", (_e, dispatchId: string) =>
    cancelDispatchedButlerTask(String(dispatchId ?? ""))
  );
  registerHandler("butler:inspectWorktree", (_e, dispatchId: string) =>
    inspectDispatchedTaskWorktree(String(dispatchId ?? ""))
  );
  registerHandler(
    "butler:applyWorktree",
    (
      _e,
      input: {
        dispatchId: string;
        allowDirtyTarget?: boolean;
        cleanupAfterApply?: boolean;
      }
    ) =>
      applyDispatchedTaskWorktree(String(input?.dispatchId ?? ""), {
        allowDirtyTarget: Boolean(input?.allowDirtyTarget),
        cleanupAfterApply: Boolean(input?.cleanupAfterApply)
      })
  );
  registerHandler("butler:cleanupWorktree", (_e, dispatchId: string) =>
    cleanupDispatchedTaskWorktree(String(dispatchId ?? ""))
  );
  registerHandler("butler:deleteInboxItem", (_e, id: string) =>
    deleteButlerInboxItem(String(id ?? ""))
  );
  registerHandler(
    "butler:draftSkillFromConversation",
    async (_e, input: { conversationId: string; hint?: string }) =>
      draftSkillFromConversation({
        conversationId: String(input?.conversationId ?? ""),
        hint: typeof input?.hint === "string" ? input.hint : undefined
      })
  );
  registerHandler(
    "butler:saveDistilledSkill",
    (
      _e,
      input: {
        markdown: string;
        attachToButler?: boolean;
        conversationId?: string;
        allowOverwrite?: boolean;
      }
    ) =>
      saveDistilledButlerSkill({
        markdown: String(input?.markdown ?? ""),
        attachToButler: input?.attachToButler,
        conversationId:
          typeof input?.conversationId === "string"
            ? input.conversationId
            : undefined,
        allowOverwrite: input?.allowOverwrite
      })
  );
  registerHandler("butler:listLearnedSkills", () => listButlerLearnedSkillIds());
  registerHandler("butler:removeLearnedSkill", (_e, skillId: string) =>
    removeButlerLearnedSkillId(String(skillId ?? ""))
  );

  registerWorkflowIpc();
  registerDelegationIpc();
  registerDelegationTeamIpc();
  registerScheduledTaskIpc();
  registerRuntimeIpc();
}
