import { app, BrowserWindow, crashReporter, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, protocol, safeStorage, screen, session, shell, systemPreferences } from "electron";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shellEnv } from "shell-env";
import AdmZip from "adm-zip";

import { registerCliIpc } from "./cli/ipc.js";
import { getSpeechPreferences, saveSpeechPreferences } from "./speech/storage.js";
import { registerSpeechIpc } from "./speech/ipc.js";
import { shutdownCliProcesses } from "./cli/runtime.js";
import { stopSnapshotProcess } from "./cli/turnFileSnapshotProcess.js";
import {
  logAllCliRuntimes,
  startCodexToolchainAutoUpdate,
  startDshAcpAutoUpdate,
  startRuntimeUpdateChecks
} from "./cli/check.js";
import { safeSendToWebContents } from "./cli/ipcSend.js";
import { getWindowFullscreenState, setWindowFullscreen } from "./shared/windowFullscreen.js";
import { handleFreebuddyFileRequest, resolveAttachmentFilePath } from "./freebuddyFileProtocol.js";
import { handleBrowserRequest, parseBrowserUrl } from "./browserProtocol.js";
import { startPreviewServer } from "./previewServer.js";
import { registerHandler } from "./invokeRegistry.js";
import { setButlerAppWindowGetter } from "./butlerToolService.js";
import { ensureOwnerUser, getOwnerUser } from "./cli/users.js";
import {
  bindConversationDeletedNotifier,
  bindConversationNotifier,
  bindConversationReadNotifier,
  bindConversationTurnFinishedNotifier
} from "./cli/conversations.js";
import {
  bindConversationDigestNotifier,
  cancelConversationDigest,
  scheduleConversationDigest,
  shutdownConversationDigest
} from "./cli/conversationDigest.js";
import {
  bindDailyWorkBriefDesktopNotify,
  bindDailyWorkBriefNotifier,
  startDailyWorkBriefScheduler,
  shutdownDailyWorkBrief
} from "./cli/dailyWorkBrief.js";
import {
  bindButlerInboxChangedNotifier,
  bindButlerMemoriesChangedNotifier,
  getButlerInboxSummary
} from "./cli/butlerStore.js";
import {
  cancelButlerMemoryConsolidation,
  scheduleButlerMemoryConsolidation
} from "./cli/butlerMemoryConsolidator.js";
import {
  enqueueButlerInboxProactiveReply,
  stopButlerInboxResponder
} from "./cli/butlerInboxResponder.js";
import { broadcastEvent } from "./eventBus.js";
import { bindDelegationRunFinishedNotifier } from "./cli/delegationRuns.js";
import { applyOwnerBackfill } from "./cli/ownerBackfill.js";
import { initFileBridge } from "./fileBridge.js";
import {
  initDocStudioBridge,
  openDocStudioWindow,
  isDocStudioOpenableFile,
  isDocStudioWindowSender
} from "./docStudioBridge.js";
import {
  registerDocStudioMainWindow,
  unregisterDocStudioMainWindow,
  addDocStudioEmbeddedConversation
} from "./docStudioWindowRegistry.js";
import { getDb, getDataDir } from "./cli/db.js";
import { getSetting, setSetting } from "./cli/settings.js";
import { migrateLegacyDocStudioConversations } from "./officeEngineToolService.js";
import { cleanupOrphanManagedAttachments, prepareAttachmentFiles } from "./cli/attachments.js";
import { seedBuiltinWorkflowTeams } from "./cli/workflowTeams.js";
import { seedBuiltinDelegationTeams } from "./cli/delegationTeams.js";
import { seedBuiltinSkills } from "./cli/skills.js";
import { initApplicationMenu, setupContextMenu } from "./menu.js";
import { APP_NAME, APP_VERSION } from "./app-meta.js";
import {
  captureRemoteDevelopmentStartupConfiguration,
  isCloudRemoteActionAllowed,
  isCloudRemoteSettingsAvailable,
  prepareDevDesktopRemoteOwner,
  startDevDesktopRemoteDevelopment,
  type DevDesktopRemoteConfiguration,
  type ReadOnlyRemoteDevelopmentConfiguration,
  startReadOnlyRemoteDevelopment,
  shouldMergeLoginShellVariable
} from "./remote/localDevelopment.js";
import { isOfficialCloudRelayEndpoint } from "@freebuddy/protocol/remote";
import {
  ACCOUNT_DEV_SESSION_KEY,
  ACCOUNT_HOST_SIGNIN_OPTOUT_KEY,
  ACCOUNT_SESSION_KEY,
  captureDevAccountConfiguration,
  DesktopAccount,
  type DevAccountConfiguration
} from "./account.js";
import { SettingsCredentialStore, signHostAccountSessionRequest } from "./remote/credentials.js";
import { CloudRemoteControl, type CloudRemoteStatus } from "./remote/cloudControl.js";
import { createMainProcessScheduledSendFallbackDispatcher } from "./remote/scheduledSendService.js";
import { remoteTurnCoordinator } from "./remote/turnCoordinator.js";
import { initAutoUpdater, registerUpdaterIpc } from "./updater.js";
import {
  initializeScheduledTaskScheduler,
  registerConversationMessageFallbackDispatcher
} from "./cli/scheduledTasks.js";
import { initializeTelemetry, shutdownTelemetry } from "./telemetry.js";
import { getFreshWindowsEnvironment } from "./cli/windowsEnv.js";
import { ensureManagedNodeRuntime } from "./cli/managedNodeRuntime.js";
import {
  applyWindowsContextMenu,
  classifyShellOpenPaths,
  collectShellOpenPaths
} from "./cli/shellOpen.js";
import { applyWindowsExplorerCommandPackage } from "./cli/windowsExplorerCommand.js";
import { initializeAgentUsageReconciler } from "./cli/usageReconciler.js";
import { initDebugLog, logMain } from "./debugLog.js";
import { formatStartupFailure } from "./shared/startupFailure.js";
import {
  findSchemeUrlInArgv,
  isMcpSchemeUrl,
  parseMcpSchemeLink,
  type McpSchemeImportEvent
} from "./shared/mcpSchemeLink.js";
import {
  clearMainWindowPresence,
  setMainWindowPresence,
  getMainWindowPresence,
  resolveButlerBuddyTaskPresence,
  type ButlerBuddyTaskKind
} from "./uiPresence.js";
import { createAppTray, type TrayController } from "./tray.js";
import {
  createButlerBuddyStateCoordinator,
  millisecondsUntilNextButlerBuddySleepBoundary,
  normalizeButlerBuddyTaskText
} from "./butlerBuddyState.js";
import {
  broadcastButlerBuddyPreferences
} from "./butlerBuddyPreferences.js";
import {
  displayChangedForScreenBall,
  disposeScreenBallSession,
  isCurrentScreenBallSession,
  snapshotScreenBallDisplay,
  shouldCaptureScreenBallPointer,
  type ScreenBallDisplaySnapshot,
  type ScreenBallHitRegion,
  type ScreenBallSession
} from "./butlerBuddyScreenBall.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
const remoteDevelopmentStartupConfiguration = captureRemoteDevelopmentStartupConfiguration({
  isPackaged: app.isPackaged,
  isDev,
  environment: process.env
});
const devAccountConfiguration: DevAccountConfiguration | undefined = captureDevAccountConfiguration({
  isPackaged: app.isPackaged,
  isDev,
  environment: process.env
});
const readOnlyRemoteDevelopment = !app.isPackaged && remoteDevelopmentStartupConfiguration.readOnlyRequested;
const devDesktopRemoteRequested = remoteDevelopmentStartupConfiguration.devDesktopRequested;
const devDesktopRemoteConfiguration: DevDesktopRemoteConfiguration | undefined = remoteDevelopmentStartupConfiguration.devDesktop;
const readOnlyRemoteDevelopmentConfiguration: ReadOnlyRemoteDevelopmentConfiguration | undefined = remoteDevelopmentStartupConfiguration.readOnly;
const devDesktopRemoteEnabled = devDesktopRemoteConfiguration !== undefined;

function readOnlyRemoteDevelopmentUserDataPath(): string {
  const repositoryRoot = fs.realpathSync(path.resolve(process.cwd()));
  if (!fs.existsSync(path.join(repositoryRoot, "package.json"))) {
    throw new Error("Read-only remote development must start from a repository root");
  }
  const userDataPath = path.resolve(repositoryRoot, ".local", "readonly-remote-desktop-user-data");
  const relativePath = path.relative(repositoryRoot, userDataPath);
  if (!relativePath || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    throw new Error("Read-only remote development userData path is outside the repository");
  }
  return userDataPath;
}

const isPackagedDev = app.isPackaged && (process.execPath.includes("FreeBuddy Dev") || process.env.FB_ENV === "dev");
const isDevInstance = !app.isPackaged || isPackagedDev;

if (!app.isPackaged) {
  app.setName(readOnlyRemoteDevelopment ? "FreeBuddy Read-only Remote Dev" : "FreeBuddy Dev");
  app.setPath("userData", readOnlyRemoteDevelopment
    ? readOnlyRemoteDevelopmentUserDataPath()
    : path.join(app.getPath("appData"), "freebuddy-dev"));
  app.setAppUserModelId(readOnlyRemoteDevelopment ? "dev.freebuddy.app.readonly-remote" : "dev.freebuddy.app.dev");
} else if (isPackagedDev) {
  app.setName("FreeBuddy Dev");
  app.setPath("userData", path.join(app.getPath("appData"), "freebuddy-dev"));
  app.setAppUserModelId("dev.freebuddy.app.dev");
} else {
  app.setName(APP_NAME);
  app.setAppUserModelId("dev.freebuddy.app");
}
if (process.platform === "darwin") {
  app.setActivationPolicy("regular");
}
if (process.platform === "win32") {
  // Prevent GPU process crashes (STATUS_BREAKPOINT 0x80000003) on Windows machines
  // with multi-GPU setups or third-party virtual display drivers (e.g. ToDesk, Sunlogin, Parsec).
  app.commandLine.appendSwitch("disable-gpu-sandbox");
}
if (process.env.FB_DISABLE_GPU === "1") {
  app.disableHardwareAcceleration();
}
process.env.FB_APP_VERSION = APP_VERSION;
app.setAboutPanelOptions({
  applicationName: !isDevInstance ? APP_NAME : `${APP_NAME} (Dev)`,
  applicationVersion: APP_VERSION,
  version: APP_VERSION
});
crashReporter.start({
  productName: !isDevInstance ? APP_NAME : `${APP_NAME} Dev`,
  uploadToServer: false,
  compress: false
});

let pendingExternalShare: {
  id: string;
  timestamp: number;
  instruction?: string;
  text?: string;
  files?: Array<{ name: string; path: string; size?: number; managed?: boolean }>;
} | null = null;

const MAX_SHELL_OPEN_FILES = 10;

type ShellOpenEvent = {
  cwd?: string;
  files: Array<{
    name: string;
    path: string;
    size?: number;
    mimeType?: string;
    managed?: boolean;
  }>;
};

let pendingShellOpen: ShellOpenEvent | null = null;
const queuedShellOpenPaths: string[] = [];
let shellOpenListenerReady = false;
let shellOpenFlushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMcpImport: McpSchemeImportEvent | null = null;
let mcpImportListenerReady = false;

function emitShellOpen(event: ShellOpenEvent) {
  if (!event.cwd && event.files.length === 0) return;
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isLoading()
  ) {
    safeSendToWebContents(mainWindow.webContents, "freebuddy://shell-open", event);
    revealMainWindow();
    return;
  }
  pendingShellOpen = event;
}

function handleShellOpenPaths(rawPaths: string[]) {
  if (rawPaths.length === 0) return;
  const target = classifyShellOpenPaths(rawPaths);
  const prepared = prepareAttachmentFiles(
    target.files.slice(0, MAX_SHELL_OPEN_FILES).map((filePath) => ({
      kind: "path" as const,
      path: filePath
    }))
  );
  emitShellOpen({
    ...(target.cwd ? { cwd: target.cwd } : {}),
    files: prepared.candidates.map((file) => ({
      name: file.name,
      path: file.path,
      size: file.size,
      mimeType: file.mimeType,
      ...(file.managed ? { managed: true } : {})
    }))
  });
}

