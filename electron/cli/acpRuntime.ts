import readline from "node:readline";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { WebContents } from "electron";

import {
  acpPromptResultToItems,
  acpModelSelectionMatches,
  acpNonRetryableUpstreamError,
  acpSessionListToItems,
  acpSessionSetupToItems,
  acpUpdateToItems,
  buildAuthenticateRequest,
  buildInitializeRequest,
  buildSessionCancelNotification,
  buildSessionCloseRequest,
  buildSessionListRequest,
  buildSessionLoadRequest,
  buildSessionNewRequest,
  buildSessionPromptRequest,
  buildSessionResumeRequest,
  buildSessionSetConfigOptionRequest,
  buildSessionSetModeRequest,
  buildTerminalOutputResponse,
  hasAcpModeConfigOption,
  normalizePermissionOptions,
  parseAcpLine,
  pickAutoApprovedOption,
  resolveClaudeAcpModeOverride,
  selectAcpSessionStartMode,
  selectAcpAuthMethod,
  credentialFileLoginMethod,
  extractYieldRequestIds,
  isAcpMissingCredentialMessage,
  isYieldDelegateToolCall,
  sameYieldRequestIdSet,
  skipsAuthenticateRpc,
  shouldDropReplayPhaseAgentChunk,
  shouldSuppressAcpReplayByPhase,
  shouldEmitAcpUpdate,
  shouldWriteAcpStdoutLog,
  compactAcpStdoutLine,
  emptyAcpTurnErrorMessage,
  isNativeAntigravityAcp,
  shouldSkipUserMessageChunk,
  shouldSkipWarmSessionLoad,
  shouldDiscardAcpToolSession,
  shouldRetryEmptyResumedDshTurn,
  textFromContent,
  updateActiveAcpToolCalls,
  isMissingSavedSessionError,
  isTransientSessionServiceInitError,
  formatAcpRpcError,
  isAcpMetadataSessionUpdate,
  type AcpAuthMethod,
  type AcpMessage,
  type AcpSessionMeta,
  type AcpStreamItem,
  type AcpRequestId,
  type ConfigOptionItem
} from "./acp.js";
import { createAcpTerminalManager } from "./acpTerminal.js";
import { updateRuntimeRun, recordRuntimeAgentVersion } from "./check.js";
import { getDataDir } from "./db.js";
import { persistFileEditItems } from "./fileEditBlobs.js";
import { prepareTurnFileCapture, finalizeTurnFileCapture, type TurnFileCapture } from "./turnFileSnapshots.js";
import { importAgyLocalDiff, withoutInlineFileBodies } from "./acpLocalDiff.js";
import { antigravityConfigOverrides, isAntigravityBridgeBinary } from "../shared/antigravity.js";
import { findLastPiSessionErrorMessage } from "./piRuntime.js";
import {
  hasCliByokModels,
  mergeCliByokModelOption,
  clearToolSession,
  resolvePiByokDefaultModel,
  saveToolSession
} from "./store.js";
import {
  appendLog,
  clearAuthenticationResolversForSession,
  clearPermissionResolversForSession,
  registerAuthenticationResolver,
  registerPermissionResolver,
  takePermissionResolver,
  setTaskToolSessionId,
  updateTaskStatus,
  type CliEvent,
  type CliPermissionDecision,
  type CliPermissionOption,
  type CliRunArgs,
  type Running
} from "./runtimeShared.js";
import { isInactivitySuppressed, removeInactivitySuppression } from "./inactivitySuppression.js";
import { killProcessTree } from "./process-kill.js";
import {
  registerBrowserToolSession,
  unregisterBrowserToolSession,
  rebindBrowserToolSession,
  suspendBrowserToolSession
} from "../browserToolService.js";
import {
  registerGameToolSession,
  unregisterGameToolSession
} from "../gameToolService.js";
import {
  registerSkillToolSession,
  unregisterSkillToolSession
} from "../skillToolService.js";
import {
  registerButlerToolSession,
  unregisterButlerToolSession
} from "../butlerToolService.js";
import {
  getAcceptedDelegateYieldReceipt,
  registerDelegateToolSession,
  unregisterDelegateToolSession
} from "../delegationToolService.js";
import { BUTLERBUDDY_AGENT_ID } from "./agentProfiles.js";
import {
  rebindContextToolSession,
  registerContextToolSession,
  unregisterContextToolSession
} from "../contextToolService.js";
import {
  registerWorkspaceFsToolSession,
  unregisterWorkspaceFsToolSession
} from "../workspaceFsToolService.js";
import {
  associateDocStudioOfficeFile,
  registerOfficeEngineToolSession,
  resolveDocStudioOfficeFile,
  takeSavedOfficeFiles
} from "../officeEngineToolService.js";
import { isDocStudioWindowSender } from "../docStudioWindowRegistry.js";
import { getConversation } from "./conversations.js";
import type { AcpStdioMcpServer } from "../shared/browserToolProtocol.js";
import {
  clearAuthenticationTerminalsForSession,
  runAuthenticationTerminal
} from "./acpAuthTerminal.js";
import { logMain } from "../debugLog.js";
import { getCallerUserId, isCallerAdmin } from "./callerContext.js";
import {
  canUseHostMcp,
  redactSecrets,
  resolveConversationUserMcpServers,
  uniqueUserMcpServerName
} from "./mcpServers.js";
import {
  cleanupSandboxCommand,
  isRemoteIsolatedCaller,
  prepareSandboxedSpawn,
  shouldSandboxCurrentCaller
} from "./sandboxRuntime.js";
import { isPathWithinRoots } from "../shared/workspaceRoots.js";
import { clearSessionOwner } from "./sessionOwners.js";
import { getLanguage } from "./settings.js";
import {
  adapterAcceptsClientMcpServers,
  formatAcpAgentExitMessage,
  isClineAcpStartupBannerLine,
  isDevinAcpDiagnosticLine,
  isDshAcpExperimentalWarningLine
} from "./adapters.js";
import type { RunMetricsCollector } from "./runMetricsCollector.js";
import { PiRunUsageReader } from "./piRunUsage.js";
import { PiTurnTracker, piBridgeStatus, piLifecycleStatus } from "./piTurn.js";
import { AcpEmbeddedTerminalTracker } from "./acpEmbeddedTerminal.js";
import { AcpToolActivityTracker } from "./acpToolActivity.js";
import { backgroundExecutionPrompt } from "./backgroundExecution.js";
import type { AcpWarmConnection } from "./acpProcessPool.js";
import { createAcpIdleMonitor } from "./acpIdleMonitor.js";

const PERMISSION_REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
// An ACP turn blocks on a single session/prompt request that only resolves
// when the agent returns its final response. If a tool spawns a long-running
// child (for example a dev server) that holds the agent's stdio open, the
// agent stops emitting session/update frames and the prompt request never
// settles. Cancel the turn after this much continuous silence.
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
// When the inactivity watchdog fires, probe the agent with a read-only
// session/list before killing the run. If the agent responds, its main process
// is alive (most likely blocked on a silent long-running tool such as a
// sub-agent task) and the run is granted more time. Requires the adapter to
// implement session/list (advertised in agentCapabilities.sessionCapabilities);
// adapters that reject the probe are treated as unresponsive. Reprieves are
// capped so a permanently silent run still gets killed eventually.
const INACTIVITY_PING_TIMEOUT_MS = 15_000;
const MAX_INACTIVITY_REPRIEVES = 2;
const CLEANUP_REQUEST_TIMEOUT_MS = 2_000;

interface AcpStdinState {
  error?: Error;
  onError?: (error: Error) => void;
}
const acpStdinStates = new WeakMap<Writable, AcpStdinState>();

function observeAcpStdin(stdin: Writable, onError: (error: Error) => void) {
  let state = acpStdinStates.get(stdin);
  if (!state) {
    const streamState: AcpStdinState = {};
    acpStdinStates.set(stdin, streamState);
    // A failed write calls its callback AND emits a stream error. Keep one
    // listener for the stream's lifetime, including late errors after yield,
    // authentication restart or return to the warm pool. Detach the per-turn
    // callback without removing this listener.
    stdin.on("error", error => {
      streamState.error ??= error;
      streamState.onError?.(error);
    });
    state = streamState;
  }
  state.onError = onError;
  return () => {
    if (state.onError === onError) state.onError = undefined;
  };
}

function contextResetInstruction(): string {
  // Agent-facing instruction (sent to the model). Keep it English for reliable
  // instruction-following across all models; UI language must not change it.
  return "The previous agent session reached its context limit. Continue from the current workspace state; do not repeat completed work. Re-check the current files and finish the request.";
}

function emptySessionResetInstruction(): string {
  // Agent-facing recovery instruction. The original prompt is retained before
  // this suffix so a newly created session can safely resume the same task.
  return "The previous agent session ended without producing output. Continue from the current workspace state; do not repeat completed work. Re-check the current files and finish the request.";
}

function contextWindowExceededAfterResetError(err: unknown): Error {
  const detail = (err as Error)?.message || String(err);
  return getLanguage() === "zh-CN"
    ? new Error(
        `重置会话后，请求仍超出模型的上下文窗口。请缩短提示内容，或切换到上下文窗口更大的模型后重试。原始错误：${detail}`
      )
    : new Error(
        `The request still exceeds the model's context window even after starting a fresh agent session. Shorten the prompt or switch to a model with a larger context window, then try again. Original error: ${detail}`
      );
}

export interface AcpRuntimeInput {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  webContents: WebContents;
  args: CliRunArgs;
  pid: number;
  logStream: fs.WriteStream | null;
  toolSessionId?: string;
  toolSessionScope?: string;
  running: Map<string, Running>;
  capturedSessions: Map<string, string>;
  emit: (e: CliEvent) => void;
  metrics?: RunMetricsCollector;
  warmConnection?: AcpWarmConnection;
  parkConnection?: () => void;
  agentCommand: {
    bin: string;
    args: string[];
    cwd?: string;
    env: Record<string, string | undefined>;
  };
  claudeAcpSessionOptions?: {
    settings: {
      autoCompactEnabled: boolean;
      autoCompactWindow?: number;
    };
  };
  sessionServiceRetryDelaysMs?: number[];
  restartAgent: () => Promise<{
    child: ChildProcessByStdio<Writable, Readable, Readable>;
    pid: number;
  }>;
}