function enqueueShellOpenPaths(rawPaths: string[]) {
  if (rawPaths.length === 0) return;
  queuedShellOpenPaths.push(...rawPaths);
  scheduleShellOpenFlush();
}

function scheduleShellOpenFlush() {
  if (!shellOpenListenerReady) return;
  if (shellOpenFlushTimer) clearTimeout(shellOpenFlushTimer);
  shellOpenFlushTimer = setTimeout(() => {
    shellOpenFlushTimer = null;
    flushQueuedShellOpen();
  }, 75);
}

function flushQueuedShellOpen() {
  if (queuedShellOpenPaths.length === 0) return;
  const paths = queuedShellOpenPaths.splice(0, queuedShellOpenPaths.length);
  handleShellOpenPaths(paths);
}

function collectLaunchShellOpenPaths(argv: readonly string[]): string[] {
  return collectShellOpenPaths(argv, {
    execPath: process.execPath,
    appPath: app.isPackaged ? undefined : app.getAppPath()
  });
}

function handleExternalShare(shareId: string | null, payloadPath: string | null) {
  try {
    let jsonFile = payloadPath && fs.existsSync(payloadPath) ? payloadPath : null;
    if (!jsonFile && shareId) {
      const possibleDirs = [
        path.join(os.homedir(), "Library", "Containers", "dev.freebuddy.app.dev.share", "Data", "Library", "Application Support", "FreeBuddy", "share-inbox"),
        path.join(os.homedir(), "Library", "Containers", "dev.freebuddy.app.share", "Data", "Library", "Application Support", "FreeBuddy", "share-inbox"),
        path.join(os.homedir(), "Library", "Application Support", "freebuddy-dev", "share-inbox"),
        path.join(os.homedir(), "Library", "Application Support", "FreeBuddy", "share-inbox"),
        path.join(app.getPath("userData"), "share-inbox")
      ];
      for (const dir of possibleDirs) {
        const candidate = path.join(dir, `${shareId}.json`);
        if (fs.existsSync(candidate)) {
          jsonFile = candidate;
          break;
        }
      }
    }

    if (!jsonFile) return;

    const raw = fs.readFileSync(jsonFile, "utf-8");
    const payload = JSON.parse(raw);
    try {
      fs.unlinkSync(jsonFile);
    } catch {}

    const managedDir = path.join(app.getPath("userData"), "managed-attachments");
    fs.mkdirSync(managedDir, { recursive: true });

    let extractedChatText = "";
    const importedFiles: Array<{ name: string; path: string; size?: number; managed: boolean }> = [];
    if (Array.isArray(payload.files)) {
      for (const file of payload.files) {
        if (!file?.path || !fs.existsSync(file.path)) continue;
        try {
          const ext = path.extname(file.name || file.path) || "";
          const targetName = `${crypto.randomUUID()}${ext}`;
          const targetPath = path.join(managedDir, targetName);
          fs.copyFileSync(file.path, targetPath);
          try {
            fs.unlinkSync(file.path);
          } catch {}
          const stat = fs.statSync(targetPath);
          importedFiles.push({
            name: file.name || path.basename(file.path),
            path: targetPath,
            size: stat.size,
            managed: true
          });

          if (ext.toLowerCase() === ".zip") {
            try {
              const zip = new AdmZip(targetPath);
              const entries = zip.getEntries();
              for (const entry of entries) {
                if (!entry.isDirectory && (entry.entryName.endsWith(".txt") || entry.entryName.includes("聊天记录"))) {
                  const text = zip.readAsText(entry);
                  if (text && text.trim()) {
                    extractedChatText = text.trim();
                    break;
                  }
                }
              }
            } catch {
              // ignore non-chat zip
            }
          }
        } catch (err) {
          console.warn("[FreeBuddy] Failed to import shared file:", err);
        }
      }
    }

    let shareText = typeof payload.text === "string" ? payload.text : "";
    if (extractedChatText) {
      if (shareText.trim()) {
        shareText = `${shareText.trim()}\n\n${extractedChatText}`;
      } else {
        shareText = extractedChatText;
      }
    }

    const shareEvent = {
      id: payload.id || shareId || crypto.randomUUID(),
      timestamp: payload.timestamp || Date.now(),
      instruction: typeof payload.instruction === "string" ? payload.instruction : "",
      text: shareText,
      files: importedFiles
    };

    revealMainWindow();

    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
      safeSendToWebContents(mainWindow.webContents, "freebuddy://external-share", shareEvent);
    } else {
      pendingExternalShare = shareEvent;
    }
  } catch (err) {
    console.error("[FreeBuddy] Failed to handle external share:", err);
  }
}

function emitMcpImport(event: McpSchemeImportEvent) {
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isLoading() &&
    mcpImportListenerReady
  ) {
    safeSendToWebContents(mainWindow.webContents, "freebuddy://mcp-import", event);
    revealMainWindow();
    return;
  }
  pendingMcpImport = event;
  if (app.isReady()) {
    revealMainWindow();
  }
}

function handleMcpImportSchemeUrl(raw: string) {
  const result = parseMcpSchemeLink(raw, { allowThirdPartySchemes: false });
  const fallbackSource = raw.trim().toLowerCase().startsWith("freebuddy-dev://")
    ? "freebuddy-dev"
    : "freebuddy";
  const event: McpSchemeImportEvent = result.ok
    ? {
        id: crypto.randomUUID(),
        source: result.source,
        draft: result.draft,
        warnings: result.warnings
      }
    : {
        id: crypto.randomUUID(),
        source: result.source ?? fallbackSource,
        errorCode: result.errorCode
      };

  logMain().info("mcp-scheme", "received mcp scheme link", {
    ok: result.ok,
    source: event.source,
    transport: result.ok ? result.draft.transport : undefined,
    errorCode: result.ok ? undefined : result.errorCode
  });

  emitMcpImport(event);
}

function handleSchemeUrl(raw: string) {
  try {
    const parsed = new URL(raw);
    if (app.isPackaged && !isDevInstance && parsed.protocol.toLowerCase() === "freebuddy-dev:") {
      return;
    }
    const action = parsed.hostname || parsed.pathname.replace(/^\//, "");
    if (action === "preview" && mainWindow && !mainWindow.isDestroyed()) {
      safeSendToWebContents(mainWindow.webContents, "freebuddy://bridge", {
        action: "preview",
        params: {}
      });
      return;
    }
    if (action === "share") {
      const shareId = parsed.searchParams.get("id");
      const payloadPath = parsed.searchParams.get("path");
      handleExternalShare(shareId, payloadPath);
      return;
    }
    if (isMcpSchemeUrl(raw)) {
      handleMcpImportSchemeUrl(raw);
      return;
    }
  } catch {
    // ignore malformed scheme urls
  }
}

if (app.isPackaged) {
  if (!isDevInstance && !app.isDefaultProtocolClient("freebuddy")) {
    app.setAsDefaultProtocolClient("freebuddy");
  }
} else if (process.platform === "darwin") {
  app.setAsDefaultProtocolClient("freebuddy-dev");
} else {
  const devArgs = process.argv
    .slice(1)
    .filter((arg) => !/^freebuddy(?:-dev)?:\/\//i.test(arg));
  if (!app.isDefaultProtocolClient("freebuddy-dev", process.execPath, devArgs)) {
    app.setAsDefaultProtocolClient("freebuddy-dev", process.execPath, devArgs);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  handleSchemeUrl(url);
});

app.on("open-file", (event, filePath) => {
  event.preventDefault();
  if (isDocStudioOpenableFile(filePath)) {
    openDocStudioWindow(filePath);
    return;
  }
  enqueueShellOpenPaths([filePath]);
});

app.on("second-instance", (_event, argv) => {
  const url = findSchemeUrlInArgv(argv);
  if (url) handleSchemeUrl(url);
  const launchPaths = collectLaunchShellOpenPaths(argv);
  const docPaths = launchPaths.filter(isDocStudioOpenableFile);
  const otherPaths = launchPaths.filter((p) => !isDocStudioOpenableFile(p));
  for (const doc of docPaths) {
    openDocStudioWindow(doc);
  }
  if (otherPaths.length > 0) {
    enqueueShellOpenPaths(otherPaths);
  }
  revealMainWindow();
});

function ensureMacShareExtensionRegistered() {
  if (process.platform !== "darwin") return;

  try {
    const pluginsDir = path.join(process.resourcesPath, "..", "PlugIns");
    const appexPath = path.join(pluginsDir, "FreeBuddyShare.appex");
    if (!fs.existsSync(appexPath)) return;

    const bundleId = isDevInstance
      ? "dev.freebuddy.app.dev.share"
      : "dev.freebuddy.app.share";

    execFile("pluginkit", ["-a", appexPath], (err) => {
      if (err) {
        logMain().warn("share", "pluginkit -a failed", { error: String(err) });
        return;
      }
      execFile("pluginkit", ["-e", "use", "-i", bundleId], (enableErr) => {
        if (enableErr) {
          logMain().warn("share", "pluginkit -e use failed", { error: String(enableErr) });
        } else {
          logMain().info("share", "Share extension registered and enabled", { bundleId, appexPath });
        }
      });
    });

    const lsregister =
      "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    const appBundlePath = path.resolve(process.resourcesPath, "..", "..");
    if (fs.existsSync(lsregister) && fs.existsSync(appBundlePath) && appBundlePath.endsWith(".app")) {
      execFile(lsregister, ["-f", appBundlePath], () => {});
    }
  } catch (err) {
    logMain().warn("share", "Failed to ensure share extension registration", { error: String(err) });
  }
}

function resolveAppIconPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "app-icon.png")
    : path.join(__dirname, "../assets/app-icon.png");
}

function loadAppIcon() {
  const icon = nativeImage.createFromPath(resolveAppIconPath());
  return icon.isEmpty() ? undefined : icon;
}

function resolveTrayIconPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "tray-icon.png")
    : path.join(__dirname, "../assets/sidebar-logo.png");
}

function loadTrayIcon() {
  const icon = nativeImage.createFromPath(resolveTrayIconPath());
  return icon.isEmpty() ? undefined : icon;
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "freebuddy-file",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      bypassCSP: true,
      stream: true
    }
  },
  {
    scheme: "freebuddy-browser",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      bypassCSP: true,
      stream: true
    }
  }
]);

function registerLocalFileProtocol() {
  protocol.handle("freebuddy-file", handleFreebuddyFileRequest);
}

function registerBrowserProtocol() {
  protocol.handle("freebuddy-browser", handleBrowserRequest);
}

async function injectShellPath() {
  if (process.platform === "win32") {
    // On Windows, Electron launched from shortcuts may not inherit the full
    // user PATH. Ensure common npm/node binary directories are present so
    // `where` can find globally-installed CLI agents like codex-acp.
    try {
      const freshEnv = await getFreshWindowsEnvironment(process.env);
      if (freshEnv.PATH) process.env.PATH = freshEnv.PATH;
      const appData = process.env.APPDATA;
      const localAppData = process.env.LOCALAPPDATA;
      const userProfile = process.env.USERPROFILE || process.env.HOME || "";
      const extraDirs: string[] = [];

      // npm global bin directory (%APPDATA%\npm)
      if (appData) extraDirs.push(path.join(appData, "npm"));

      // pnpm global bin
      if (localAppData) extraDirs.push(path.join(localAppData, "pnpm"));

      // fnm shims
      if (localAppData) extraDirs.push(path.join(localAppData, "fnm_multishells"));

      // nvm-windows current
      if (process.env.NVM_SYMLINK) extraDirs.push(process.env.NVM_SYMLINK);
      if (process.env.NVM_HOME) extraDirs.push(process.env.NVM_HOME);

      // Scoop shims
      if (userProfile) extraDirs.push(path.join(userProfile, "scoop", "shims"));

      const currentPath = process.env.PATH || "";
      const currentLower = currentPath.toLowerCase();
      const missing = extraDirs.filter(
        (d) => d && !currentLower.includes(d.toLowerCase())
      );
      if (missing.length) {
        process.env.PATH = [...missing, currentPath].join(";");
      }
    } catch {
      /* best-effort */
    }
    return;
  }
  try {
    const env = await shellEnv();
    for (const [k, v] of Object.entries(env)) {
      if (!shouldMergeLoginShellVariable(k)) continue;
      if (typeof v === "string" && !process.env[k]) {
        process.env[k] = v;
      }
    }
    if (env.PATH) process.env.PATH = env.PATH;
  } catch {
    /* best-effort */
  }

  // Desktop launchers do not consistently inherit version-manager paths.
  // Keep these deterministic user-level locations available even when Bash
  // chooses .bash_profile over .profile or the desktop session has a stale PATH.
  try {
    const home = process.env.HOME || "";
    if (!home) return;
    const extraDirs = [
      path.join(home, ".volta", "bin"),
      path.join(home, ".local", "bin"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".bun", "bin")
    ].filter((dir) => fs.existsSync(dir));
    const currentPath = process.env.PATH || "";
    const entries = new Set(currentPath.split(path.delimiter).filter(Boolean));
    const missing = extraDirs.filter((dir) => !entries.has(dir));
    if (missing.length) {
      process.env.PATH = [...missing, currentPath]
        .filter(Boolean)
        .join(path.delimiter);
    }
  } catch {
    /* best-effort */
  }
}

let mainWindow: BrowserWindow | null = null;
let isQuittingApp = false;
let trayController: TrayController | null = null;
let butlerPetWindow: BrowserWindow | null = null;
let butlerChatWindow: BrowserWindow | null = null;
let butlerChatReady = false;
let butlerScreenBallWindow: BrowserWindow | null = null;
let butlerScreenBallSession: ScreenBallSession | null = null;
let butlerScreenBallHitRegions: ScreenBallHitRegion[] = [];
let butlerScreenBallMouseCapture: boolean | null = null;
let butlerScreenBallPointerTimer: ReturnType<typeof setInterval> | null = null;
let butlerScreenBallSessionSequence = 0;
const butlerBuddyStateCoordinator = createButlerBuddyStateCoordinator();
let butlerBuddySleepBoundaryTimer: ReturnType<typeof setTimeout> | null = null;
let butlerBuddyTask: {
  conversationId: string;
  taskText?: string;
  taskKind: ButlerBuddyTaskKind;
  taskCount: number;
} | null = null;

const RENDERER_RECOVERY_WINDOW_MS = 60_000;
const MAX_RENDERER_RECOVERIES_PER_WINDOW = 2;
const rendererRecoveryAttempts: number[] = [];

function rendererProcessMetrics() {
  try {
    return app.getAppMetrics().map((metric) => ({
      pid: metric.pid,
      type: metric.type,
      memoryWorkingSetKb: metric.memory.workingSetSize,
      memoryPeakWorkingSetKb: metric.memory.peakWorkingSetSize
    }));
  } catch {
    return [];
  }
}

function recoverMainRenderer(win: BrowserWindow, reason: string): void {
  if (reason !== "crashed" && reason !== "oom" && reason !== "memory-eviction") {
    return;
  }
  const now = Date.now();
  while (
    rendererRecoveryAttempts.length > 0 &&
    now - rendererRecoveryAttempts[0] > RENDERER_RECOVERY_WINDOW_MS
  ) {
    rendererRecoveryAttempts.shift();
  }
  if (rendererRecoveryAttempts.length >= MAX_RENDERER_RECOVERIES_PER_WINDOW) {
    logMain().error("crash", "renderer auto-recovery suppressed", {
      reason,
      attempts: rendererRecoveryAttempts.length
    });
    return;
  }
  rendererRecoveryAttempts.push(now);
  setTimeout(() => {
    if (isQuittingApp || mainWindow !== win || win.isDestroyed()) return;
    logMain().info("crash", "reloading main window after renderer crash", {
      reason,
      attempt: rendererRecoveryAttempts.length
    });
    win.webContents.reload();
  }, 250);
}

const BUTLER_CHAT_WIDTH = 380;
const BUTLER_CHAT_HEIGHT = 540;
const BUTLER_PET_SIZE = 108;
const BUTLER_WINDOW_GAP = 6;
const BUTLER_VISIBLE_SETTING = "butlerbuddy.visible";
const BUTLER_SHORTCUT_ENABLED_SETTING = "butlerbuddy.shortcut.enabled";
const BUTLER_SHORTCUT_SETTING = "butlerbuddy.shortcut";
const BUTLER_DEFAULT_SHORTCUT = "CommandOrControl+Shift+Space";
const BUTLER_MAIN_WINDOW_SHORTCUT_ENABLED_SETTING =
  "butlerbuddy.mainWindowShortcut.enabled";
const BUTLER_MAIN_WINDOW_SHORTCUT_SETTING = "butlerbuddy.mainWindowShortcut";
const BUTLER_DEFAULT_MAIN_WINDOW_SHORTCUT = "CommandOrControl+Shift+M";