export async function runAcpAgent({
  child: initialChild,
  webContents,
  args,
  pid: initialPid,
  logStream,
  toolSessionId,
  toolSessionScope,
  running,
  capturedSessions,
  emit,
  metrics,
  warmConnection,
  parkConnection,
  agentCommand,
  claudeAcpSessionOptions,
  sessionServiceRetryDelaysMs = [1_500, 3_000],
  restartAgent
}: AcpRuntimeInput): Promise<void> {
  let child = initialChild;
  let pid = initialPid;
  let requestedToolSessionId = toolSessionId;
  let requestId = warmConnection?.requestId ?? 0;
  let keepWarm = false;
  let cancellationRequested = false;
  let activeAcpSessionId: string | undefined;
  let piUsageReader: PiRunUsageReader | undefined;
  let piTurn = args.adapter === "pi-acp" ? new PiTurnTracker() : undefined;
  let piStructuredStatus = false;
  let hasPromptUsage = false;
  let piUsageFinalized = false;
  const collectPiUsage = () => {
    if (piUsageFinalized) return;
    try {
      const usage = piUsageReader?.read();
      if (usage) {
        // Native timing remains useful when a newer bridge supplies prompt usage.
        const item = hasPromptUsage ? { kind: "usage" as const, usageScope: "turn" as const,
          generationMeasurement: usage.generationMeasurement } : usage;
        metrics?.observe([item]);
        emit({ type: "items", items: [item] });
      }
    } catch { /* Usage recovery cannot stop the agent. */ }
  };
  metrics?.enableAutomaticSpeed(args.adapter === "pi-acp" ? "native" : "stream");
  let finished = false;
  let donePublished = false;
  let yieldRequested = false;
  const observedYieldCalls = new Map<string, { requestIds?: string[]; completed: boolean }>();
  let promptStarted = false;
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  let inactivityFired = false;
  let inactivityReprieves = 0;
  let activityRevision = 0;
  let promptHadContent = false;
  let turnHadTerminalError = false;
  let turnTerminalErrorMessage: string | undefined;
  let turnHadLiveAgentChunk = false;
  let sessionWasResumed = false;
  let warmSessionReused = false;
  const previousTurnPendingAskQuestion = Boolean(warmConnection?.pendingAskQuestion);
  let sessionSetupConfigOptions: ConfigOptionItem[] = [];
  let sessionHasNativeModeConfigOption = false;
  let mcpServers: AcpStdioMcpServer[] = [];
  let mcpSecretValues: string[] = [];
  const redactMcpLog = (text: string) =>
    mcpSecretValues.length > 0 ? redactSecrets(text, mcpSecretValues) : text;
  let officeFileForSession: string | null = null;
  const standaloneDocStudio = isDocStudioWindowSender(webContents);
  let contextResetAttempted = false;
  let emptySessionResetAttempted = false;
  let nonRetryableUpstreamError: string | undefined;
  const activeToolCallIds = new Set<string>();
  const activeToolNames = new Map<string, string>();
  const toolActivity = new AcpToolActivityTracker();
  const embeddedTerminals = new AcpEmbeddedTerminalTracker();
  let activePrompt = args.prompt;
  const sessionMeta: AcpSessionMeta | undefined = claudeAcpSessionOptions
    ? { claudeCode: { options: claudeAcpSessionOptions } }
    : undefined;
  const remoteIsolated = isRemoteIsolatedCaller();
  let fileCapture: Promise<TurnFileCapture | undefined> | undefined;
  let captureCompletion: Promise<void> | undefined;
  const readOnlyWorkspace = args.workspaceAccess === "read-only";
  // OS process sandbox follows the shared remote strictIsolation flag only.
  // Local read-only reviewers must not enter srt-win / seatbelt just because
  // roster.canWrite is false — that blocks CLIs installed under AppData.
  const processSandboxed = shouldSandboxCurrentCaller();
  const replayMessageIds = new Set(args.knownStreamMessageIds ?? []);
  const replayContentSignatures = new Set(
    args.knownStreamContentSignatures ?? []
  );
  // Qoder-style adapters stream live agent chunks WITHOUT a messageId and only
  // attach messageIds when replaying history on resume. Keep this heuristic
  // adapter-specific: Codex includes messageIds on live chunks too, and team
  // runners may not supply historical IDs at all.
  const suppressReplayByPhase = () =>
    shouldSuppressAcpReplayByPhase(args.adapter, sessionWasResumed);
  const terminalManager = createAcpTerminalManager({
    defaultCwd: args.cwd,
    // Grok ACP and CodeBuddy ACP both send a complete command line in
    // `command` (for example `/bin/bash -lc pwd` or `git status`) without a
    // separate `args` array. Route those through the system shell instead of
    // spawning the whole string as an executable name (which fails with
    // ENOENT and silently reports exit 1 / no output).
    commandIsShellLine:
      args.adapter === "grok-acp" || args.adapter === "codebuddy-acp",
    prepareSpawn: processSandboxed
      ? async (input) => {
          const workspaceRoot = args.cwd;
          if (!workspaceRoot || !isPathWithinRoots(input.cwd, [workspaceRoot])) {
            throw new Error("forbidden_path: terminal cwd");
          }
          const prepared = await prepareSandboxedSpawn({
            adapter: args.adapter,
            bin: input.command,
            args: input.args,
            cwd: input.cwd,
            workspaceRoot,
            env: input.env,
            readOnlyWorkspace
          });
          return {
            command: prepared.bin,
            args: prepared.args,
            env: prepared.env
          };
        }
      : undefined,
    onPreparedSpawnExit: cleanupSandboxCommand,
    onSpawnError: ({ terminalId, command, args: spawnArgs, cwd, error }) => {
      logMain().error("acp", "terminal spawn failed", {
        adapter: args.adapter,
        sessionId: args.sessionId,
        terminalId,
        command,
        args: spawnArgs,
        cwd,
        error: error.message
      });
    },
    onOutput: (terminalId, snap) => {
      if (promptStarted && !finished) {
        activityRevision += 1;
        armInactivityTimer();
        const timing = toolActivity.terminalProgress(terminalId);
        if (timing) emit({ type: "items", items: [{ kind: "tool-call", tool: "tool", ...timing }] });
      }
      emit({
        type: "terminal-update",
        terminalId,
        output: snap.output,
        truncated: snap.truncated,
        exitCode: snap.exitCode,
        exited: snap.exited,
        running: !snap.exited
      });
    }
  });
  const pending = new Map<
    string,
    {
      resolve: (value: any, at?: number) => void;
      reject: (reason: Error) => void;
    }
  >();

  const connectionClosed = () => finished || Boolean(acpStdinStates.get(child.stdin)?.error) ||
    child.exitCode != null || child.signalCode != null ||
    child.stdin.destroyed || child.stdin.writableEnded;
  const rejectPendingWrites = (error: Error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  const writeAcp = (msg: AcpMessage, onError?: (error: Error) => void) => {
    if (connectionClosed()) {
      onError?.(acpStdinStates.get(child.stdin)?.error ?? new Error("ACP connection is closed."));
      return;
    }
    const writingChild = child;
    const fail = (error: Error) => {
      const state = acpStdinStates.get(writingChild.stdin);
      if (state) {
        state.error ??= error;
        // Route to this stream's current owner. A callback from a retired
        // process must not reject requests on its replacement's stdin.
        state.onError?.(error);
      }
      onError?.(error);
    };
    try {
      child.stdin.write(JSON.stringify(msg) + "\n", error => {
        if (error) fail(error);
      });
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const nextId = () => ++requestId;
  const request = (msg: AcpMessage, timeoutMs?: number) =>
    new Promise<any>((resolve, reject) => {
      if (connectionClosed() || cancellationRequested) {
        reject(acpStdinStates.get(child.stdin)?.error ?? new Error("ACP connection is closed."));
        return;
      }
      if (msg.id == null) {
        reject(new Error("ACP requests require an id"));
        return;
      }
      const id = String(msg.id);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (complete: () => void) => {
        if (!pending.delete(id)) return;
        if (timer) clearTimeout(timer);
        complete();
      };
      const waiter = {
        resolve: (value: any, at?: number) => settle(() => {
          if (msg.method === "session/prompt") metrics?.completeGeneration(at);
          resolve(value);
        }),
        reject: (error: Error) => settle(() => reject(error))
      };
      pending.set(id, waiter);
      if (timeoutMs != null) {
        timer = setTimeout(() => {
          logMain().warn("acp", "cleanup request timed out", {
            sessionId: args.sessionId, method: msg.method, timeoutMs
          });
          waiter.reject(new Error(`ACP ${msg.method} timed out.`));
        }, timeoutMs);
      }
      try {
        const logContent = JSON.stringify(msg);
        appendLog(logStream, "stdin", redactMcpLog(logContent));
        if (msg.method === "session/prompt") {
          if (args.adapter === "pi-acp") {
            try {
              piUsageReader ??= new PiRunUsageReader(getDataDir());
              piUsageReader.begin(String(msg.params.sessionId));
            } catch { /* Usage recovery cannot stop prompt submission. */ }
          }
          metrics?.promptSubmitted();
          metrics?.beginGeneration();
        }
        writeAcp(msg, waiter.reject);
      } catch (error) {
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  const notify = (msg: AcpMessage) => {
    if (connectionClosed()) return;
    const logContent = JSON.stringify(msg);
    appendLog(logStream, "stdin", redactMcpLog(logContent));
    writeAcp(msg);
  };
  const probeAgentLiveness = async (): Promise<boolean> => {
    try {
      const probeId = nextId();
      await request(buildSessionListRequest(probeId), INACTIVITY_PING_TIMEOUT_MS);
      return true;
    } catch {
      return false;
    }
  };

  const onInactivityExpired = async () => {
    if (args.sessionId && isInactivitySuppressed(args.sessionId)) {
      inactivityFired = false;
      return;
    }
    if (finished) return;
    const revisionBeforeProbe = activityRevision;
    const alive = await probeAgentLiveness();
    if (finished) return;
    // Progress can arrive while the probe is in flight. A stale probe must not
    // cancel an active command or consume one of its liveness reprieves.
    if (activityRevision !== revisionBeforeProbe) {
      inactivityFired = false;
      armInactivityTimer();
      return;
    }
    const minutes = Math.round(INACTIVITY_TIMEOUT_MS / 60000);
    const hasActiveToolCall = activeToolCallIds.size > 0;
    if (
      alive &&
      inactivityReprieves < MAX_INACTIVITY_REPRIEVES
    ) {
      inactivityReprieves += 1;
      appendLog(
        logStream,
        "system",
        `inactivity after ${INACTIVITY_TIMEOUT_MS}ms; agent responded to liveness probe; continuing (reprieve ${inactivityReprieves}/${MAX_INACTIVITY_REPRIEVES})`
      );
      inactivityFired = false;
      disarmInactivityTimer();
      armInactivityTimer();
      return;
    }
    appendLog(
      logStream,
      "system",
      `inactivity timeout after ${INACTIVITY_TIMEOUT_MS}ms with no agent output; cancelling`
    );
    cancelRun();
    finish(
      "failed",
      -1,
      hasActiveToolCall
        ? `Agent's active tool call produced no new progress for ${minutes} minutes; ${alive ? `liveness reprieves exhausted (${inactivityReprieves})` : "the agent did not respond to a liveness probe"}.`
        : alive
        ? `Agent produced no output for ${minutes} minutes and was still silent after ${MAX_INACTIVITY_REPRIEVES} liveness probes. This usually means a tool spawned a long-running process (for example a dev server or sub-agent) that held the agent's output stream open.`
        : `Agent produced no output for ${minutes} minutes and did not respond to a liveness probe. This usually means a tool spawned a long-running process (for example a dev server) that held the agent's output stream open.`
    );
  };

  const armInactivityTimer = () => {
    if (args.sessionId && isInactivitySuppressed(args.sessionId)) {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      return;
    }
    if (INACTIVITY_TIMEOUT_MS <= 0) return;
    if (inactivityTimer) clearTimeout(inactivityTimer);
    if (finished || inactivityFired) return;
    inactivityTimer = setTimeout(() => {
      if (finished || inactivityFired) return;
      inactivityFired = true;
      void onInactivityExpired();
    }, INACTIVITY_TIMEOUT_MS);
  };
  const disarmInactivityTimer = () => {
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = undefined;
    }
  };
  const finish = (
    status: "done" | "failed" | "killed",
    exitCode: number,
    errorMessage?: string
  ) => {
    if (finished) return;
    finished = true;
    collectPiUsage();
    piUsageFinalized = true;
    if (yieldRequested) metrics?.requestOutcome("yielded");
    else if (inactivityFired) metrics?.requestOutcome("timed-out");
    else if (status === "killed") metrics?.requestOutcome("cancelled");
    metrics?.finish(status === "failed" ? "failed" : "done");
    for (const waiter of pending.values()) {
      waiter.reject(new Error("ACP turn finished."));
    }
    pending.clear();
    disarmInactivityTimer();
    removeInactivitySuppression(args.sessionId);
    terminalManager.dispose();
    running.delete(args.sessionId);
    if (keepWarm) suspendBrowserToolSession(args.sessionId);
    else unregisterBrowserToolSession(args.sessionId);
    unregisterGameToolSession(args.sessionId);
    unregisterSkillToolSession(args.sessionId);
    unregisterButlerToolSession(args.sessionId);
    unregisterDelegateToolSession(args.sessionId);
    if (!keepWarm) unregisterContextToolSession(args.sessionId);
    unregisterWorkspaceFsToolSession(args.sessionId);
    clearAuthenticationTerminalsForSession(args.sessionId);
    clearAuthenticationResolversForSession(args.sessionId);
    clearPermissionResolversForSession(args.sessionId);
    logMain()[status === "failed" ? "error" : "info"]("acp", `agent run ${status}`, {
      adapter: args.adapter,
      sessionId: args.sessionId,
      exitCode,
      ...(errorMessage ? { errorMessage } : {}),
      ...(agentInfo?.name ? { agentName: agentInfo.name } : {}),
      ...(agentInfo?.version ? { agentVersion: agentInfo.version } : {})
    });
    const publishFinished = () => {
      donePublished = true;
      if (errorMessage) emit({ type: "error", message: errorMessage });
      emit({ type: "done", exitCode });
      // DocStudio save events (standalone window or embedded in the main
      // window) associate the file and notify the surface that previewed it.
      // takeSavedOfficeFiles is only called here so ordinary chats skip the
      // event file read entirely.
      if (args.conversationId && !webContents?.isDestroyed?.()) {
        const isDocStudioRun = standaloneDocStudio ||
          getConversation(args.conversationId)?.kind === "doc-studio";
        const savedOfficeFiles = isDocStudioRun ? takeSavedOfficeFiles(args.conversationId) : [];
        if (isDocStudioRun && savedOfficeFiles.length) {
          if (!officeFileForSession && savedOfficeFiles[0]) {
            try {
              associateDocStudioOfficeFile(args.conversationId, savedOfficeFiles[0]);
            } catch {
              /* Opening the file is still useful if conversation mapping fails. */
            }
          }
          for (const filePath of savedOfficeFiles) {
            try {
              webContents.send?.("docStudio:fileSavedAs", { filePath });
            } catch {
              break;
            }
          }
        }
      }
      // WebUI session events are routed through the in-memory owner mapping.
      // Keep it alive until the terminal events have been broadcast, otherwise
      // remote clients see streamed content but never receive done/error.
      clearSessionOwner(args.sessionId);
      updateTaskStatus(args.sessionId, status, exitCode, errorMessage);
      updateRuntimeRun(args.adapter, status === "failed" ? errorMessage : undefined);
      const discardToolSession = shouldDiscardAcpToolSession({
        adapter: args.adapter,
        status,
        promptStarted,
        promptHadContent,
        turnHadTerminalError
      });
      if (discardToolSession && toolSessionScope) {
        try {
          clearToolSession(args.agentId, toolSessionScope);
        } catch {
          /* best-effort */
        }
      } else if (activeAcpSessionId && toolSessionScope) {
        saveToolSession(args.agentId, toolSessionScope, args.adapter, activeAcpSessionId);
        setTaskToolSessionId(args.sessionId, activeAcpSessionId);
      }
      capturedSessions.delete(args.sessionId);
      logStream?.end();
    };
    if (fileCapture) {
      captureCompletion = (async () => {
        const capture = await fileCapture;
        if (capture) {
          // Non-persistent processes may still be writing after cancel/response.
          // Bound the wait and explicitly degrade if teardown cannot be observed.
          if (!keepWarm && child.exitCode == null && child.signalCode == null) {
            await new Promise<void>(resolve => {
              const onClose = () => { clearTimeout(timer); resolve(); };
              const timer = setTimeout(() => { child.removeListener("close", onClose); resolve(); }, 750);
              child.once("close", onClose);
            });
          }
          await finalizeTurnFileCapture(capture, !keepWarm && child.exitCode == null && child.signalCode == null);
        }
      })().catch(error => {
        logMain().warn("acp", "file version capture failed", { sessionId: args.sessionId, error: String(error) });
      }).finally(publishFinished);
    } else publishFinished();
  };

  const cancelRun = () => {
    cancellationRequested = true;
    if (yieldRequested) metrics?.requestOutcome("yielded");
    else if (inactivityFired) metrics?.requestOutcome("timed-out");
    else metrics?.requestOutcome("cancelled");
    const cancellingChild = child;
    clearAuthenticationTerminalsForSession(args.sessionId);
    if (activeAcpSessionId) {
      notify(buildSessionCancelNotification(activeAcpSessionId));
    }
    setTimeout(() => {
      // finish() removes the running entry before this timer fires on yield.
      // Retain this specific process so it is still reaped after logical finish.
      if (cancellingChild.exitCode == null && cancellingChild.signalCode == null) {
        try {
          killProcessTree(cancellingChild, "term");
        } catch {
          /* noop */
        }
      }
      // Cancellation must settle the UI even if the adapter never closes its
      // transport or answers the outstanding session/prompt request.
      if (!finished) finish("killed", -1);
    }, 500);
  };
  const yieldRun = () => {
    if (finished || yieldRequested) return;
    yieldRequested = true;
    appendLog(logStream, "system", "delegate yield accepted; parking current ACP turn");
    cancelRun();
    // Release the awaited prompt immediately. Parking must not depend on a
    // cancelled agent replying to session/list or session/close during teardown.
    finish("done", 0);
  };
  const updateRunningProcess = () => {
    running.set(args.sessionId, { child, pid, cancel: cancelRun, yield: yieldRun });
  };
  updateRunningProcess();

  const hasYieldItemError = (items: readonly AcpStreamItem[]): boolean => {
    const parsePayload = (text: string): unknown => {
      const trimmed = text.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
      try {
        return JSON.parse(trimmed);
      } catch {
        return undefined;
      }
    };
    const isRejectedJson = (payload: unknown): boolean => {
      if (!payload) return false;
      if (Array.isArray(payload)) {
        return payload.some(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            typeof (entry as { text?: unknown }).text === "string" &&
            isRejectedJson(parsePayload((entry as { text: string }).text))
        );
      }
      if (typeof payload !== "object") return false;
      const obj = payload as Record<string, unknown>;
      if (obj.ok === false || obj.isError === true) return true;
      if (obj.error !== undefined && obj.error !== null) return true;
      if (obj.result && typeof obj.result === "object") {
        const resultObj = obj.result as Record<string, unknown>;
        if (resultObj.isError === true) return true;
        if (Array.isArray(resultObj.content) && isRejectedJson(resultObj.content)) return true;
      }
      return false;
    };
    for (const item of items) {
      if (item.kind === "error") return true;
      if (item.kind === "tool-result") {
        if (item.isError === true) return true;
        if (typeof item.content === "string" && isRejectedJson(parsePayload(item.content))) return true;
      }
      if (item.kind === "tool-call") {
        if (item.isError === true) return true;
        if (typeof item.output === "string" && isRejectedJson(parsePayload(item.output))) return true;
        if (Array.isArray(item.toolOutputs) && hasYieldItemError(item.toolOutputs)) return true;
      }
      if (item.kind === "text" && typeof item.content === "string" && isRejectedJson(parsePayload(item.content))) {
        return true;
      }
    }
    return false;
  };

  const handlePostYieldUpdate = (line: string) => {
    const msg = parseAcpLine(line);
    if (msg?.method !== "session/update") return;
    const update = msg.params?.update;
    if (String(update?.sessionUpdate ?? "") !== "tool_call_update") return;
    const toolCallId = update?.toolCallId == null ? "" : String(update.toolCallId).trim();
    if (!toolCallId) return;
    if (String(update?.status ?? "").toLowerCase() !== "completed") return;

    const tracked = observedYieldCalls.get(toolCallId);
    if (tracked?.completed) return;
    if (!tracked && !isYieldDelegateToolCall({ tool: update.title, input: update.rawInput })) return;

    const receipt = getAcceptedDelegateYieldReceipt(args.sessionId);
    const callIds = extractYieldRequestIds(update.rawInput) ?? tracked?.requestIds;
    const expectedReqIds = receipt?.requestedIds?.length ? receipt.requestedIds : undefined;
    const expectedResIds = receipt?.response?.request_ids?.length
      ? receipt.response.request_ids
      : undefined;
    const matchesExpected = (ids: readonly string[] | undefined): boolean =>
      Boolean(
        ids &&
          ((expectedReqIds && sameYieldRequestIdSet(ids, expectedReqIds)) ||
            (expectedResIds && sameYieldRequestIdSet(ids, expectedResIds)))
      );

    if (receipt && (expectedReqIds || expectedResIds)) {
      if (callIds) {
        if (!matchesExpected(callIds)) return;
      } else {
        const anotherMatches = [...observedYieldCalls.entries()].some(
          ([id, info]) => id !== toolCallId && matchesExpected(info.requestIds)
        );
        const incompleteCount = [...observedYieldCalls.values()].filter((v) => !v.completed).length;
        if (anotherMatches || incompleteCount !== 1) return;
      }
    } else if (!receipt) {
      if (!tracked || observedYieldCalls.size !== 1) return;
    }

    const sessionId =
      typeof msg.params?.sessionId === "string" ? msg.params.sessionId : activeAcpSessionId;
    const timing = promptStarted ? toolActivity.observe(update) : undefined;
    const items = acpUpdateToItems(update, sessionId, args.adapter, {
      legacyAgyBridge: args.adapter === "agy-acp" && isAntigravityBridgeBinary(args.binary)
    }).map((item) => (item.kind === "tool-call" && timing ? { ...item, ...timing } : item));

    const hasCompletedCall = items.some(
      (item) =>
        item.kind === "tool-call" &&
        item.id === toolCallId &&
        item.status === "completed" &&
        item.isError !== true
    );
    if (!hasCompletedCall || hasYieldItemError(items)) return;

    observedYieldCalls.set(toolCallId, { requestIds: callIds, completed: true });
    appendLog(logStream, "stdout", redactMcpLog(compactAcpStdoutLine(line)));
    emit({ type: "items", items });
  };

  const handleAcpLine = (line: string) => {
    if (donePublished || (finished && !yieldRequested)) return;
    if (yieldRequested) {
      handlePostYieldUpdate(line);
      return;
    }
    const arrivedAt = metrics?.now();
    const msg = parseAcpLine(line);
    const replayPhaseSuppressionEnabled = suppressReplayByPhase();
    const logState = {
      promptStarted,
      replaySuppressionEnabled: sessionWasResumed,
      replayMessageIds,
      replayContentSignatures,
      suppressReplayByPhase: replayPhaseSuppressionEnabled,
      turnHadLiveAgentChunk
    };
    if (!msg) {
      const safeLine = redactMcpLog(line);
      appendLog(logStream, "stdout", safeLine);
      emit({ type: "stderr", content: safeLine });
      return;
    }
    if (shouldWriteAcpStdoutLog(msg, logState)) {
      appendLog(logStream, "stdout", redactMcpLog(compactAcpStdoutLine(line)));
    }

    if (msg.id != null && (msg.result !== undefined || msg.error)) {
      const waiter = pending.get(String(msg.id));
      if (waiter) {
        if (msg.error) {
          const userFacingMessage = formatAcpRpcError(msg.error);
          const err = new Error(userFacingMessage);
          (err as Error & { code?: number; data?: unknown }).code = msg.error.code;
          (err as Error & { code?: number; data?: unknown }).data = msg.error.data;
          waiter.reject(err);
        } else {
          waiter.resolve(msg.result, arrivedAt);
        }
        pending.delete(String(msg.id));
      }
      return;
    }

    if (msg.method === "session/update") {
      const sessionId = msg.params?.sessionId;
      if (typeof sessionId === "string") {
        activeAcpSessionId = sessionId;
        capturedSessions.set(args.sessionId, sessionId);
      }
      const updateType = String(msg.params?.update?.sessionUpdate ?? "");
      if (promptStarted) {
        updateActiveAcpToolCalls(activeToolCallIds, msg.params?.update, activeToolNames);
      }
      const upstreamFailure = acpNonRetryableUpstreamError(msg.params?.update);
      if (!nonRetryableUpstreamError && upstreamFailure) {
        nonRetryableUpstreamError = upstreamFailure;
        appendLog(
          logStream,
          "system",
          `non-retryable upstream error; cancelling ACP turn: ${upstreamFailure}`
        );
        if (activeAcpSessionId) {
          notify(buildSessionCancelNotification(activeAcpSessionId));
        }
      }
      if (updateType === "agent_message_chunk" || updateType === "agent_thought_chunk") {
        const chunkText = textFromContent(msg.params?.update?.content);
        if (chunkText) {
          lastAgentText = (lastAgentText + chunkText).slice(-2000);
        }
      } else if (updateType === "tool_call") {
        const rawCmd = msg.params?.update?.rawInput?.command;
        const cmd =
          typeof rawCmd === "string"
            ? rawCmd
            : typeof msg.params?.update?.title === "string"
              ? msg.params.update.title
              : "";
        if (cmd) lastToolCommand = cmd;
      }
      if (
        promptStarted &&
        /^(agent_message_chunk|agent_thought_chunk|tool_call|tool_call_update|plan)$/.test(
          updateType
        )
      ) {
        promptHadContent = true;
        activityRevision += 1;
        armInactivityTimer();
      }
      if (
        shouldSkipUserMessageChunk(msg.params?.update, {
          userMessageId: args.userMessageId,
          promptText: args.prompt,
          replaySuppressionEnabled: sessionWasResumed
        })
      ) {
        return;
      }
      const isAgentChunkForPhase =
        updateType === "agent_message_chunk" ||
        updateType === "agent_thought_chunk";
      if (isAgentChunkForPhase && replayPhaseSuppressionEnabled) {
        if (
          shouldDropReplayPhaseAgentChunk(msg.params?.update, {
            suppressReplayByPhase: replayPhaseSuppressionEnabled,
            turnHadLiveAgentChunk
          })
        ) {
          return;
        }
        const hasMessageId =
          typeof msg.params?.update?.messageId === "string" &&
          msg.params.update.messageId.length > 0;
        if (!hasMessageId) {
          turnHadLiveAgentChunk = true;
          sessionWasResumed = false;
        }
      }
      if (
        !shouldEmitAcpUpdate(msg.params?.update, {
          promptStarted,
          replaySuppressionEnabled: sessionWasResumed,
          replayMessageIds,
          replayContentSignatures,
          suppressReplayByPhase: replayPhaseSuppressionEnabled,
          turnHadLiveAgentChunk
        })
      ) {
        return;
      }
      if (sessionWasResumed && !isAcpMetadataSessionUpdate(updateType)) {
        turnHadLiveAgentChunk = true;
        sessionWasResumed = false;
      }
      const piStatus = args.adapter === "pi-acp"
        ? (piStructuredStatus ? piLifecycleStatus : piBridgeStatus)(msg.params?.update, getLanguage().startsWith("zh")) : undefined;
      if (piStatus) {
        activityRevision += 1;
        armInactivityTimer();
        if (piStatus.kind === "retry-start") piTurn?.retrying();
        collectPiUsage();
        const detail = piTurn ? piUsageReader?.lastAssistantOutcome?.errorMessage : undefined;
        const diagnostic = redactMcpLog(`${piStatus.message}${detail ? ` ${detail.slice(0, 1000)}` : ""}`);
        appendLog(logStream, "system", diagnostic);
        emit({ type: "stderr", content: diagnostic + "\n" });
        return;
      }
      const localDiff = importAgyLocalDiff(msg.params?.update, args.adapter);
      const timing = promptStarted ? toolActivity.observe(msg.params?.update) : undefined;
      const items = acpUpdateToItems(localDiff.update, sessionId, args.adapter, {
        legacyAgyBridge: args.adapter === "agy-acp" && isAntigravityBridgeBinary(args.binary)
      }).map(item =>
        item.kind === "tool-call" && timing ? { ...item, ...timing } : item);
      if (promptStarted && /^tool_call(?:_update)?$/.test(updateType)) {
        for (const item of items) {
          if (item.kind !== "tool-call" || !item.id) continue;
          const prev = observedYieldCalls.get(item.id);
          if (prev || isYieldDelegateToolCall(item as unknown as Record<string, unknown>)) {
            observedYieldCalls.set(item.id, {
              requestIds: extractYieldRequestIds(item.input) ?? prev?.requestIds,
              completed:
                Boolean(prev?.completed) ||
                (item.status === "completed" && item.isError !== true)
            });
          }
        }
      }
      piTurn?.observe(items, updateType === "tool_call" ? msg.params?.update?.toolCallId : undefined);
      metrics?.observe(items, arrivedAt);
      // Some tool calls render as plans / edits instead of tool-call items.
      // Their actual protocol boundaries still matter for generation timing.
      if (/^tool_call(?:_update)?$/.test(updateType) && !items.some(item => item.kind === "tool-call")) {
        const update = msg.params.update;
        metrics?.observe([{ kind: "tool-call", id: update.toolCallId,
          status: update.status ?? "pending" }], arrivedAt);
      }
      const terminalError = items.find(
        (item) => item.kind === "error" && item.terminal === true
      );
      if (terminalError?.kind === "error") {
        turnHadTerminalError = true;
        turnTerminalErrorMessage = terminalError.message;
      }
      if (items.length) {
        let storedItems = items;
        try {
          storedItems = persistFileEditItems(args, items);
          if (localDiff.imported) {
            // A missing conversation can leave bodies inline without throwing.
            storedItems = withoutInlineFileBodies(storedItems);
            localDiff.release();
          }
        } catch {
          appendLog(logStream, "system", localDiff.imported
            ? "File edit storage failed; imported diff unavailable"
            : "File edit storage failed; retaining inline changes");
          if (localDiff.imported) storedItems = withoutInlineFileBodies(items);
        }
        emit({ type: "items", items: storedItems });
      }
      for (const snapshot of embeddedTerminals.consume(msg.params?.update)) {
        emit({ type: "terminal-update", ...snapshot });
      }
      return;
    }

    if (msg.method && msg.id != null) {
      if (msg.method === "session/request_permission") {
        handlePermissionRequest(msg);
      } else if (msg.method.startsWith("terminal/")) {
        void handleTerminalRequest(msg);
      } else {
        writeAcp({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32601,
            message: `FreeBuddy does not implement ACP method ${msg.method}`
          }
        });
      }
    }
  };

  function respondToPermission(
    requestRpcId: AcpRequestId,
    decision: CliPermissionDecision
  ) {
    metrics?.resumeGeneration();
    if (decision.outcome === "selected") {
      writeAcp({
        jsonrpc: "2.0",
        id: requestRpcId,
        result: {
          outcome: { outcome: "selected", optionId: decision.optionId }
        }
      });
    } else {
      writeAcp({
        jsonrpc: "2.0",
        id: requestRpcId,
        result: { outcome: { outcome: "cancelled" } }
      });
    }
  }

  function handlePermissionRequest(msg: AcpMessage) {
    metrics?.pauseGeneration();
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const options = normalizePermissionOptions(params.options);
    const requestRpcId = msg.id!;

    if (args.approvalMode === "auto") {
      const auto = pickAutoApprovedOption(options);
      if (auto) {
        appendLog(
          logStream,
          "system",
          `permission auto-approved (${auto.optionId})`
        );
        respondToPermission(requestRpcId, {
          outcome: "selected",
          optionId: auto.optionId
        });
        return;
      }
      // An auto-approved run has no renderer prompt to resolve. Cancelling is
      // safer than leaving the ACP request pending forever when an adapter
      // exposes only an unsupported permission shape.
      appendLog(
        logStream,
        "system",
        "permission auto-cancelled (no allow option)"
      );
      respondToPermission(requestRpcId, { outcome: "cancelled" });
      return;
    }

    if (options.length === 0) {
      appendLog(
        logStream,
        "system",
        "permission request had no options; cancelling"
      );
      respondToPermission(requestRpcId, { outcome: "cancelled" });
      return;
    }

    const requestId = randomUUID();
    const toolCallRaw =
      (params.toolCall as Record<string, unknown> | undefined) ?? undefined;
    const toolCall = toolCallRaw
      ? {
          toolCallId:
            typeof toolCallRaw.toolCallId === "string"
              ? (toolCallRaw.toolCallId as string)
              : typeof toolCallRaw.id === "string"
                ? (toolCallRaw.id as string)
                : undefined,
          title:
            typeof toolCallRaw.title === "string"
              ? (toolCallRaw.title as string)
              : undefined,
          kind:
            typeof toolCallRaw.kind === "string"
              ? (toolCallRaw.kind as string)
              : undefined,
          rawInput: toolCallRaw.rawInput,
          locations: toolCallRaw.locations
        }
      : undefined;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    registerPermissionResolver(args.sessionId, requestId, (decision) => {
      if (timeout) clearTimeout(timeout);
      appendLog(
        logStream,
        "system",
        `permission decision (${requestId}): ${
          decision.outcome === "selected"
            ? `selected ${decision.optionId}`
            : "cancelled"
        }`
      );
      respondToPermission(requestRpcId, decision);
      emit({ type: "permission-resolved", requestId });
    });

    timeout = setTimeout(() => {
      const resolver = takePermissionResolver(args.sessionId, requestId);
      if (!resolver) return;
      appendLog(
        logStream,
        "system",
        `permission timeout (${requestId}) after ${PERMISSION_REQUEST_TIMEOUT_MS}ms`
      );
      resolver({ outcome: "cancelled" });
    }, PERMISSION_REQUEST_TIMEOUT_MS);

    appendLog(
      logStream,
      "system",
      `permission requested (${requestId}) options=${options.map((o) => o.optionId).join(",")}`
    );
    emit({
      type: "permission",
      request: {
        requestId,
        sessionId: args.sessionId,
        acpSessionId:
          typeof params.sessionId === "string"
            ? (params.sessionId as string)
            : activeAcpSessionId,
        toolCall,
        options
      }
    });
  }

  async function handleTerminalRequest(msg: AcpMessage) {
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const requestRpcId = msg.id!;
    const respond = (result: Record<string, unknown>) => {
      writeAcp({ jsonrpc: "2.0", id: requestRpcId, result });
    };
    const respondError = (message: string) => {
      writeAcp({
        jsonrpc: "2.0",
        id: requestRpcId,
        error: { code: -32603, message }
      });
    };

    try {
      switch (msg.method) {
        case "terminal/create": {
          const sessionId =
            typeof params.sessionId === "string"
              ? params.sessionId
              : activeAcpSessionId;
          const command = typeof params.command === "string" ? params.command : "";
          if (!sessionId || !command) {
            respondError("terminal/create requires sessionId and command");
            return;
          }
          const argsList = Array.isArray(params.args)
            ? params.args.map((entry) => String(entry))
            : undefined;
          const env = Array.isArray(params.env)
            ? params.env
                .map((entry) => {
                  const item = entry as { name?: unknown; value?: unknown };
                  if (typeof item?.name !== "string") return undefined;
                  return {
                    name: item.name,
                    value: String(item.value ?? "")
                  };
                })
                .filter(
                  (entry): entry is { name: string; value: string } =>
                    entry != null
                )
            : undefined;
          const created = await terminalManager.create({
            sessionId,
            command,
            args: argsList,
            cwd: typeof params.cwd === "string" ? params.cwd : args.cwd,
            env,
            outputByteLimit:
              typeof params.outputByteLimit === "number"
                ? params.outputByteLimit
                : undefined
          });
          respond({ terminalId: created.terminalId });
          return;
        }
        case "terminal/output": {
          const terminalId =
            typeof params.terminalId === "string" ? params.terminalId : "";
          if (!terminalId) {
            respondError("terminal/output requires terminalId");
            return;
          }
          const snap = terminalManager.output(terminalId);
          respond(buildTerminalOutputResponse(snap));
          return;
        }
        case "terminal/wait_for_exit": {
          const terminalId =
            typeof params.terminalId === "string" ? params.terminalId : "";
          if (!terminalId) {
            respondError("terminal/wait_for_exit requires terminalId");
            return;
          }
          const result = await terminalManager.waitForExit(terminalId);
          respond({
            ...(result.exitCode != null ? { exitCode: result.exitCode } : {}),
            ...(result.signal ? { signal: result.signal } : {})
          });
          return;
        }
        case "terminal/kill": {
          const terminalId =
            typeof params.terminalId === "string" ? params.terminalId : "";
          if (!terminalId) {
            respondError("terminal/kill requires terminalId");
            return;
          }
          terminalManager.kill(terminalId);
          respond({});
          return;
        }
        case "terminal/release": {
          const terminalId =
            typeof params.terminalId === "string" ? params.terminalId : "";
          if (!terminalId) {
            respondError("terminal/release requires terminalId");
            return;
          }
          terminalManager.release(terminalId);
          respond({});
          return;
        }
        default:
          respondError(`Unsupported terminal method ${msg.method}`);
      }
    } catch (err) {
      respondError((err as Error)?.message || String(err));
    }
  }

  let connectionEpoch = 0;
  let rlOut: readline.Interface | undefined;
  let rlErr: readline.Interface | undefined;
  let connectionCloseHandler: ((code: number | null) => void) | undefined;
  let connectionErrorHandler: ((error: Error) => void) | undefined;
  let detachStdinErrors: (() => void) | undefined;
  const detachConnection = () => {
    connectionEpoch += 1;
    rlOut?.close();
    rlErr?.close();
    if (connectionCloseHandler) child.off("close", connectionCloseHandler);
    if (connectionErrorHandler) child.off("error", connectionErrorHandler);
    detachStdinErrors?.();
  };
  let recentStderr: string[] = [];
  let lastAgentText = "";
  let lastToolCommand = "";

  const attachConnection = () => {
    const epoch = ++connectionEpoch;
    detachStdinErrors = observeAcpStdin(child.stdin, error => {
      if (epoch === connectionEpoch) rejectPendingWrites(error);
    });
    recentStderr = [];
    lastAgentText = "";
    lastToolCommand = "";
    rlOut = readline.createInterface({ input: child.stdout });
    rlOut.on("line", (line) => {
      if (epoch !== connectionEpoch || donePublished || (finished && !yieldRequested)) return;
      handleAcpLine(line);
    });
    rlErr = readline.createInterface({ input: child.stderr });
    rlErr.on("line", (line) => {
      if (epoch !== connectionEpoch || finished || yieldRequested) return;
      const safeLine = redactMcpLog(line);
      appendLog(logStream, "stderr", safeLine);
      if (
        (args.adapter === "dsh-acp" && isDshAcpExperimentalWarningLine(line)) ||
        (args.adapter === "cline-acp" && isClineAcpStartupBannerLine(line)) ||
        (args.adapter === "devin-acp" && isDevinAcpDiagnosticLine(line))
      ) {
        return;
      }
      recentStderr.push(safeLine);
      if (recentStderr.length > 50) recentStderr.shift();
      if (args.showStderr !== false) emit({ type: "stderr", content: safeLine });
    });
    connectionCloseHandler = (code) => {
      if (epoch !== connectionEpoch) return;
      const exitCode = code ?? -1;
      for (const waiter of pending.values()) {
        waiter.reject(
          new Error(
            formatAcpAgentExitMessage(exitCode, getLanguage(), args.adapter)
          )
        );
      }
      pending.clear();
      if (finished) return;
      appendLog(logStream, "system", `exit code=${exitCode}`);
      if (yieldRequested) {
        finish("done", 0);
        return;
      }
      if (cancellationRequested && !inactivityFired) {
        finish("killed", exitCode);
        return;
      }
      const status = exitCode === 0 ? "done" : "failed";
      const stderrTail = recentStderr.slice(-40).join("\n").trim();
      const commandTail = lastToolCommand.slice(-500).trim();
      const agentTail = lastAgentText.slice(-800).trim();
      const crashMessage =
        status === "failed"
          ? stderrTail ||
            (commandTail ? `Last command before exit: ${commandTail}` : "") ||
            (agentTail ? `Agent output before exit: ${agentTail}` : "") ||
            formatAcpAgentExitMessage(exitCode, getLanguage(), args.adapter)
          : undefined;
      finish(status, exitCode, crashMessage);
    };
    connectionErrorHandler = error => {
      if (epoch !== connectionEpoch || finished) return;
      finish("failed", -1, error.message);
    };
    child.on("close", connectionCloseHandler);
    child.on("error", connectionErrorHandler);
  };
  attachConnection();

  let agentCaps: any = {};
  let authMethods: AcpAuthMethod[] = [];
  let authenticationAttempted = false;
  let agentInfo: { name?: string; version?: string } | undefined;

  const applyInitialize = (init: any) => {
    agentCaps = init?.agentCapabilities ?? {};
    authMethods = Array.isArray(init?.authMethods) ? init.authMethods : [];
    // ACP-compliant adapters (codex-acp, ...) expose { name, version } under
    // agentInfo. Others (grok-acp, ...) omit agentInfo and stash the version in
    // _meta.agentVersion instead; fall back to both so every adapter is logged.
    const info = init?.agentInfo;
    const meta = init?._meta;
    if (args.adapter === "pi-acp") {
      piStructuredStatus = meta?.piAcp?.lifecycleStatusVersion === 1;
      piTurn = meta?.piAcp?.promptOutcomeVersion === 1 ? undefined : new PiTurnTracker();
    }
    const agentName =
      typeof info?.name === "string"
        ? info.name
        : typeof info?.title === "string"
          ? info.title
          : undefined;
    const agentVersion =
      typeof info?.version === "string"
        ? info.version
        : typeof meta?.agentVersion === "string"
          ? meta.agentVersion
          : undefined;
    agentInfo =
      agentName || agentVersion ? { name: agentName, version: agentVersion } : undefined;
    recordRuntimeAgentVersion(args.adapter, agentVersion, args.binary);
    logMain().info("acp", "agent initialized", {
      adapter: args.adapter,
      sessionId: args.sessionId,
      ...(agentName ? { agentName } : {}),
      ...(agentVersion ? { agentVersion } : {})
    });
  };

  const stopAcpConnectionForAuthentication = async () => {
    const stoppingChild = child;
    detachConnection();
    for (const waiter of pending.values()) {
      waiter.reject(new Error("ACP connection restarting for authentication."));
    }
    pending.clear();
    await new Promise<void>((resolve) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      stoppingChild.once("close", done);
      setTimeout(done, 2000);
      try {
        killProcessTree(stoppingChild, "term");
      } catch {
        done();
      }
    });
  };

  const clearWarmSessionState = () => {
    warmSessionReused = false;
    if (!warmConnection) return;
    warmConnection.stopIdle?.();
    warmConnection.startIdle = undefined;
    warmConnection.stopIdle = undefined;
    warmConnection.sessionId = undefined;
    warmConnection.sessionSetup = undefined;
    warmConnection.pendingAskQuestion = undefined;
  };

  const restartAndInitialize = async () => {
    const restarted = await restartAgent();
    child = restarted.child;
    if (warmConnection) {
      warmConnection.child = child;
      warmConnection.initialize = undefined;
    }
    clearWarmSessionState();
    pid = restarted.pid;
    activeAcpSessionId = undefined;
    promptStarted = false;
    promptHadContent = false;
    turnHadLiveAgentChunk = false;
    sessionWasResumed = false;
    sessionSetupConfigOptions = [];
    sessionHasNativeModeConfigOption = false;
    updateRunningProcess();
    attachConnection();
    const init = await request(buildInitializeRequest(nextId()));
    if (warmConnection) warmConnection.initialize = init;
    if (init?.protocolVersion !== 1) {
      throw new Error(
        `Unsupported ACP protocol version ${String(init?.protocolVersion ?? "missing")}; FreeBuddy supports version 1.`
      );
    }
    applyInitialize(init);
  };

  const waitForSessionServiceRetryDelay = async (delayMs: number) => {
    if (
      delayMs <= 0 ||
      finished ||
      cancellationRequested ||
      yieldRequested ||
      connectionClosed()
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      const targetChild = child;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        targetChild.off("close", done);
        resolve();
      };
      const timer = setTimeout(done, delayMs);
      targetChild.once("close", done);
    });
  };

  const establishSessionAttempt = async () => {
    const emitSetupItems = (result: any) => {
      if (!activeAcpSessionId) return;
      sessionHasNativeModeConfigOption = hasAcpModeConfigOption(result);
      const items = acpSessionSetupToItems(activeAcpSessionId, result).map(
        (item) => item.kind === "config-options"
          ? {
              ...item,
              options: mergeCliByokModelOption(
                args.agentId,
                args.adapter,
                item.options,
                args.configOptionOverrides?.model
              )
            }
          : item
      );
      sessionSetupConfigOptions =
        items.find((item) => item.kind === "config-options")?.options ?? [];
      if (items.length) emit({ type: "items", items });
    };

    sessionWasResumed = false;
    sessionSetupConfigOptions = [];
    sessionHasNativeModeConfigOption = false;
    warmSessionReused = false;
    if (
      shouldSkipWarmSessionLoad({
        adapter: args.adapter,
        agentInfo,
        warmSessionId: warmConnection?.sessionId,
        requestedToolSessionId
      })
    ) {
      activeAcpSessionId = warmConnection!.sessionId!;
      warmSessionReused = true;
      appendLog(
        logStream,
        "system",
        `reusing warm ACP session ${activeAcpSessionId}; skipping session/load`
      );
      if (warmConnection?.sessionSetup) {
        emitSetupItems(warmConnection.sessionSetup);
      }
      return;
    }
    const sessionStartMode = selectAcpSessionStartMode(
      requestedToolSessionId,
      agentCaps
    );
    if (sessionStartMode === "load") {
      const loaded = await request(
        buildSessionLoadRequest(
          nextId(),
          requestedToolSessionId!,
          args.cwd,
          mcpServers,
          sessionMeta
        )
      );
      activeAcpSessionId = requestedToolSessionId!;
      sessionWasResumed = true;
      if (warmConnection) warmConnection.sessionSetup = loaded;
      emitSetupItems(loaded);
    } else if (sessionStartMode === "resume") {
      const resumed = await request(
        buildSessionResumeRequest(
          nextId(),
          requestedToolSessionId!,
          args.cwd,
          mcpServers,
          sessionMeta
        )
      );
      activeAcpSessionId = requestedToolSessionId!;
      sessionWasResumed = true;
      if (warmConnection) warmConnection.sessionSetup = resumed;
      emitSetupItems(resumed);
    } else {
      const created = await request(
        buildSessionNewRequest(nextId(), args.cwd, mcpServers, sessionMeta)
      );
      activeAcpSessionId = created?.sessionId ?? created?.session_id;
      if (warmConnection) warmConnection.sessionSetup = created;
      emitSetupItems(created);
    }
  };

  const establishSession = async () => {
    const retryDelaysMs = sessionServiceRetryDelaysMs;
    const totalAttempts = 1 + retryDelaysMs.length;
    for (let attempt = 0; ; attempt++) {
      try {
        await establishSessionAttempt();
        return;
      } catch (sessionErr) {
        if (
          attempt >= retryDelaysMs.length ||
          finished ||
          cancellationRequested ||
          yieldRequested ||
          connectionClosed() ||
          !isTransientSessionServiceInitError(sessionErr)
        ) {
          throw sessionErr;
        }
        const delayMs = Math.max(0, retryDelaysMs[attempt] ?? 0);
        appendLog(
          logStream,
          "system",
          `transient ACP session service init failure on attempt ${attempt + 1}/${totalAttempts}` +
            `${requestedToolSessionId ? ` (retaining session ${requestedToolSessionId})` : ""}; ` +
            `retrying in ${delayMs}ms: ${formatAcpRpcError(sessionErr)}`
        );
        await waitForSessionServiceRetryDelay(delayMs);
        if (
          finished ||
          cancellationRequested ||
          yieldRequested ||
          connectionClosed()
        ) {
          throw sessionErr;
        }
      }
    }
  };

  const syncSessionMetadataFromList = async () => {
    if (cancellationRequested || connectionClosed() ||
        !agentCaps?.sessionCapabilities?.list || !activeAcpSessionId) return;
    try {
      const listed = await request(buildSessionListRequest(nextId(), args.cwd), CLEANUP_REQUEST_TIMEOUT_MS);
      const items = acpSessionListToItems(activeAcpSessionId, listed);
      if (items.length) emit({ type: "items", items });
    } catch {
      /* best-effort */
    }
  };

  const runPromptOnSession = async () => {
    if (!fileCapture && !remoteIsolated && args.conversationId && args.cwd) {
      fileCapture = prepareTurnFileCapture({ conversationId: args.conversationId, taskId: args.sessionId,
        roots: [args.cwd, ...(args.workspaceRoots ?? [])] }).catch(error => {
        logMain().warn("acp", "file baseline capture failed", { sessionId: args.sessionId, error: String(error) });
        return undefined;
      });
    }
    await fileCapture;
    if (finished || cancellationRequested) return;
    emit({
      type: "items",
      items: [{ kind: "session", sessionId: activeAcpSessionId! }]
    });
    promptStarted = true;
    piTurn?.reset();
    promptHadContent = false;
    turnHadTerminalError = false;
    turnTerminalErrorMessage = undefined;
    turnHadLiveAgentChunk = false;
    inactivityReprieves = 0;
    activeToolCallIds.clear();
    activeToolNames.clear();
    observedYieldCalls.clear();
    toolActivity.clear();
    // Replay suppression remains active on resumed sessions until the first
    // live chunk or non-replayed tool call signals real generation.
    armInactivityTimer();
    try {
      const promptResult = await request(
        buildSessionPromptRequest(
          nextId(),
          activeAcpSessionId!,
          backgroundExecutionPrompt(activePrompt, process.platform),
          args.promptAttachments
        )
      );
      const resultItems = acpPromptResultToItems(promptResult);
      appendLog(logStream, "system", `ACP prompt result stopReason=${String(promptResult?.stopReason ?? "unknown")} activeTools=${activeToolCallIds.size}`);
      hasPromptUsage ||= resultItems.some(item => item.kind === "usage" && item.usageScope === "turn" &&
        item.inputTokens !== undefined && item.outputTokens !== undefined);
      if (promptResult?.stopReason === "cancelled") {
        cancellationRequested = true;
        metrics?.requestOutcome("cancelled");
      }
      metrics?.observe(resultItems);
      const terminalError = resultItems.find(
        (item) => item.kind === "error" && item.terminal === true
      );
      if (terminalError?.kind === "error") {
        turnHadTerminalError = true;
        turnTerminalErrorMessage = terminalError.message;
      }
      if (resultItems.length) {
        emit({ type: "items", items: resultItems });
      }
      if (promptResult?.stopReason === "max_tokens" || promptResult?.stopReason === "max_turn_requests") {
        throw new Error(getLanguage().startsWith("zh")
          ? (promptResult.stopReason === "max_tokens"
            ? "输出达到长度上限，本轮未完成。请继续会话或调整模型输出限制。"
            : "本轮达到请求次数上限，任务尚未完成。请继续会话。")
          : (promptResult.stopReason === "max_tokens"
            ? "The output limit was reached; the turn did not complete. Continue the conversation or adjust the model output limit."
            : "The request limit was reached; the task did not complete. Continue the conversation."));
      }
    } finally {
      collectPiUsage();
      disarmInactivityTimer();
    }
    if (piTurn && !finished && !yieldRequested && !cancellationRequested) {
      const outcome = piUsageReader?.lastAssistantOutcome;
      appendLog(logStream, "system", `Pi completion outcome=${JSON.stringify(outcome ?? { nativeUnavailable: true })}`);
      const completionError = piTurn.completionError(outcome, getLanguage().startsWith("zh"));
      if (completionError) throw new Error(completionError);
      if (activeToolCallIds.size) throw new Error(getLanguage().startsWith("zh")
        ? "Pi 结束时仍有工具调用未完成，本轮未完成。"
        : "Pi ended with unfinished tool calls; the turn did not complete.");
    }
  };

  const authRequiredError = (methods: AcpAuthMethod[]) => {
    const preferredId = args.configOptionOverrides?.provider;
    const selected = selectAcpAuthMethod(methods, agentCommand.env, preferredId);
    const method = selected ?? methods[0];
    const label = method?.name ? ` (${method.name})` : "";
    const unsupportedType =
      method?.type && method.type !== "agent"
        ? ` The agent requested unsupported ${method.type} authentication.`
        : "";
    return new Error(
      `Authentication required${label}.${unsupportedType} Log in to this agent from your terminal, then retry the task.`
    );
  };

  const chooseAuthMethod = async (
    methods: AcpAuthMethod[]
  ): Promise<AcpAuthMethod> => {
    const automatic = selectAcpAuthMethod(methods, agentCommand.env);
    if (automatic) return automatic;

    const supported = methods.filter(
      (method) =>
        typeof method?.id === "string" &&
        method.id.length > 0 &&
        (method.type == null ||
          method.type === "agent" ||
          method.type === "terminal")
    );
    if (supported.length < 2) throw authRequiredError(methods);

    const requestId = randomUUID();
    return new Promise<AcpAuthMethod>((resolve, reject) => {
      registerAuthenticationResolver(args.sessionId, requestId, (decision) => {
        emit({ type: "authentication-resolved", requestId });
        if (decision.outcome !== "selected") {
          reject(new Error("Authentication cancelled."));
          return;
        }
        const selected = supported.find(
          (method) => method.id === decision.methodId
        );
        if (!selected) {
          reject(new Error("The selected authentication method is unavailable."));
          return;
        }
        resolve(selected);
      });
      emit({
        type: "authentication",
        request: {
          requestId,
          sessionId: args.sessionId,
          agentName: args.agentName,
          methods: supported.map((method) => ({
            methodId: method.id,
            name: method.name ?? method.id,
            ...(method.description ? { description: method.description } : {})
          }))
        }
      });
    });
  };

  const authenticate = async (methods: AcpAuthMethod[]) => {
    const method = credentialFileLoginMethod(await chooseAuthMethod(methods));
    authenticationAttempted = true;
    appendLog(
      logStream,
      "system",
      `authenticating with ACP method ${method.id}`
    );
    if (method.type === "terminal") {
      if (getCallerUserId() && !isCallerAdmin()) {
        throw new Error(
          "Remote interactive agent login is disabled. Configure the agent on the FreeBuddy desktop first."
        );
      }
      await stopAcpConnectionForAuthentication();
      await runAuthenticationTerminal({
        sessionId: args.sessionId,
        agentName: args.agentName,
        method,
        command: agentCommand,
        emit
      });
      await restartAndInitialize();
      // Disk-credential logins such as `comate-acp --login` have no
      // `authenticate` RPC. Calling it fails the turn after a successful login.
      if (!skipsAuthenticateRpc(method)) {
        await request(buildAuthenticateRequest(nextId(), method.id));
      }
      return true;
    }
    if (remoteIsolated && args.adapter.includes("grok")) {
      throw authRequiredError(methods);
    }
    await request(buildAuthenticateRequest(nextId(), method.id));
    return false;
  };

  const isAuthenticationRequiredError = (err: unknown) => {
    const e = err as Error & { code?: number; data?: unknown };
    const eData = e?.data as Record<string, unknown> | undefined;
    if (eData?.codexErrorInfo === "usageLimitExceeded") return false;
    if (/usageLimitExceeded|hit\s+your\s+usage\s+limit/i.test(String(e?.message ?? err))) {
      return false;
    }
    if (e?.code === -32000) return true;
    if (e?.code === 401 || e?.code === 403) return true;
    const message = String(e?.message ?? err);
    if (isAcpMissingCredentialMessage(message)) return true;
    return /\b(auth|unauthorized|unauthenticated|login|credential|api key|subscription)\b/.test(
      message.toLowerCase()
    );
  };

  const isContextWindowError = (err: unknown) => {
    const message = String((err as Error)?.message ?? err).toLowerCase();
    return /context window|context length|input exceeds|prompt is too long|too many tokens/.test(
      message
    );
  };

  const abandonStaleToolSession = (sessionId: string, err: unknown) => {
    const detail = (err as Error)?.message || String(err);
    appendLog(
      logStream,
      "system",
      `saved ACP session unavailable (${sessionId}); starting a fresh session: ${detail}`
    );
    emit({
      type: "stderr",
      content:
        "Previous agent session is no longer available; starting a fresh session."
    });
    if (toolSessionScope) {
      try {
        clearToolSession(args.agentId, toolSessionScope);
      } catch {
        /* best-effort */
      }
    }
    requestedToolSessionId = undefined;
    activeAcpSessionId = undefined;
    sessionWasResumed = false;
    sessionSetupConfigOptions = [];
    sessionHasNativeModeConfigOption = false;
    clearWarmSessionState();
  };

  try {
    const init = warmConnection?.initialize ?? await request(buildInitializeRequest(nextId()));
    if (warmConnection) warmConnection.initialize = init;
    if (init?.protocolVersion !== 1) {
      throw new Error(
        `Unsupported ACP protocol version ${String(init?.protocolVersion ?? "missing")}; FreeBuddy supports version 1.`
      );
    }
    applyInitialize(init);

    // Browser bridges back into the desktop renderer over localhost
    // and launches an Electron child process. Remote WebUI callers use the
    // authenticated HTTP Browser endpoints instead, so do not expose this
    // desktop-only capability to isolated remote users.
    // Pass client tools to adapters that accept session-scoped MCP servers.
    if (adapterAcceptsClientMcpServers(args.adapter)) {
      if (args.conversationId && !remoteIsolated) {
        const browserInput = {
          taskSessionId: args.sessionId, conversationId: args.conversationId,
          // Preserve the user's explicit workspace boundary.
          cwd: args.cwd ?? "", webContents,
        };
        const previousRunId = warmConnection?.previousRunId;
        const rebound = warmConnection?.browserServer && previousRunId &&
          rebindBrowserToolSession(previousRunId, browserInput);
        const browserServer = rebound ? warmConnection!.browserServer! : await registerBrowserToolSession(browserInput);
        if (warmConnection) warmConnection.browserServer = browserServer;
        mcpServers.push(browserServer);
      }
      if (args.conversationId) {
        const conv = getConversation(args.conversationId);
        const isGameSession =
          conv?.kind === "game" ||
          args.skills?.some((s) => s.id === "game-arena" || s.name === "game-arena");
        if (isGameSession) {
          const gameType = (conv?.metadata?.gameType as any) || "gomoku";
          mcpServers.push(
            await registerGameToolSession({
              taskSessionId: args.sessionId,
              conversationId: args.conversationId,
              gameType,
              webContents
            })
          );
        }
      }
      if (args.skills?.length) {
        mcpServers.push(registerSkillToolSession(args.sessionId, args.skills));
      }
      if (args.agentId === BUTLERBUDDY_AGENT_ID && !remoteIsolated) {
        mcpServers.push(
          await registerButlerToolSession({
            taskSessionId: args.sessionId,
            agentId: args.agentId,
            userId: getCallerUserId(),
            webContents
          })
        );
      }
      if (args.delegation) {
        mcpServers.push(
          await registerDelegateToolSession({
            taskSessionId: args.sessionId,
            runId: args.delegation.runId,
            parentEventId: args.delegation.parentEventId,
            depth: args.delegation.depth,
            selfAgentId: args.delegation.selfAgentId,
            selfLabel: args.delegation.selfLabel,
            ownerId: getCallerUserId(),
            webContents
          })
        );
      }
      if (args.contextReferences?.length) {
        const previousRunId = warmConnection?.previousRunId;
        const rebound = Boolean(
          warmConnection?.contextServer &&
            previousRunId &&
            rebindContextToolSession(previousRunId, args.sessionId)
        );
        const contextServer = rebound
          ? warmConnection!.contextServer!
          : registerContextToolSession(args.sessionId, args.contextReferences);
        if (warmConnection) {
          warmConnection.contextServer = contextServer;
          if (!rebound && warmConnection.sessionId) {
            clearWarmSessionState();
          }
        }
        mcpServers.push(contextServer);
      } else if (warmConnection?.contextServer) {
        warmConnection.contextServer = undefined;
        if (warmConnection.sessionId) clearWarmSessionState();
      }
      const roots = (args.workspaceRoots ?? [])
        .map((root) => (typeof root === "string" ? root.trim() : ""))
        .filter(Boolean);
      if (roots.length > 1) {
        const primary = args.cwd || roots[0];
        mcpServers.push(
          await registerWorkspaceFsToolSession({
            taskSessionId: args.sessionId,
            roots,
            primary
          })
        );
      }
      // All DocStudio conversations — standalone window or embedded in the
      // main window — including their empty state, get the office engine's
      // create/edit/save tools. Normal (non doc-studio) conversations are
      // never affected.
      if (args.conversationId && !remoteIsolated) {
        const docStudioSurface = standaloneDocStudio ||
          getConversation(args.conversationId)?.kind === "doc-studio";
        const officeFile = resolveDocStudioOfficeFile(args.conversationId);
        if (officeFile || docStudioSurface) {
          const officeServer = await registerOfficeEngineToolSession(
            args.sessionId, args.conversationId, officeFile ?? ""
          );
          if (officeServer) {
            officeFileForSession = officeFile;
            mcpServers.push(officeServer);
          } else if (standaloneDocStudio) {
            throw new Error("Office engine is unavailable. Download it in Settings > About before using DocStudio AI.");
          }
          // Embedded main-window runs skip silently: the chat stays usable and
          // the embedded preview surfaces engineUnavailable on its own.
        }
      }
    }

    // Merge user-configured MCP servers (after built-in servers for priority).
    // Read directly from the database so a mid-conversation selection change
    // takes effect on the next message. Delegated sub-agents and workflow
    // steps keep the parent conversation id but must not inherit that selection.
    if (adapterAcceptsClientMcpServers(args.adapter) && canUseHostMcp()) {
      const resolved = await resolveConversationUserMcpServers({
        conversationId: args.conversationId,
        cwd: args.cwd,
        delegation: args.delegation,
        toolSessionScope: args.toolSessionScope
      });
      if (resolved.servers.length > 0 || resolved.skipped.length > 0) {
        const takenNames = new Set(mcpServers.map((server) => server.name.toLowerCase()));
        for (const server of resolved.servers) {
          const name = uniqueUserMcpServerName(server.name, takenNames);
          if (name !== server.name) {
            appendLog(
              logStream,
              "system",
              `mcp server renamed to avoid collision: ${server.name} -> ${name}`
            );
          }
          takenNames.add(name.toLowerCase());
          mcpServers.push({ ...server, name });
        }
        mcpSecretValues.push(...resolved.secretValues);
        if (resolved.servers.length) {
          appendLog(
            logStream,
            "system",
            `user mcp servers=${resolved.servers.map((s) => s.name).join(",")}`
          );
        }
        for (const skipped of resolved.skipped) {
          appendLog(
            logStream,
            "system",
            `mcp server skipped (${skipped.reason}): ${skipped.name}`
          );
        }
      }
    }

    if (mcpServers.length) {
      appendLog(
        logStream,
        "system",
        `mcp servers=${mcpServers.map((server) => server.name).join(",")} draftCwd=${args.cwd || "<none>"}`
      );
    }

    try {
      await establishSession();
    } catch (sessionErr) {
      if (
        !finished &&
        authMethods.length > 0 &&
        isAuthenticationRequiredError(sessionErr)
      ) {
        await authenticate(authMethods);
        await establishSession();
      } else if (
        !finished &&
        requestedToolSessionId &&
        isMissingSavedSessionError(sessionErr)
      ) {
        abandonStaleToolSession(requestedToolSessionId, sessionErr);
        await establishSession();
      } else {
        throw sessionErr;
      }
    }

    if (!activeAcpSessionId) {
      throw new Error("ACP agent did not return a sessionId");
    }

    const applyConfigOptionOverrides = async () => {
      const overrides = { ...(args.adapter === "agy-acp"
        ? antigravityConfigOverrides(args.configOptionOverrides, isAntigravityBridgeBinary(args.binary))
        : args.configOptionOverrides) };
      const resolvedMode = resolveClaudeAcpModeOverride({
        adapter: args.adapter,
        approvalMode: args.approvalMode,
        setupOptions: sessionSetupConfigOptions,
        requestedMode: overrides.mode
      });
      if (resolvedMode) {
        if (resolvedMode.value) {
          if (resolvedMode.modeOptionId !== "mode") delete overrides.mode;
          overrides[resolvedMode.modeOptionId] = resolvedMode.value;
        } else if (resolvedMode.clearRequestedMode) {
          delete overrides[resolvedMode.modeOptionId];
          delete overrides.mode;
        }
      }
      if (!overrides.model && args.adapter === "pi-acp") {
        const defaultPiModel = resolvePiByokDefaultModel(
          args.agentId,
          args.adapter
        );
        if (defaultPiModel) {
          overrides.model = defaultPiModel;
        }
      }
      if (!Object.keys(overrides).length || !activeAcpSessionId) return;
      const order = [
        "provider",
        "model",
        resolvedMode?.modeOptionId ?? "mode",
        "thought_level"
      ];
      const sortedOverrides = Object.entries(overrides).sort(([a], [b]) => {
        const ai = order.indexOf(a);
        const bi = order.indexOf(b);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return 0;
      });
      for (const [configId, value] of sortedOverrides) {
        if (!configId || value == null || value === "") continue;
        if (
          configId === "model" &&
          (args.adapter === "claude-agent-acp" || args.adapter === "claude") &&
          hasCliByokModels(args.agentId, args.adapter)
        ) {
          continue;
        }
        try {
          if (
            resolvedMode &&
            configId === resolvedMode.modeOptionId &&
            !sessionHasNativeModeConfigOption
          ) {
            await request(
              buildSessionSetModeRequest(nextId(), activeAcpSessionId, value)
            );
            sessionSetupConfigOptions = sessionSetupConfigOptions.map(
              (option) =>
                option.id === configId
                  ? {
                      ...option,
                      currentValue: value,
                      currentLabel:
                        option.values?.find((candidate) => candidate.id === value)
                          ?.name ?? value
                    }
                  : option
            );
            if (sessionSetupConfigOptions.length) {
              emit({
                type: "items",
                items: [
                  { kind: "config-options", options: sessionSetupConfigOptions }
                ]
              });
            }
            continue;
          }
          const result = await request(
            buildSessionSetConfigOptionRequest(
              nextId(),
              activeAcpSessionId,
              configId,
              value
            )
          );
          const setupItems = acpSessionSetupToItems(activeAcpSessionId, {
            sessionId: activeAcpSessionId,
            ...(result && typeof result === "object" ? result : {})
          });
          if (configId === "model") {
            const actualModel = setupItems
              .find((item) => item.kind === "config-options")
              ?.options.find(
                (option) =>
                  option.id === "model" ||
                  (option.category === "model" && option.id !== "provider")
              )?.currentValue;
            if (
              actualModel &&
              !acpModelSelectionMatches(args.adapter, actualModel, value)
            ) {
              throw new Error(
                `agent kept ${actualModel} after selecting ${value}`
              );
            }
          }
          const items = setupItems
            .filter((item) => item.kind === "config-options")
            .map((item) => item.kind === "config-options"
              ? {
                  ...item,
                  options: mergeCliByokModelOption(
                    args.agentId,
                    args.adapter,
                    item.options,
                    args.configOptionOverrides?.model
                  )
                }
              : item
            );
          if (items.length) {
            const updatedOptions = items.find(
              (item) => item.kind === "config-options"
            )?.options;
            if (updatedOptions) sessionSetupConfigOptions = updatedOptions;
            emit({ type: "items", items });
          }
        } catch (err) {
          const message = (err as Error)?.message || String(err);
          appendLog(
            logStream,
            "system",
            `set_config_option failed id=${configId}: ${message}`
          );
          emit({
            type: "stderr",
            content: `Failed to set config option ${configId}: ${message}`
          });
          // A failed model switch would send the prompt to the wrong provider
          // model. Other optional config controls remain best-effort.
          if (configId === "model") {
            throw new Error(`Failed to select model ${value}: ${message}`);
          }
        }
      }
    };

    await applyConfigOptionOverrides();
    const initialPromptResumedSession = sessionWasResumed;
    try {
      await runPromptOnSession();
    } catch (promptErr) {
      if (yieldRequested) {
        // session/cancel rejects the outstanding prompt request. This is an
        // intentional park, not an agent failure or a context/auth retry.
      } else if (nonRetryableUpstreamError) {
        throw new Error(nonRetryableUpstreamError);
      } else if (!finished && !contextResetAttempted && isContextWindowError(promptErr)) {
        contextResetAttempted = true;
        const exhaustedSessionId = activeAcpSessionId;
        appendLog(
          logStream,
          "system",
          `context window exceeded; starting a fresh ACP session${
            exhaustedSessionId ? ` from ${exhaustedSessionId}` : ""
          }`
        );
        if (exhaustedSessionId && agentCaps?.sessionCapabilities?.close) {
          try {
            await request(buildSessionCloseRequest(nextId(), exhaustedSessionId), CLEANUP_REQUEST_TIMEOUT_MS);
          } catch {
            /* best-effort */
          }
        }
        requestedToolSessionId = undefined;
        activeAcpSessionId = undefined;
        clearWarmSessionState();
        activePrompt = [
          args.prompt.trimEnd(),
          "",
          contextResetInstruction()
        ].join("\n");
        await establishSession();
        await applyConfigOptionOverrides();
        try {
          await runPromptOnSession();
        } catch (resetErr) {
          // A fresh session may still overflow (e.g. the prompt alone exceeds
          // the model's window). Surface a friendly error instead of the raw
          // ACP failure, since the reset path is already exhausted.
          if (!finished && isContextWindowError(resetErr)) {
            throw contextWindowExceededAfterResetError(resetErr);
          }
          throw resetErr;
        }
      } else if (
        !finished &&
        !promptHadContent &&
        authMethods.length > 0 &&
        isAuthenticationRequiredError(promptErr)
      ) {
        const restarted = await authenticate(authMethods);
        if (restarted) {
          await establishSession();
          await applyConfigOptionOverrides();
        }
        await runPromptOnSession();
      } else {
        throw promptErr;
      }
    }
    if (yieldRequested || finished) return;
    if (nonRetryableUpstreamError) {
      throw new Error(nonRetryableUpstreamError);
    }
    if (turnTerminalErrorMessage) {
      throw new Error(turnTerminalErrorMessage);
    }

    if (
      !finished &&
      !cancellationRequested &&
      shouldRetryEmptyResumedDshTurn({
        adapter: args.adapter,
        resumed: initialPromptResumedSession,
        promptHadContent,
        resetAttempted: emptySessionResetAttempted
      })
    ) {
      emptySessionResetAttempted = true;
      const emptySessionId = activeAcpSessionId;
      appendLog(
        logStream,
        "system",
        `saved DeepSeek ACP session returned an empty turn; starting a fresh session${
          emptySessionId ? ` from ${emptySessionId}` : ""
        }`
      );
      emit({
        type: "stderr",
        content:
          "Previous DeepSeek session returned no output; retrying once in a fresh session."
      });
      if (toolSessionScope) {
        try {
          clearToolSession(args.agentId, toolSessionScope);
        } catch {
          /* best-effort */
        }
      }
      requestedToolSessionId = undefined;
      activeAcpSessionId = undefined;
      sessionWasResumed = false;
      clearWarmSessionState();
      activePrompt = [
        args.prompt.trimEnd(),
        "",
        emptySessionResetInstruction()
      ].join("\n");
      await establishSession();
      await applyConfigOptionOverrides();
      await runPromptOnSession();
      if (nonRetryableUpstreamError) {
        throw new Error(nonRetryableUpstreamError);
      }
    }
    if (yieldRequested || finished) return;
    await syncSessionMetadataFromList();
    if (yieldRequested || finished) return;

    if (!promptHadContent && !finished && !cancellationRequested) {
      const resumedOrWarm = warmSessionReused || initialPromptResumedSession;
      clearWarmSessionState();
      const emptyTurnError = emptyAcpTurnErrorMessage({
        adapter: args.adapter,
        resumedOrWarm,
        pendingAskQuestion: previousTurnPendingAskQuestion,
        sessionId: activeAcpSessionId,
        language: getLanguage()
      });
      if (emptyTurnError) {
        appendLog(
          logStream,
          "system",
          `ACP resumed/warm turn returned no content (session=${activeAcpSessionId ?? "unknown"} pendingAskQuestion=${previousTurnPendingAskQuestion})`
        );
        throw new Error(emptyTurnError);
      }
    }

    // Some agents (e.g. kimi when signed out) let session creation succeed but
    // return an empty turn because the model layer is unauthenticated. If the
    // agent advertised auth methods and produced nothing, treat it as a missing
    // login rather than a silent success.
    if (!promptHadContent && authMethods.length > 0 && !finished && !cancellationRequested) {
      const isPiByok =
        args.adapter === "pi-acp" &&
        hasCliByokModels(args.agentId, args.adapter);
      if (!authenticationAttempted && !isPiByok) {
        const restarted = await authenticate(authMethods);
        if (restarted) {
          await establishSession();
          await applyConfigOptionOverrides();
        }
        await runPromptOnSession();
      }
      if (!promptHadContent) {
        if (isPiByok) {
          const model =
            args.configOptionOverrides?.model ??
            resolvePiByokDefaultModel(args.agentId, args.adapter);
          const piErr = findLastPiSessionErrorMessage(
            getDataDir(),
            activeAcpSessionId
          );
          const detail = piErr ? `: ${piErr}` : "";
          throw new Error(
            `The Pi agent completed the turn without producing output (model: ${
              model || "unknown"
            })${detail}. Please check your provider API key, base URL, or model quota.`
          );
        }
        const hasExistingCreds = recentStderr.some((line) =>
          /using existing credentials/i.test(line)
        );
        if (authenticationAttempted || hasExistingCreds) {
          const provider = args.configOptionOverrides?.provider;
          const model = args.configOptionOverrides?.model;
          const contextParts = [
            provider ? `provider: ${provider}` : "",
            model ? `model: ${model}` : ""
          ].filter(Boolean);
          const contextInfo =
            contextParts.length > 0 ? ` (${contextParts.join(", ")})` : "";
          throw new Error(
            `The agent completed the turn without producing output${contextInfo}. ` +
              `This usually indicates the selected model is unsupported for this provider, ` +
              `the account lacks a required subscription (such as ClinePass), or an upstream limit occurred. ` +
              `Please check your provider and model configuration.`
          );
        }
        throw authRequiredError(authMethods);
      }
    }

    const hasPendingAskQuestion = Array.from(activeToolNames.values()).some(
      (name) => name === "ask_question"
    );
    keepWarm = Boolean(warmConnection && parkConnection && activeAcpSessionId &&
      promptHadContent &&
      (warmConnection.initialize?._meta?.freebuddy?.persistentSession === true ||
        (isNativeAntigravityAcp(args.adapter, agentInfo) && agentCaps.loadSession)) && !cancellationRequested &&
      !connectionClosed() && !inactivityFired && !turnHadTerminalError);
    if (!keepWarm && !cancellationRequested && !connectionClosed() && agentCaps?.sessionCapabilities?.close) {
      try {
        await request(buildSessionCloseRequest(nextId(), activeAcpSessionId!), CLEANUP_REQUEST_TIMEOUT_MS);
      } catch {
        /* best-effort */
      }
    }
    appendLog(logStream, "system", keepWarm ? "prompt complete; retaining ACP connection" : "prompt complete; finalizing ACP turn");
    if (keepWarm && warmConnection && parkConnection) {
      detachConnection();
      warmConnection.child = child;
      warmConnection.requestId = requestId;
      warmConnection.sessionId = activeAcpSessionId;
      warmConnection.previousRunId = args.sessionId;
      warmConnection.pendingAskQuestion = hasPendingAskQuestion;
      if (
        args.conversationId &&
        isNativeAntigravityAcp(args.adapter, agentInfo) &&
        typeof createAcpIdleMonitor === "function"
      ) {
        const idleMonitor = createAcpIdleMonitor({
          child,
          conversationId: args.conversationId,
          acpSessionId: activeAcpSessionId!,
          agentId: args.agentId,
          agentName: args.agentName,
          adapter: args.adapter,
          binary: args.binary,
          approvalMode: args.approvalMode,
          ownerUserId: getCallerUserId(),
          webContents,
          running,
          activeToolCallIds
        });
        warmConnection.startIdle = idleMonitor?.startIdle;
        warmConnection.stopIdle = idleMonitor?.stopIdle;
      } else {
        warmConnection.startIdle = undefined;
        warmConnection.stopIdle = undefined;
      }
      finish("done", 0);
      await captureCompletion;
      parkConnection();
      return;
    }
    finish("done", 0);
    try {
      child.stdin.end();
    } catch {
      /* noop */
    }
    setTimeout(() => {
      if (child.exitCode == null && child.signalCode == null) {
        try {
          killProcessTree(child, "term");
        } catch {
          /* noop */
        }
      }
    }, 250);
  } catch (e) {
    if (yieldRequested) {
      finish("done", 0);
      return;
    }
    const msg = formatAcpRpcError(e);
    appendLog(logStream, "system", msg);
    try {
      child.stdin.end();
    } catch {
      /* noop */
    }
    finish("failed", -1, msg);
  } finally {
    detachStdinErrors?.();
    await captureCompletion;
  }
}