type ButlerBuddyPreferences = {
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

let registeredButlerShortcut: string | null = null;
let butlerShortcutError: "shortcutUnavailable" | undefined;
let registeredButlerMainWindowShortcut: string | null = null;
let butlerMainWindowShortcutError: "shortcutUnavailable" | undefined;

function readButlerBuddyPreferences(): ButlerBuddyPreferences {
  const visible = getSetting(BUTLER_VISIBLE_SETTING) === "true";
  const shortcutEnabled =
    getSetting(BUTLER_SHORTCUT_ENABLED_SETTING) !== "false";
  const shortcut =
    getSetting(BUTLER_SHORTCUT_SETTING)?.trim() || BUTLER_DEFAULT_SHORTCUT;
  const mainWindowShortcutEnabled =
    getSetting(BUTLER_MAIN_WINDOW_SHORTCUT_ENABLED_SETTING) !== "false";
  const mainWindowShortcut =
    getSetting(BUTLER_MAIN_WINDOW_SHORTCUT_SETTING)?.trim() ||
    BUTLER_DEFAULT_MAIN_WINDOW_SHORTCUT;
  return {
    visible,
    shortcutEnabled,
    shortcut,
    shortcutRegistered:
      shortcutEnabled &&
      registeredButlerShortcut === shortcut &&
      globalShortcut.isRegistered(shortcut),
    error: butlerShortcutError,
    mainWindowShortcutEnabled,
    mainWindowShortcut,
    mainWindowShortcutRegistered:
      mainWindowShortcutEnabled &&
      registeredButlerMainWindowShortcut === mainWindowShortcut &&
      globalShortcut.isRegistered(mainWindowShortcut),
    mainWindowShortcutError: butlerMainWindowShortcutError
  };
}

function windowOwnsWebContents(
  win: BrowserWindow | null,
  sender: WebContents
): boolean {
  return Boolean(win && !win.isDestroyed() && win.webContents === sender);
}

function isButlerBuddyWindowSender(sender: WebContents): boolean {
  return (
    windowOwnsWebContents(mainWindow, sender) ||
    windowOwnsWebContents(butlerPetWindow, sender) ||
    windowOwnsWebContents(butlerChatWindow, sender)
  );
}

function isButlerScreenBallWindowSender(sender: WebContents): boolean {
  return windowOwnsWebContents(butlerScreenBallWindow, sender);
}

function isButlerBuddyTaskResultSender(sender: WebContents): boolean {
  return (
    windowOwnsWebContents(mainWindow, sender) ||
    windowOwnsWebContents(butlerChatWindow, sender)
  );
}

function getButlerBuddyRuntimeState() {
  const snapshot = butlerBuddyStateCoordinator.getState();
  let inboxPendingCount = 0;
  let inboxLatestTitle: string | undefined;
  try {
    const summary = getButlerInboxSummary();
    inboxPendingCount = summary.pendingCount;
    inboxLatestTitle = summary.latestPendingTitle;
  } catch {
    // Database may not be initialized during early probes.
  }
  return {
    ...snapshot,
    ...(butlerBuddyTask
      ? {
          taskConversationId: butlerBuddyTask.conversationId,
          taskKind: butlerBuddyTask.taskKind,
          taskCount: butlerBuddyTask.taskCount,
          ...(butlerBuddyTask.taskText
            ? { taskText: butlerBuddyTask.taskText }
            : {})
        }
      : {}),
    inboxPendingCount,
    ...(inboxLatestTitle ? { inboxLatestTitle } : {})
  };
}

function broadcastButlerBuddyRuntimeState(): void {
  const snapshot = getButlerBuddyRuntimeState();
  for (const win of [butlerPetWindow, butlerChatWindow]) {
    if (!win || win.isDestroyed()) continue;
    safeSendToWebContents(
      win.webContents,
      "butlerBuddy:runtimeStateChanged",
      snapshot
    );
  }
}

butlerBuddyStateCoordinator.subscribe(broadcastButlerBuddyRuntimeState);

function scheduleButlerBuddySleepBoundary(): void {
  if (butlerBuddySleepBoundaryTimer !== null) {
    clearTimeout(butlerBuddySleepBoundaryTimer);
  }
  butlerBuddySleepBoundaryTimer = setTimeout(() => {
    butlerBuddySleepBoundaryTimer = null;
    butlerBuddyStateCoordinator.refresh();
    scheduleButlerBuddySleepBoundary();
  }, Math.max(1_000, millisecondsUntilNextButlerBuddySleepBoundary()));
}

function companionWebPreferences() {
  return {
    preload: path.join(__dirname, "preload.js"),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false
  };
}

function loadCompanionSurface(
  win: BrowserWindow,
  surface: "butler-pet" | "butler-chat" | "butler-screen-ball"
) {
  if (isDev) {
    const url = new URL(process.env.VITE_DEV_SERVER_URL as string);
    url.searchParams.set("surface", surface);
    void win.loadURL(url.toString());
    return;
  }
  void win.loadFile(path.join(__dirname, "../dist/index.html"), {
    query: { surface }
  });
}

function currentButlerScreenBallDisplay(): ScreenBallDisplaySnapshot | null {
  const pet = butlerPetWindow;
  if (!pet || pet.isDestroyed()) return null;
  return snapshotScreenBallDisplay(screen.getDisplayMatching(pet.getBounds()));
}

function currentButlerScreenBallSessionPayload() {
  if (!butlerScreenBallSession) return null;
  const pet = butlerPetWindow;
  const petBounds = pet && !pet.isDestroyed() ? pet.getBounds() : null;
  const display = butlerScreenBallSession.display;
  return {
    sessionId: butlerScreenBallSession.id,
    display,
    petOrigin: petBounds
      ? {
          x: petBounds.x + petBounds.width / 2 - display.x,
          y: petBounds.y + petBounds.height / 2 - display.y
        }
      : {
          x: display.width / 2,
          y: display.height - 48
        }
  };
}

function sendButlerScreenBallSession(): void {
  const win = butlerScreenBallWindow;
  const payload = currentButlerScreenBallSessionPayload();
  if (!win || win.isDestroyed() || !payload) return;
  safeSendToWebContents(win.webContents, "butlerBuddy:screenBallSession", payload);
}

function setButlerScreenBallMouseCapture(capture: boolean): void {
  const win = butlerScreenBallWindow;
  if (!win || win.isDestroyed()) return;
  if (butlerScreenBallMouseCapture === capture) return;
  butlerScreenBallMouseCapture = capture;
  win.setIgnoreMouseEvents(!capture, { forward: true });
}

function pollButlerScreenBallPointer(): void {
  const win = butlerScreenBallWindow;
  if (!win || win.isDestroyed() || !butlerScreenBallSession) return;
  const point = screen.getCursorScreenPoint();
  const capture = shouldCaptureScreenBallPointer(butlerScreenBallHitRegions, point);
  setButlerScreenBallMouseCapture(capture);
}

function stopButlerScreenBallPointerPolling(): void {
  if (butlerScreenBallPointerTimer !== null) {
    clearInterval(butlerScreenBallPointerTimer);
    butlerScreenBallPointerTimer = null;
  }
}

function startButlerScreenBallPointerPolling(): void {
  stopButlerScreenBallPointerPolling();
  butlerScreenBallPointerTimer = setInterval(
    pollButlerScreenBallPointer,
    1000 / 30
  );
  pollButlerScreenBallPointer();
}

function closeButlerScreenBallWindow(): void {
  stopButlerScreenBallPointerPolling();
  butlerScreenBallHitRegions = [];
  butlerScreenBallMouseCapture = null;
  const win = butlerScreenBallWindow;
  butlerScreenBallWindow = null;
  butlerScreenBallSession = disposeScreenBallSession(butlerScreenBallSession);
  if (win && !win.isDestroyed()) win.close();
}

function restartButlerScreenBallSession(
  display = currentButlerScreenBallDisplay()
): void {
  if (!display || !butlerPetWindow || butlerPetWindow.isDestroyed()) {
    closeButlerScreenBallWindow();
    return;
  }
  butlerScreenBallSessionSequence += 1;
  butlerScreenBallHitRegions = [];
  butlerScreenBallMouseCapture = null;
  butlerScreenBallSession = {
    id: `screen-ball-${Date.now()}-${butlerScreenBallSessionSequence}`,
    display
  };
  const bounds = {
    x: display.x,
    y: display.y,
    width: display.width,
    height: display.height
  };
  const existing = butlerScreenBallWindow;
  if (!existing || existing.isDestroyed()) {
    const win = new BrowserWindow({
      ...bounds,
      type: process.platform === "darwin" ? "panel" : undefined,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      hasShadow: false,
      backgroundColor: "#00000000",
      webPreferences: companionWebPreferences()
    });
    butlerScreenBallWindow = win;
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setIgnoreMouseEvents(true, { forward: true });
    win.on("closed", () => {
      if (butlerScreenBallWindow === win) {
        butlerScreenBallWindow = null;
        butlerScreenBallSession = null;
        stopButlerScreenBallPointerPolling();
      }
    });
    win.webContents.on("render-process-gone", () => {
      if (butlerScreenBallWindow === win) closeButlerScreenBallWindow();
    });
    loadCompanionSurface(win, "butler-screen-ball");
    win.once("ready-to-show", () => {
      if (butlerScreenBallWindow !== win || win.isDestroyed()) return;
      win.showInactive();
      sendButlerScreenBallSession();
    });
  } else {
    existing.setBounds(bounds, false);
    sendButlerScreenBallSession();
  }
  startButlerScreenBallPointerPolling();
}

function startButlerScreenBallGame(): void {
  const preferences = readButlerBuddyPreferences();
  if (!preferences.visible) return;
  restartButlerScreenBallSession();
}

function updateButlerScreenBallDisplayAfterDrag(): void {
  if (!butlerScreenBallSession) return;
  const display = currentButlerScreenBallDisplay();
  if (!display) {
    closeButlerScreenBallWindow();
    return;
  }
  if (displayChangedForScreenBall(butlerScreenBallSession.display, display)) {
    restartButlerScreenBallSession(display);
    return;
  }
  if (!butlerScreenBallWindow || butlerScreenBallWindow.isDestroyed()) return;
  butlerScreenBallWindow.setBounds(
    { x: display.x, y: display.y, width: display.width, height: display.height },
    false
  );
  butlerScreenBallSession = { ...butlerScreenBallSession, display };
  sendButlerScreenBallSession();
}

function initialButlerPetBounds() {
  const workArea = screen.getPrimaryDisplay().workArea;
  return {
    width: BUTLER_PET_SIZE,
    height: BUTLER_PET_SIZE,
    x: workArea.x + workArea.width - BUTLER_PET_SIZE - 18,
    y: workArea.y + Math.round((workArea.height - BUTLER_PET_SIZE) / 2)
  };
}

function syncButlerChatPosition() {
  const pet = butlerPetWindow;
  const chat = butlerChatWindow;
  if (!pet || pet.isDestroyed() || !chat || chat.isDestroyed()) return;

  const chatBounds = chat.getBounds();
  const petBounds = pet.getBounds();
  const workArea = screen.getDisplayMatching(petBounds).workArea;
  let x = petBounds.x - chatBounds.width - BUTLER_WINDOW_GAP;
  if (x < workArea.x + 8) {
    x = petBounds.x + petBounds.width + BUTLER_WINDOW_GAP;
  }
  const idealY = petBounds.y - Math.round((chatBounds.height - petBounds.height) / 2);
  const y = Math.max(
    workArea.y + 8,
    Math.min(idealY, workArea.y + workArea.height - chatBounds.height - 8)
  );
  chat.setPosition(Math.round(x), Math.round(y), false);
}

function hideButlerChat() {
  if (butlerChatWindow && !butlerChatWindow.isDestroyed()) {
    butlerChatWindow.hide();
  }
}

function revealButlerChat(
  chat: BrowserWindow,
  afterReveal?: () => void
): void {
  const reveal = () => {
    if (chat.isDestroyed() || butlerChatWindow !== chat) return;
    syncButlerChatPosition();
    chat.show();
    chat.focus();
    afterReveal?.();
  };
  if (!butlerChatReady) {
    chat.once("ready-to-show", reveal);
    return;
  }
  reveal();
}

// The pet and chat move as a rigid group: dragging either translates both by
// the same delta, preserving whatever offset the user chose.
//
// Both surfaces only signal begin/end (via pointer events in their renderers);
// this poll drives the actual movement so the transparent, non-focusable pet
// window doesn't need to receive pointermove on Windows. The poll moves BOTH
// windows directly, so no `move`-event listener is used — relying on `move`
// events here previously caused the pet to drift away from the chat, because
// on Windows `getBounds()` immediately after `setPosition` can return stale
// bounds and the async move event then double-translated the pet.
let butlerDragCursor: { x: number; y: number } | null = null;
let butlerDragPetOrigin: { x: number; y: number } | null = null;
let butlerDragChatOrigin: { x: number; y: number } | null = null;
let butlerDragTimer: ReturnType<typeof setInterval> | null = null;

function applyButlerPetDrag() {
  if (!butlerDragCursor || !butlerDragPetOrigin) return;
  const pet = butlerPetWindow;
  if (!pet || pet.isDestroyed()) {
    stopButlerPetDrag();
    return;
  }
  const c = screen.getCursorScreenPoint();
  const dx = c.x - butlerDragCursor.x;
  const dy = c.y - butlerDragCursor.y;
  pet.setPosition(butlerDragPetOrigin.x + dx, butlerDragPetOrigin.y + dy);
  const chat = butlerChatWindow;
  if (chat && !chat.isDestroyed() && butlerDragChatOrigin) {
    chat.setPosition(butlerDragChatOrigin.x + dx, butlerDragChatOrigin.y + dy);
  }
}

function startButlerPetDrag() {
  const pet = butlerPetWindow;
  if (!pet || pet.isDestroyed() || butlerDragCursor) return;
  const [px, py] = pet.getPosition();
  butlerDragCursor = screen.getCursorScreenPoint();
  butlerDragPetOrigin = { x: px, y: py };
  const chat = butlerChatWindow;
  if (chat && !chat.isDestroyed()) {
    const [cx, cy] = chat.getPosition();
    butlerDragChatOrigin = { x: cx, y: cy };
  } else {
    butlerDragChatOrigin = null;
  }
  if (butlerDragTimer) clearInterval(butlerDragTimer);
  butlerDragTimer = setInterval(applyButlerPetDrag, 1000 / 60);
}

function stopButlerPetDrag() {
  butlerDragCursor = null;
  butlerDragPetOrigin = null;
  butlerDragChatOrigin = null;
  if (butlerDragTimer) {
    clearInterval(butlerDragTimer);
    butlerDragTimer = null;
  }
  updateButlerScreenBallDisplayAfterDrag();
}

function toggleButlerChat() {
  const existing = butlerChatWindow;
  if (existing && !existing.isDestroyed() && existing.isVisible()) {
    existing.hide();
    return;
  }
  const chat = ensureButlerChatWindow();
  revealButlerChat(chat);
}

function updateButlerShortcutRegistration(
  enabled: boolean,
  shortcut: string
): "shortcutUnavailable" | undefined {
  if (!enabled) {
    if (registeredButlerShortcut) {
      globalShortcut.unregister(registeredButlerShortcut);
      registeredButlerShortcut = null;
    }
    butlerShortcutError = undefined;
    return;
  }

  if (
    registeredButlerShortcut === shortcut &&
    globalShortcut.isRegistered(shortcut)
  ) {
    butlerShortcutError = undefined;
    return;
  }

  try {
    if (!globalShortcut.register(shortcut, toggleButlerChat)) {
      butlerShortcutError = "shortcutUnavailable";
      return butlerShortcutError;
    }
  } catch {
    butlerShortcutError = "shortcutUnavailable";
    return butlerShortcutError;
  }

  if (registeredButlerShortcut && registeredButlerShortcut !== shortcut) {
    globalShortcut.unregister(registeredButlerShortcut);
  }
  registeredButlerShortcut = shortcut;
  butlerShortcutError = undefined;
}

function updateButlerMainWindowShortcutRegistration(
  enabled: boolean,
  shortcut: string
): "shortcutUnavailable" | undefined {
  if (!enabled) {
    if (registeredButlerMainWindowShortcut) {
      globalShortcut.unregister(registeredButlerMainWindowShortcut);
      registeredButlerMainWindowShortcut = null;
    }
    butlerMainWindowShortcutError = undefined;
    return;
  }

  if (
    registeredButlerMainWindowShortcut === shortcut &&
    globalShortcut.isRegistered(shortcut)
  ) {
    butlerMainWindowShortcutError = undefined;
    return;
  }

  try {
    if (!globalShortcut.register(shortcut, revealMainWindow)) {
      butlerMainWindowShortcutError = "shortcutUnavailable";
      return butlerMainWindowShortcutError;
    }
  } catch {
    butlerMainWindowShortcutError = "shortcutUnavailable";
    return butlerMainWindowShortcutError;
  }

  if (
    registeredButlerMainWindowShortcut &&
    registeredButlerMainWindowShortcut !== shortcut
  ) {
    globalShortcut.unregister(registeredButlerMainWindowShortcut);
  }
  registeredButlerMainWindowShortcut = shortcut;
  butlerMainWindowShortcutError = undefined;
}

function applyButlerBuddyVisibility(visible: boolean) {
  if (visible) {
    const pet = butlerPetWindow;
    if (pet && !pet.isDestroyed()) pet.showInactive();
    else createButlerPetWindow();
    return;
  }
  closeButlerBuddyWindows();
}

function updateButlerBuddyPreferences(
  input: Partial<
    Pick<
      ButlerBuddyPreferences,
      | "visible"
      | "shortcutEnabled"
      | "shortcut"
      | "mainWindowShortcutEnabled"
      | "mainWindowShortcut"
    >
  >
): ButlerBuddyPreferences {
  const current = readButlerBuddyPreferences();
  const nextVisible = input.visible ?? current.visible;
  const nextEnabled = input.shortcutEnabled ?? current.shortcutEnabled;
  const nextShortcut = input.shortcut?.trim() || current.shortcut;
  const shortcutChanged =
    nextEnabled !== current.shortcutEnabled || nextShortcut !== current.shortcut;

  const nextMainWindowEnabled =
    input.mainWindowShortcutEnabled ?? current.mainWindowShortcutEnabled;
  const nextMainWindowShortcut =
    input.mainWindowShortcut?.trim() || current.mainWindowShortcut;
  const mainWindowShortcutChanged =
    nextMainWindowEnabled !== current.mainWindowShortcutEnabled ||
    nextMainWindowShortcut !== current.mainWindowShortcut;

  if (shortcutChanged) {
    const error = updateButlerShortcutRegistration(nextEnabled, nextShortcut);
    setSetting(BUTLER_SHORTCUT_ENABLED_SETTING, String(nextEnabled));
    setSetting(BUTLER_SHORTCUT_SETTING, nextShortcut);
    if (error) return { ...readButlerBuddyPreferences(), error };
  }

  if (mainWindowShortcutChanged) {
    const error = updateButlerMainWindowShortcutRegistration(
      nextMainWindowEnabled,
      nextMainWindowShortcut
    );
    setSetting(
      BUTLER_MAIN_WINDOW_SHORTCUT_ENABLED_SETTING,
      String(nextMainWindowEnabled)
    );
    setSetting(
      BUTLER_MAIN_WINDOW_SHORTCUT_SETTING,
      nextMainWindowShortcut
    );
    if (error) {
      return { ...readButlerBuddyPreferences(), mainWindowShortcutError: error };
    }
  }

  if (nextVisible !== current.visible) {
    setSetting(BUTLER_VISIBLE_SETTING, String(nextVisible));
    applyButlerBuddyVisibility(nextVisible);
  }

  const result = readButlerBuddyPreferences();
  // Push the new preferences to the main window so the settings toggle stays
  // in sync when the change originated from the main process (e.g. the pet's
  // right-click "关闭宠物" menu). Renderer-initiated updates already reflect
  // the IPC return value; this broadcast is idempotent for them.
  broadcastButlerBuddyPreferences(
    [mainWindow, butlerPetWindow, butlerChatWindow],
    result,
    safeSendToWebContents
  );
  return result;
}

function closeButlerBuddyWindows() {
  closeButlerScreenBallWindow();
  const chat = butlerChatWindow;
  const pet = butlerPetWindow;
  butlerChatWindow = null;
  butlerChatReady = false;
  butlerPetWindow = null;
  if (chat && !chat.isDestroyed()) chat.destroy();
  if (pet && !pet.isDestroyed()) pet.destroy();
}

function ensureButlerChatWindow(): BrowserWindow {
  if (butlerChatWindow && !butlerChatWindow.isDestroyed()) {
    return butlerChatWindow;
  }
  const chat = new BrowserWindow({
    width: BUTLER_CHAT_WIDTH,
    height: BUTLER_CHAT_HEIGHT,
    minWidth: 320,
    minHeight: 400,
    type: process.platform === "darwin" ? "panel" : undefined,
    show: false,
    frame: false,
    transparent: true,
    resizable: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    webPreferences: companionWebPreferences()
  });
  butlerChatWindow = chat;
  butlerChatReady = false;
  chat.setAlwaysOnTop(true, "floating");
  chat.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  chat.once("ready-to-show", () => {
    if (butlerChatWindow === chat) butlerChatReady = true;
  });
  chat.on("closed", () => {
    if (butlerChatWindow !== chat) return;
    butlerChatWindow = null;
    butlerChatReady = false;
  });
  loadCompanionSurface(chat, "butler-chat");
  if (isDev) {
    // Detached DevTools so the companion renderer can be inspected when
    // debugging the floating chat (stream/done delivery, store state, etc.).
    chat.webContents.once("dom-ready", () => {
      if (!chat.isDestroyed()) chat.webContents.openDevTools({ mode: "detach" });
    });
  }
  return chat;
}

function createButlerPetWindow(): BrowserWindow {
  if (butlerPetWindow && !butlerPetWindow.isDestroyed()) {
    return butlerPetWindow;
  }
  const pet = new BrowserWindow({
    ...initialButlerPetBounds(),
    type: process.platform === "darwin" ? "panel" : undefined,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: false,
    backgroundColor: "#00000000",
    webPreferences: companionWebPreferences()
  });
  butlerPetWindow = pet;
  pet.setAlwaysOnTop(true, "floating");
  pet.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  pet.on("closed", () => {
    if (butlerPetWindow !== pet) return;
    closeButlerScreenBallWindow();
    hideButlerChat();
    butlerPetWindow = null;
  });
  pet.once("ready-to-show", () => {
    if (!pet.isDestroyed() && readButlerBuddyPreferences().visible) {
      pet.showInactive();
    }
  });
  loadCompanionSurface(pet, "butler-pet");
  return pet;
}

function showButlerContextMenu() {
  const screenBallActive = Boolean(butlerScreenBallSession);
  const prefs = readButlerBuddyPreferences();
  const menu = Menu.buildFromTemplate([
    {
      label: "显示主窗口",
      accelerator:
        prefs.mainWindowShortcutEnabled && prefs.mainWindowShortcutRegistered
          ? prefs.mainWindowShortcut
          : undefined,
      click: () => {
        revealMainWindow();
      }
    },
    { type: "separator" },
    {
      label: "新会话",
      click: () => {
        const chat = ensureButlerChatWindow();
        if (!chat.isVisible()) {
          revealButlerChat(chat, () => {
            safeSendToWebContents(
              chat.webContents,
              "butlerBuddy:newConversation",
              undefined
            );
          });
          return;
        }
        safeSendToWebContents(
          chat.webContents,
          "butlerBuddy:newConversation",
          undefined
        );
      }
    },
    { type: "separator" },
    {
      label: screenBallActive ? "结束游戏" : "和buddy一起玩",
      click: () =>
        screenBallActive
          ? closeButlerScreenBallWindow()
          : startButlerScreenBallGame()
    },
    { type: "separator" },
    {
      label: "今日战报…",
      click: () => {
        hideButlerChat();
        revealMainWindow();
        const win = mainWindow;
        if (!win || win.isDestroyed()) return;
        safeSendToWebContents(win.webContents, "window:open-task-receipt", undefined);
      }
    },
    { type: "separator" },
    {
      label: "关闭宠物",
      click: () => updateButlerBuddyPreferences({ visible: false })
    },
    { type: "separator" },
    {
      label: "浮窗与快捷键设置…",
      click: () => {
        const win = mainWindow;
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        safeSendToWebContents(win.webContents, "freebuddy://open-settings", {
          tab: "general"
        });
      }
    }
  ]);
  menu.popup({ window: butlerPetWindow ?? undefined });
}

function registerButlerBuddyWindowIpc() {
  ipcMain.on("butlerBuddy:toggleChat", toggleButlerChat);
  ipcMain.on("butlerBuddy:hideChat", hideButlerChat);
  ipcMain.on("butlerBuddy:beginDrag", startButlerPetDrag);
  ipcMain.on("butlerBuddy:endDrag", stopButlerPetDrag);
  ipcMain.on("butlerBuddy:openMenu", showButlerContextMenu);
  ipcMain.on("butlerBuddy:startScreenBall", (event) => {
    if (
      !isButlerBuddyWindowSender(event.sender) &&
      !isButlerScreenBallWindowSender(event.sender)
    ) {
      return;
    }
    startButlerScreenBallGame();
  });
  ipcMain.on("butlerBuddy:stopScreenBall", (event) => {
    if (
      !isButlerBuddyWindowSender(event.sender) &&
      !isButlerScreenBallWindowSender(event.sender)
    ) {
      return;
    }
    closeButlerScreenBallWindow();
  });
  ipcMain.handle("butlerBuddy:getScreenBallSession", (event) => {
    if (!isButlerScreenBallWindowSender(event.sender)) return null;
    return currentButlerScreenBallSessionPayload();
  });
  ipcMain.on(
    "butlerBuddy:screenBallHitRegions",
    (event, regions: unknown) => {
      if (!isButlerScreenBallWindowSender(event.sender)) return;
      if (!Array.isArray(regions)) return;
      butlerScreenBallHitRegions = regions
        .slice(0, 8)
        .filter((region): region is ScreenBallHitRegion => {
          if (!region || typeof region !== "object") return false;
          const value = region as Partial<ScreenBallHitRegion>;
          return (
            typeof value.id === "string" &&
            typeof value.x === "number" &&
            typeof value.y === "number" &&
            typeof value.width === "number" &&
            typeof value.height === "number" &&
            (value.kind === "ball" || value.kind === "control") &&
            Number.isFinite(value.x) &&
            Number.isFinite(value.y) &&
            Number.isFinite(value.width) &&
            Number.isFinite(value.height)
          );
        });
      pollButlerScreenBallPointer();
    }
  );
  ipcMain.on(
    "butlerBuddy:screenBallPointer",
    (event, point: { x?: unknown; y?: unknown }) => {
      if (!isButlerScreenBallWindowSender(event.sender)) return;
      if (
        typeof point?.x !== "number" ||
        typeof point.y !== "number" ||
        !Number.isFinite(point.x) ||
        !Number.isFinite(point.y)
      ) {
        return;
      }
      setButlerScreenBallMouseCapture(
        shouldCaptureScreenBallPointer(butlerScreenBallHitRegions, {
          x: point.x,
          y: point.y
        })
      );
    }
  );
  ipcMain.on(
    "butlerBuddy:screenBallHit",
    (event, payload: { sessionId?: unknown; ballId?: unknown }) => {
      if (!isButlerScreenBallWindowSender(event.sender)) return;
      if (
        typeof payload?.sessionId !== "string" ||
        typeof payload.ballId !== "string" ||
        !isCurrentScreenBallSession(butlerScreenBallSession, payload.sessionId)
      ) {
        return;
      }
      safeSendToWebContents(
        butlerScreenBallWindow?.webContents,
        "butlerBuddy:screenBallHitAccepted",
        { sessionId: payload.sessionId, ballId: payload.ballId }
      );
    }
  );
  ipcMain.on("butlerBuddy:screenBallClose", (event, sessionId: unknown) => {
    if (!isButlerScreenBallWindowSender(event.sender)) return;
    if (
      typeof sessionId === "string" &&
      isCurrentScreenBallSession(butlerScreenBallSession, sessionId)
    ) {
      closeButlerScreenBallWindow();
    }
  });
  ipcMain.on("butlerBuddy:openCurrentTask", (event) => {
    if (!isButlerBuddyWindowSender(event.sender)) return;
    const conversationId = butlerBuddyTask?.conversationId;
    if (!conversationId) return;
    hideButlerChat();
    revealMainWindow();
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    safeSendToWebContents(
      win.webContents,
      "window:open-conversation",
      conversationId
    );
  });
  ipcMain.on("butlerBuddy:openInbox", (event) => {
    if (!isButlerBuddyWindowSender(event.sender)) return;
    const chat = ensureButlerChatWindow();
    revealButlerChat(chat, () => {
      safeSendToWebContents(chat.webContents, "butlerBuddy:openPanel", "inbox");
    });
  });
  ipcMain.on(
    "butlerBuddy:openConversationInMain",
    (event, conversationId: unknown) => {
      if (!isButlerBuddyWindowSender(event.sender)) return;
      if (typeof conversationId !== "string" || !conversationId.trim()) return;
      hideButlerChat();
      revealMainWindow();
      const win = mainWindow;
      if (!win || win.isDestroyed()) return;
      safeSendToWebContents(
        win.webContents,
        "window:open-conversation",
        conversationId.trim()
      );
    }
  );
  registerHandler(
    "docStudio:openConversationInMain",
    (event, conversationId: unknown, options?: { embed?: boolean }) => {
      if (!isDocStudioWindowSender(event.sender)) return false;
      if (typeof conversationId !== "string" || !conversationId) return false;
      revealMainWindow();
      const win = mainWindow;
      if (!win || win.isDestroyed()) return false;
      if (options?.embed) {
        // Record the dock in the main process before the renderer reacts, so
        // every open-conversation route (including the store's own
        // doc-studio redirect) already sees the conversation as embedded.
        addDocStudioEmbeddedConversation(conversationId);
      }
      safeSendToWebContents(
        win.webContents,
        "window:open-conversation",
        options?.embed ? { conversationId, embed: true } : conversationId
      );
      return true;
    }
  );
  const applyMainWindowPresenceOutputs = () => {
    const presence = getMainWindowPresence();
    const previousState = butlerBuddyStateCoordinator.getState();
    const resolvedTask = presence
      ? resolveButlerBuddyTaskPresence(presence)
      : null;
    const nextTask = resolvedTask
      ? {
          conversationId: resolvedTask.conversationId,
          taskText: normalizeButlerBuddyTaskText(resolvedTask.taskText),
          taskKind: resolvedTask.taskKind,
          taskCount: resolvedTask.taskCount
        }
      : null;
    const taskChanged =
      butlerBuddyTask?.conversationId !== nextTask?.conversationId ||
      butlerBuddyTask?.taskText !== nextTask?.taskText ||
      butlerBuddyTask?.taskKind !== nextTask?.taskKind ||
      butlerBuddyTask?.taskCount !== nextTask?.taskCount;
    butlerBuddyTask = nextTask;
    butlerBuddyStateCoordinator.setStreaming(
      Boolean(presence?.runningTasks.length)
    );
    if (
      taskChanged &&
      previousState === butlerBuddyStateCoordinator.getState()
    ) {
      broadcastButlerBuddyRuntimeState();
    }
    applyUnreadBadge(presence?.unreadCount ?? 0);
  };
  bindConversationReadNotifier(() => {
    applyMainWindowPresenceOutputs();
  });
  ipcMain.on("freebuddy:uiPresence", (event, payload) => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    if (setMainWindowPresence(payload)) {
      applyMainWindowPresenceOutputs();
    }
  });
  ipcMain.on("freebuddy:themeBroadcast", (event, theme) => {
    if (theme !== "system" && theme !== "light" && theme !== "dark") return;
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win.webContents === event.sender) continue;
      safeSendToWebContents(win.webContents, "freebuddy://appearance-changed", {
        theme
      });
    }
  });
  ipcMain.handle("butlerBuddy:getPreferences", () =>
    readButlerBuddyPreferences()
  );
  ipcMain.handle("butlerBuddy:getRuntimeState", (event) => {
    if (!isButlerBuddyWindowSender(event.sender)) return undefined;
    return getButlerBuddyRuntimeState();
  });
  ipcMain.on("butlerBuddy:reportTaskResult", (event, result: unknown) => {
    if (!isButlerBuddyTaskResultSender(event.sender)) return;
    butlerBuddyStateCoordinator.reportTaskResult(result);
  });
  ipcMain.handle(
    "butlerBuddy:updatePreferences",
    (
      _event,
      input: Partial<
        Pick<
          ButlerBuddyPreferences,
          | "visible"
          | "shortcutEnabled"
          | "shortcut"
          | "mainWindowShortcutEnabled"
          | "mainWindowShortcut"
        >
      >
    ) => updateButlerBuddyPreferences(input)
  );
}

function windowChromeOptions() {
  return process.platform === "darwin"
    ? {
        titleBarStyle: "hiddenInset" as const,
        trafficLightPosition: { x: 14, y: 14 }
      }
    : {};
}

const voiceShortcut = "CommandOrControl+Shift+Y";
let voiceShortcutRegistered = false;
function setVoiceShortcut(enabled: boolean): boolean {
  if (enabled === voiceShortcutRegistered) return true;
  if (!enabled) {
    globalShortcut.unregister(voiceShortcut);
    voiceShortcutRegistered = false;
    return true;
  }
  try {
    voiceShortcutRegistered = globalShortcut.register(voiceShortcut, () => {
      revealMainWindow();
      const win = mainWindow;
      if (!win || win.isDestroyed()) return;
      const send = () => {
        if (!win.isDestroyed()) safeSendToWebContents(win.webContents, "speech:toggleDictation", undefined);
      };
      if (win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", send);
      else send();
    });
  } catch {
    return false;
  }
  return voiceShortcutRegistered;
}

function revealMainWindow() {
  const win = mainWindow;
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.moveTop();
  win.focus();
  app.focus({ steal: true });
  try {
    win.setAlwaysOnTop(true);
    win.setAlwaysOnTop(false);
  } catch {}
}

let appServicesShutdownPromise: Promise<void> | null = null;
let appShutdownStarted = false;
let readOnlyRemoteDevelopmentService: ReturnType<typeof startReadOnlyRemoteDevelopment>;
let devDesktopRemoteDevelopmentService: ReturnType<typeof startDevDesktopRemoteDevelopment>;
const cloudRemoteControl = new CloudRemoteControl();
const DEV_DESKTOP_CLOUD_REMOTE_STATUS: CloudRemoteStatus = {
  enabled: false,
  endpoint: "",
  displayName: "",
  hostId: null,
  pendingPairingId: null,
  state: "disabled",
  recovery: "none",
  preventSleep: false,
  sleepBlockerActive: false,
  ownerProfile: null
};

function assertCloudRemoteSettingsAvailable(): void {
  if (appShutdownStarted) {
    throw new Error("Cloud remote settings are unavailable while the application is shutting down");
  }
  if (!isCloudRemoteActionAllowed({ devDesktopRemoteEnabled, appShutdownStarted })) {
    throw new Error("Cloud pairing settings are unavailable in local DEV desktop mode");
  }
}

function registerCloudRemoteIpc(): void {
  const requireDesktopWindow = (event: IpcMainInvokeEvent) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
        event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error("Cloud remote settings require the desktop owner window");
    }
  };
  const accountSessionKey = devAccountConfiguration ? ACCOUNT_DEV_SESSION_KEY : ACCOUNT_SESSION_KEY;
  const hostCredentialStore = new SettingsCredentialStore();
  const account = new DesktopAccount({
    storage: safeStorage,
    read: () => getSetting(accountSessionKey),
    write: value => setSetting(accountSessionKey, value),
    fetch,
    ...(devAccountConfiguration
      ? { dev: devAccountConfiguration }
      : {
          hostBridge: {
            pairedHostId: () => {
              if (appShutdownStarted || !isCloudRemoteSettingsAvailable(devDesktopRemoteEnabled)) return null;
              const status = cloudRemoteControl.status();
              if (
                !status.hostId ||
                !isOfficialCloudRelayEndpoint(status.endpoint) ||
                ["unpaired", "pairing", "revoked", "auth_failed", "protocol_incompatible"].includes(status.state)
              ) {
                return null;
              }
              return status.state === "online" || Boolean(status.ownerUid) || Boolean(status.ownerProfile)
                ? status.hostId
                : null;
            },
            signHostSessionRequest: () => {
              const record = hostCredentialStore.load();
              return record ? signHostAccountSessionRequest(safeStorage, record) : null;
            },
            readOptOutHostId: () => getSetting(ACCOUNT_HOST_SIGNIN_OPTOUT_KEY) || null,
            writeOptOutHostId: hostId => setSetting(ACCOUNT_HOST_SIGNIN_OPTOUT_KEY, hostId)
          }
        })
  });
  registerHandler("account:im", (event, action: unknown, payload: unknown) => {
    requireDesktopWindow(event);
    if (appShutdownStarted) throw new Error("Account unavailable during shutdown");
    return account.im(action, payload);
  });
  registerHandler("account:devConfirm", (event, persona?: unknown) => {
    requireDesktopWindow(event);
    if (appShutdownStarted) throw new Error("Account unavailable during shutdown");
    if (app.isPackaged || !devAccountConfiguration) throw new Error("Local dev sign-in is unavailable");
    return account.devConfirm(persona);
  });
  for (const action of ["current", "start", "poll", "cancel", "logout", "signInFromPairedHost"] as const) {
    registerHandler(`account:${action}`, event => {
      requireDesktopWindow(event);
      if (appShutdownStarted) throw new Error("Account unavailable during shutdown");
      return account[action]();
    });
  }

  registerHandler("cloudRemote:status", event => {
    requireDesktopWindow(event);
    if (appShutdownStarted || !isCloudRemoteSettingsAvailable(devDesktopRemoteEnabled)) {
      return { ...DEV_DESKTOP_CLOUD_REMOTE_STATUS };
    }
    return cloudRemoteControl.status();
  });
  registerHandler("cloudRemote:startPairing", (event, input: unknown) => {
    requireDesktopWindow(event);
    assertCloudRemoteSettingsAvailable();
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid pairing input");
    const { endpoint, displayName } = input as Record<string, unknown>;
    if (typeof endpoint !== "string" || typeof displayName !== "string") throw new Error("Invalid pairing input");
    return cloudRemoteControl.startPairing(endpoint, displayName);
  });
  registerHandler("cloudRemote:cancelPairing", event => {
    requireDesktopWindow(event);
    assertCloudRemoteSettingsAvailable();
    return cloudRemoteControl.cancelPendingPairing();
  });
  registerHandler("cloudRemote:clearLocalCredentials", async event => {
    requireDesktopWindow(event);
    assertCloudRemoteSettingsAvailable();
    return (await cloudRemoteControl.clearLocalCredentials()).status;
  });
  registerHandler("cloudRemote:connect", (event, input?: unknown) => {
    requireDesktopWindow(event);
    assertCloudRemoteSettingsAvailable();
    let displayName: string | undefined;
    if (input !== undefined) {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new Error("Invalid connect input");
      }
      const rawName = (input as Record<string, unknown>).displayName;
      if (rawName !== undefined) {
        if (typeof rawName !== "string") {
          throw new Error("Invalid desktop display name");
        }
        displayName = rawName;
      }
    }
    const { user } = ensureOwnerUser();
    applyOwnerBackfill(user.id);
    return cloudRemoteControl.connect(displayName !== undefined ? { displayName } : undefined);
  });
  registerHandler("cloudRemote:disconnect", event => {
    requireDesktopWindow(event);
    assertCloudRemoteSettingsAvailable();
    return cloudRemoteControl.disconnect();
  });
  registerHandler("cloudRemote:setPreventSleep", (event, input: unknown) => {
    requireDesktopWindow(event);
    assertCloudRemoteSettingsAvailable();
    if (typeof input !== "boolean") throw new Error("Invalid prevent-sleep preference");
    return cloudRemoteControl.setPreventSleep(input);
  });
}

function shutdownAppServices(): Promise<void> {
  if (!appServicesShutdownPromise) {
    appShutdownStarted = true;
    appServicesShutdownPromise = (async () => {
      readOnlyRemoteDevelopmentService?.disable();
      readOnlyRemoteDevelopmentService = undefined;
      devDesktopRemoteDevelopmentService?.disable();
      devDesktopRemoteDevelopmentService = undefined;
      cloudRemoteControl.shutdown();
      if (!telemetryShutdownStarted) {
        telemetryShutdownStarted = true;
        await shutdownTelemetry().catch(() => {});
      }
      try {
        shutdownConversationDigest();
      } catch {
        /* digest scheduler may not have started */
      }
      try {
        shutdownDailyWorkBrief();
      } catch {
        /* daily brief scheduler may not have started */
      }
      try {
        stopButlerInboxResponder();
      } catch {
        /* inbox responder may not have started */
      }
      try {
        await shutdownCliProcesses();
      } catch {
        /* agent runtime may not have started */
      } finally {
        stopSnapshotProcess();
      }
      try {
        const { shutdownRuntimeProcesses } = await import("./runtime/runtimeIpc.js");
        await shutdownRuntimeProcesses();
      } catch {
        /* runtime manager may not have started */
      }
      try {
        const { shutdownMcpOAuth } = await import("./cli/mcpOAuth.js");
        await shutdownMcpOAuth();
      } catch {
        /* OAuth may not have been initialized. */
      }
      try {
        const { stopOfficeEngine } = await import("./officeEngine.js");
        stopOfficeEngine();
      } catch {
        /* office engine may not have started */
      }
    })();
  }
  return appServicesShutdownPromise;
}

function quitApp() {
  isQuittingApp = true;
  app.quit();
}

function applyUnreadBadge(count: number) {
  // setBadgeCount is supported on macOS (Dock badge) and Linux (Unity launcher);
  // it is unsupported on Windows, so guard it. On Windows the unread count is
  // still surfaced via the tray tooltip and context-menu label.
  if (process.platform !== "win32") {
    app.setBadgeCount(count);
  }
  trayController?.setUnreadCount(count);
}

function createTrayForApp() {
  trayController = createAppTray({
    getMainWindow: () => mainWindow,
    getIcon: () => loadAppIcon(),
    getTrayIcon: () => loadTrayIcon(),
    isPetVisible: () => readButlerBuddyPreferences().visible,
    getUnreadCount: () => getMainWindowPresence()?.unreadCount ?? 0,
    onNewConversation: () => {
      const win = mainWindow;
      if (!win || win.isDestroyed()) return;
      safeSendToWebContents(win.webContents, "window:new-conversation", undefined);
    },
    onTogglePet: () => {
      const next = !readButlerBuddyPreferences().visible;
      updateButlerBuddyPreferences({ visible: next });
      trayController?.refresh();
    },
    onQuit: () => quitApp()
  });
}

function createWindow() {
  const appIcon = loadAppIcon();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    title: app.isPackaged ? APP_NAME : `${APP_NAME} [DEV]`,
    ...(appIcon ? { icon: appIcon } : {}),
    ...windowChromeOptions(),
    backgroundColor: "#0b1329",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.on("close", (event) => {
    if (isQuittingApp) {
      return;
    }
    const win = mainWindow;
    if (!win || win.isDestroyed()) {
      return;
    }
    event.preventDefault();
    win.hide();
  });

  mainWindow.on("closed", () => {
    mcpImportListenerReady = false;
    mainWindow = null;
    clearMainWindowPresence();
    butlerBuddyTask = null;
    butlerBuddyStateCoordinator.setStreaming(false);
    closeButlerBuddyWindows();
  });

  mainWindow.webContents.on("did-start-loading", () => {
    mcpImportListenerReady = false;
  });

  // Allow-list the main window's own webContents for DocStudio IPC (the
  // embedded doc viewer). Sibling WebContentsViews stay excluded.
  const mainDocStudioWebContentsId = mainWindow.webContents.id;
  registerDocStudioMainWindow(mainDocStudioWebContentsId);
  mainWindow.webContents.once("destroyed", () =>
    unregisterDocStudioMainWindow(mainDocStudioWebContentsId));

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    logMain().error("crash", "render process gone", {
      reason: details.reason,
      exitCode: details.exitCode,
      processes: rendererProcessMetrics()
    });
    const crashedWindow = mainWindow;
    if (crashedWindow) recoverMainRenderer(crashedWindow, details.reason);
  });
  logMain().info("window", "main window created");

  initApplicationMenu();
  setupContextMenu(mainWindow, isDev);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("freebuddy-file://")) {
      try {
        const filePath = resolveAttachmentFilePath(url);
        if (mainWindow && !mainWindow.isDestroyed()) {
          safeSendToWebContents(mainWindow.webContents, "window:bridge", {
            action: "navigate",
            params: { to: filePath }
          });
        }
      } catch {
        // ignore invalid attachment url
      }
      return { action: "deny" };
    }
    if (url.startsWith("file://")) {
      try {
        const filePath = fileURLToPath(url);
        if (mainWindow && !mainWindow.isDestroyed()) {
          safeSendToWebContents(mainWindow.webContents, "window:bridge", {
            action: "navigate",
            params: { to: filePath }
          });
        }
      } catch {
        // ignore invalid file url
      }
      return { action: "deny" };
    }
    if (url.startsWith("freebuddy-browser://")) {
      try {
        const { root, rel } = parseBrowserUrl(url);
        const filePath = path.resolve(root, rel);
        if (mainWindow && !mainWindow.isDestroyed()) {
          safeSendToWebContents(mainWindow.webContents, "window:bridge", {
            action: "navigate",
            params: { to: filePath }
          });
        }
      } catch {
        // ignore invalid browser url
      }
      return { action: "deny" };
    }
    void shell.openExternal(url);
    return { action: "deny" };
  });

  const sendChromeVisible = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    safeSendToWebContents(
      mainWindow.webContents,
      "window:chrome",
      !mainWindow.isFullScreen()
    );
  };
  mainWindow.on("enter-full-screen", sendChromeVisible);
  mainWindow.on("leave-full-screen", sendChromeVisible);
  mainWindow.on("maximize", sendChromeVisible);
  mainWindow.on("unmaximize", sendChromeVisible);

  mainWindow.on("focus", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.flashFrame(false);
    }
  });

  // With titleBarStyle: "hiddenInset", macOS' default Esc-to-leave-fullscreen
  // shortcut has no menu item to bind to. Restore it manually.
  mainWindow.webContents.on("before-input-event", (_event, input) => {
    if (
      input.type === "keyDown" &&
      input.key === "Escape" &&
      !input.alt &&
      !input.control &&
      !input.meta &&
      !input.shift &&
      mainWindow?.isFullScreen()
    ) {
      // The board handles Escape in the renderer so an open menu or dialog
      // closes first. Other views keep the existing native shortcut.
      if (getMainWindowPresence()?.workspaceView !== "conversationBoard") {
        void setWindowFullscreen(mainWindow, false);
      }
    }
  });

  mainWindow.webContents.on("did-finish-load", () => {
    if (pendingExternalShare && mainWindow && !mainWindow.isDestroyed()) {
      safeSendToWebContents(mainWindow.webContents, "freebuddy://external-share", pendingExternalShare);
      pendingExternalShare = null;
    }
    if (pendingShellOpen && mainWindow && !mainWindow.isDestroyed()) {
      safeSendToWebContents(mainWindow.webContents, "freebuddy://shell-open", pendingShellOpen);
      pendingShellOpen = null;
    }
  });

  if (isDev) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL as string);
    mainWindow.webContents.openDevTools({ mode: "detach" });
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  if (readButlerBuddyPreferences().visible) {
    createButlerPetWindow();
  }
}

type TaskNotificationPayload = {
  kind: "success" | "failure";
  title: string;
  body?: string;
  conversationId?: string;
};

type SaveReceiptImagePayload = {
  dataUrl: string;
  suggestedName?: string;
};

function registerTaskNotificationIpc(): void {
  ipcMain.handle("window:consume-pending-mcp-import", (event) => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return null;
    mcpImportListenerReady = true;
    const next = pendingMcpImport;
    pendingMcpImport = null;
    return next;
  });
  ipcMain.handle("window:get-fullscreen", (event) => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
    return getWindowFullscreenState(win);
  });
  ipcMain.handle("window:set-fullscreen", (event, fullscreen: unknown) => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || typeof fullscreen !== "boolean") return false;
    return setWindowFullscreen(win, fullscreen);
  });
  ipcMain.handle(
    "window:save-image",
    async (event, payload: SaveReceiptImagePayload) => {
      const win = mainWindow;
      if (
        !win ||
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        !payload ||
        typeof payload.dataUrl !== "string" ||
        !payload.dataUrl.startsWith("data:image/png;base64,") ||
        payload.dataUrl.length > 12_000_000
      ) {
        throw new Error("Invalid receipt image");
      }
      const image = nativeImage.createFromDataURL(payload.dataUrl);
      if (image.isEmpty()) throw new Error("Receipt image is empty");
      const suggested =
        typeof payload.suggestedName === "string"
          ? path.basename(payload.suggestedName).replace(/[^\w.\-\u4e00-\u9fff]+/g, "-")
          : "FreeBuddy-task-receipt.png";
      const fileName = suggested.toLowerCase().endsWith(".png")
        ? suggested
        : `${suggested}.png`;
      const result = await dialog.showSaveDialog(win, {
        title: "保存今日任务收据",
        defaultPath: path.join(app.getPath("pictures"), fileName),
        filters: [{ name: "PNG Image", extensions: ["png"] }]
      });
      if (result.canceled || !result.filePath) return {};
      await fs.promises.writeFile(result.filePath, image.toPNG());
      return { path: result.filePath };
    }
  );
  ipcMain.handle("window:notify", (_event, payload: TaskNotificationPayload) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;

    if (process.platform === "win32") {
      win.flashFrame(true);
    }
    if (process.platform === "darwin" && app.dock) {
      app.dock.bounce("informational");
    }

    try {
      const notification = new Notification({
        title: payload.title,
        body: payload.body ?? "",
        silent: true,
        icon: loadAppIcon()
      });
      notification.on("click", () => {
        if (!win || win.isDestroyed()) return;
        try {
          // Restore from minimized/occluded state and raise to the foreground.
          // On Windows the notification click grants a brief SetForegroundWindow
          // permission to the app; claim it synchronously before focus() loses it.
          if (win.isMinimized()) win.restore();
          win.show();
          win.moveTop();
          win.focus();
          if (process.platform === "win32") win.flashFrame(false);
          logMain().info("window", "notification clicked", {
            visible: win.isVisible(),
            minimized: win.isMinimized(),
            focused: win.isFocused(),
            conversationId: payload.conversationId
          });
          if (payload.conversationId) {
            safeSendToWebContents(
              win.webContents,
              "window:open-conversation",
              payload.conversationId
            );
          }
        } catch (err) {
          logMain().error("window", "notification click handler failed", {
            message: (err as Error)?.message
          });
        }
      });
      notification.on("failed", (_e, error) => {
        logMain().error("window", "notification failed", { message: error });
      });
      notification.show();
    } catch {
      // Notifications are best-effort; ignore failures.
    }
  });
}

app.on("child-process-gone", (_event, details) => {
  logMain().error("crash", "child process gone", {
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode,
    name: details.name,
    serviceName: details.serviceName
  });
});

/**
 * Surfaces a rejected startup step instead of leaving a windowless process
 * running. Without this, a synchronous throw in `bootstrap()` (e.g. `getDb()`
 * failing to load its native module) rejects the `whenReady()` chain, skips
 * `createWindow()`, and the only trace is the JSONL debug log.
 */
function reportStartupFailure(error: unknown): void {
  logMain().error("crash", "startup failed", {
    stage: "whenReady",
    error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    stack: error instanceof Error ? error.stack?.slice(0, 4000) : undefined
  });

  const report = formatStartupFailure({
    stage: "whenReady",
    error,
    appName: APP_NAME,
    locale: app.getLocale()
  });

  console.error(`[FreeBuddy] startup failed — ${report.summary}`);

  try {
    // Do not attach this to a BrowserWindow: the failure may be exactly that
    // no window exists yet. `showErrorBox` is a native modal and works before
    // the first window is created.
    dialog.showErrorBox(report.title, `${report.message}\n\n${report.detail}`);
  } catch (dialogError) {
    console.error("[FreeBuddy] failed to show startup error box", dialogError);
  }
  process.exitCode = 1;
}

function isTrustedFreebuddyAppOrigin(originOrUrl: string | undefined, webContents?: WebContents | null): boolean {
  const candidate = (originOrUrl || webContents?.getURL() || "").trim();
  if (!candidate) return false;
  if (candidate === "file://" || candidate.startsWith("file://")) {
    return true;
  }
  const devUrl = process.env.VITE_DEV_SERVER_URL?.trim();
  if (isDev && devUrl) {
    try {
      return new URL(candidate).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  return false;
}

function configureDefaultSessionPermissions(): void {
  const defaultSes = session.defaultSession;
  if (!defaultSes) return;

  defaultSes.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (!isTrustedFreebuddyAppOrigin(requestingOrigin, webContents)) {
      return false;
    }
    if (permission === "media") {
      return details.mediaType === "audio";
    }
    return permission === "clipboard-read" || permission === "clipboard-sanitized-write" || permission === "notifications";
  });

  defaultSes.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingOrigin = (details as { requestingUrl?: string; securityOrigin?: string } | undefined)?.securityOrigin
      ?? (details as { requestingUrl?: string } | undefined)?.requestingUrl
      ?? webContents?.getURL();

    if (!isTrustedFreebuddyAppOrigin(requestingOrigin, webContents)) {
      callback(false);
      return;
    }
    if (permission === "media") {
      const mediaTypes = (details as { mediaTypes?: string[] } | undefined)?.mediaTypes;
      if (!mediaTypes?.length || !mediaTypes.every((t) => t === "audio")) {
        callback(false);
        return;
      }
      if (process.platform === "darwin") {
        const status = systemPreferences.getMediaAccessStatus("microphone");
        if (status === "granted") {
          callback(true);
          return;
        }
        if (status === "not-determined") {
          void systemPreferences
            .askForMediaAccess("microphone")
            .then((granted) => callback(granted))
            .catch(() => callback(false));
          return;
        }
        callback(false);
        return;
      }
      callback(true);
      return;
    }
    if (permission === "clipboard-read" || permission === "clipboard-sanitized-write" || permission === "notifications") {
      callback(true);
      return;
    }
    callback(false);
  });
}

async function bootstrap(): Promise<void> {
  initDebugLog();
  scheduleButlerBuddySleepBoundary();
  logMain().info("main", "app ready", {
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
    arch: process.arch
  });
  await injectShellPath();
  if (appShutdownStarted) return;
  void ensureManagedNodeRuntime(getDataDir()).catch(error => {
    logMain().error("managed-node", "Bundled Node preparation failed; tool operations will retry", { error: String(error) });
  });
  ensureMacShareExtensionRegistered();
  registerLocalFileProtocol();
  registerBrowserProtocol();
  startPreviewServer(() =>
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
  );
  initFileBridge(() =>
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
  );
  initDocStudioBridge();
  getDb();
  // D4's only startup path is an explicit local-development opt-in. It is
  // independent from the legacy LAN WebUI switch and remains disabled by default.
  readOnlyRemoteDevelopmentService = devDesktopRemoteRequested
    ? undefined
    : startReadOnlyRemoteDevelopment({
        isPackaged: app.isPackaged,
        configuration: readOnlyRemoteDevelopmentConfiguration
      });
  migrateLegacyDocStudioConversations();
  const initialLaunchPaths = collectLaunchShellOpenPaths(process.argv);
  const initialDocPaths = initialLaunchPaths.filter(isDocStudioOpenableFile);
  const initialOtherPaths = initialLaunchPaths.filter((p) => !isDocStudioOpenableFile(p));
  for (const doc of initialDocPaths) {
    openDocStudioWindow(doc);
  }
  enqueueShellOpenPaths(initialOtherPaths);
  shellOpenListenerReady = true;
  scheduleShellOpenFlush();
  void applyWindowsContextMenu({
    exePath: process.execPath,
    appPath: app.isPackaged ? undefined : app.getAppPath(),
    packaged: app.isPackaged,
    locale: app.getLocale(),
    productName: app.getName(),
    isDevInstance
  }).catch((err) => {
    logMain().warn("shell-open", "failed to register Explorer context menu", {
      error: String(err)
    });
  });
  void applyWindowsExplorerCommandPackage({
    packaged: app.isPackaged,
    installDir: path.dirname(process.execPath),
    stampPath: path.join(app.getPath("userData"), "windows-explorer-command.json"),
    isDevInstance
  }).catch((err) => {
    logMain().warn("shell-open", "failed to register Win11 Explorer command", {
      error: String(err)
    });
  });
  logAllCliRuntimes();
  if (devDesktopRemoteEnabled) {
    prepareDevDesktopRemoteOwner(true);
  } else {
    const existingOwner = getOwnerUser();
    if (existingOwner) {
      applyOwnerBackfill(existingOwner.id);
    }
  }
  setButlerAppWindowGetter(() =>
    mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  );
  devDesktopRemoteDevelopmentService = startDevDesktopRemoteDevelopment({
    configuration: devDesktopRemoteConfiguration,
    isShuttingDown: () => appShutdownStarted
  });
  initializeAgentUsageReconciler();
  initializeTelemetry();
  cleanupOrphanManagedAttachments();
  seedBuiltinSkills();
  seedBuiltinWorkflowTeams();
  seedBuiltinDelegationTeams();
  configureDefaultSessionPermissions();
  registerCliIpc();
  registerSpeechIpc((sender) => {
    for (const win of [mainWindow, butlerChatWindow]) {
      if (win && !win.isDestroyed() && win.webContents !== sender) {
        safeSendToWebContents(win.webContents, "speech:configChanged", undefined);
      }
    }
  }, setVoiceShortcut, (active) => {
    for (const win of [mainWindow, butlerChatWindow]) {
      if (win && !win.isDestroyed()) safeSendToWebContents(win.webContents, "speech:captureChanged", active);
    }
  });
  registerCloudRemoteIpc();
  if (!devDesktopRemoteEnabled && getSetting("cloudRemote.enabled.v1") === "1") {
    const { user } = ensureOwnerUser();
    applyOwnerBackfill(user.id);
  }
  if (!devDesktopRemoteEnabled) cloudRemoteControl.restore();
  // A suspend leaves the relay socket dead and freezes its backoff timer, so a resume
  // reconnects the paired host at once instead of waiting out a heartbeat deadline.
  powerMonitor.on("resume", () => cloudRemoteControl.handleSystemResume());
  registerTaskNotificationIpc();
  registerButlerBuddyWindowIpc();
  bindConversationNotifier((conversationId, options) => {
    const payload = options?.silent
      ? { conversationId, silent: true }
      : { conversationId };
    broadcastEvent("messages://changed", payload);
    for (const win of BrowserWindow.getAllWindows()) {
      safeSendToWebContents(win.webContents, "messages://changed", payload);
    }
  });
  bindConversationTurnFinishedNotifier((conversationId) => {
    scheduleConversationDigest(conversationId);
    scheduleButlerMemoryConsolidation(conversationId);
  });
  bindConversationDeletedNotifier((conversationId) => {
    cancelConversationDigest(conversationId);
    cancelButlerMemoryConsolidation(conversationId);
  });
  bindButlerMemoriesChangedNotifier(() => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        safeSendToWebContents(win.webContents, "butlerBuddy:memoriesChanged", undefined);
      }
    }
    try {
      broadcastEvent("butler://changed", { scope: "memory" });
    } catch {
      // Best-effort remote notification.
    }
  });
  bindButlerInboxChangedNotifier((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        safeSendToWebContents(win.webContents, "butlerBuddy:inboxChanged", event.scope ?? "inbox");
      }
    }
    try {
      broadcastEvent("butler://changed", { scope: event.scope ?? "inbox" });
    } catch {
      // Best-effort remote notification.
    }
    broadcastButlerBuddyRuntimeState();
    if (
      event.reason === "created" &&
      event.item?.status === "pending" &&
      !event.suppressProactiveReply
    ) {
      enqueueButlerInboxProactiveReply(event.item, {
        webContents:
          mainWindow && !mainWindow.isDestroyed()
            ? mainWindow.webContents
            : undefined
      });
    }
    const anyFocused = Boolean(
      (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) ||
        (butlerChatWindow && !butlerChatWindow.isDestroyed() && butlerChatWindow.isFocused())
    );
    if (event.reason === "created" && event.item?.status === "pending" && !anyFocused) {
      butlerBuddyStateCoordinator.reportTaskResult(
        event.item.kind === "alert" ? "failure" : "success"
      );
      try {
        if (Notification.isSupported()) {
          const notification = new Notification({
            title: `ButlerBuddy · ${event.item.title}`,
            body: event.item.summary,
            silent: true,
            icon: loadAppIcon()
          });
          notification.on("click", () => {
            const chat = ensureButlerChatWindow();
            revealButlerChat(chat, () => {
              safeSendToWebContents(
                chat.webContents,
                "butlerBuddy:openPanel",
                "inbox"
              );
            });
          });
          notification.show();
        }
      } catch {
        // Best-effort OS notification.
      }
    }
  });
  bindConversationDigestNotifier((event) => {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length === 0) {
      broadcastEvent("conversationDigest://changed", event);
      return;
    }
    for (const win of windows) {
      safeSendToWebContents(win.webContents, "conversationDigest://changed", event);
    }
  });
  bindDailyWorkBriefNotifier((event) => {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length === 0) {
      broadcastEvent("dailyWorkBrief://changed", event);
      return;
    }
    for (const win of windows) {
      safeSendToWebContents(win.webContents, "dailyWorkBrief://changed", event);
    }
  });
  bindDailyWorkBriefDesktopNotify((payload) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    try {
      const notification = new Notification({
        title: payload.title,
        body: payload.body,
        silent: true,
        icon: loadAppIcon()
      });
      notification.on("click", () => {
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.moveTop();
        win.focus();
        safeSendToWebContents(win.webContents, "freebuddy://open-view", {
          view: "dailyBrief",
          date: payload.localDate
        });
      });
      notification.show();
    } catch {
      // Notifications are best-effort.
    }
  });
  startDailyWorkBriefScheduler();
  bindDelegationRunFinishedNotifier((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      safeSendToWebContents(win.webContents, "delegation://finished", event);
    }
  });
  registerUpdaterIpc({
    beforeQuitAndInstall: async () => {
      isQuittingApp = true;
      closeButlerScreenBallWindow();
      if (butlerBuddySleepBoundaryTimer !== null) {
        clearTimeout(butlerBuddySleepBoundaryTimer);
        butlerBuddySleepBoundaryTimer = null;
      }
      butlerBuddyStateCoordinator.dispose();
      trayController?.destroy();
      trayController = null;
      closeButlerBuddyWindows();
      await shutdownAppServices();
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.removeAllListeners("close");
          win.destroy();
        }
      }
    }
  });
  const appIcon = loadAppIcon();
  if (process.platform === "darwin" && app.dock) {
    void app.dock.show();
    if (appIcon) {
      app.dock.setIcon(appIcon);
    }
  }
  createWindow();
  const initialSchemeUrl = findSchemeUrlInArgv(process.argv);
  if (initialSchemeUrl) {
    handleSchemeUrl(initialSchemeUrl);
  }
  screen.on("display-metrics-changed", () => {
    updateButlerScreenBallDisplayAfterDrag();
  });
  screen.on("display-removed", () => {
    if (!butlerScreenBallSession) return;
    const display = currentButlerScreenBallDisplay();
    if (!display) closeButlerScreenBallWindow();
    else if (displayChangedForScreenBall(butlerScreenBallSession.display, display)) {
      restartButlerScreenBallSession(display);
    }
  });
  if (process.platform === "darwin") {
    app.focus();
  }
  createTrayForApp();
  const butlerPreferences = readButlerBuddyPreferences();
  const shortcutError = updateButlerShortcutRegistration(
    butlerPreferences.shortcutEnabled,
    butlerPreferences.shortcut
  );
  if (shortcutError) {
    logMain().warn("butlerbuddy", "global shortcut unavailable", {
      shortcut: butlerPreferences.shortcut
    });
  }
  const mainWindowShortcutError = updateButlerMainWindowShortcutRegistration(
    butlerPreferences.mainWindowShortcutEnabled,
    butlerPreferences.mainWindowShortcut
  );
  if (mainWindowShortcutError) {
    logMain().warn("butlerbuddy", "global main window shortcut unavailable", {
      shortcut: butlerPreferences.mainWindowShortcut
    });
  }
  if (getSpeechPreferences().voiceShortcut && !setVoiceShortcut(true)) {
    saveSpeechPreferences({ voiceShortcut: false });
    logMain().warn("speech", "dictation shortcut unavailable");
  }
  app.once("will-quit", () => setVoiceShortcut(false));
  registerConversationMessageFallbackDispatcher(
    createMainProcessScheduledSendFallbackDispatcher(remoteTurnCoordinator)
  );
  initializeScheduledTaskScheduler(() =>
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined
  );
  void startCodexToolchainAutoUpdate();
  void startDshAcpAutoUpdate();
  void startRuntimeUpdateChecks();
  const runtimeUpdateTimer = setInterval(() => { void startRuntimeUpdateChecks(); }, 24 * 60 * 60 * 1000);
  runtimeUpdateTimer.unref();
  app.once("will-quit", () => clearInterval(runtimeUpdateTimer));
  initAutoUpdater();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else {
      revealMainWindow();
    }
  });
}

// `.then(onFulfilled, onRejected)` would not catch a rejection thrown by
// `bootstrap()` itself — only by `whenReady()`. Chain a real `.catch()` so any
// failing startup step reaches `reportStartupFailure`.
void app.whenReady()
  .then(bootstrap)
  .catch(reportStartupFailure);

app.on("window-all-closed", () => {
  // The app lives in the tray. Only the tray's "Quit" entry or an explicit
  // Cmd+Q / before-quit should terminate the process.
});

let telemetryShutdownStarted = false;
app.on("before-quit", (event) => {
  isQuittingApp = true;
  closeButlerScreenBallWindow();
  if (butlerBuddySleepBoundaryTimer !== null) {
    clearTimeout(butlerBuddySleepBoundaryTimer);
    butlerBuddySleepBoundaryTimer = null;
  }
  butlerBuddyStateCoordinator.dispose();
  trayController?.destroy();
  trayController = null;
  if (appServicesShutdownPromise) return;
  event.preventDefault();
  void shutdownAppServices().finally(() => app.quit());
});
