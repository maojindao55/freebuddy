import { type ChildProcessByStdio } from "node:child_process";
import spawn from "cross-spawn";
import fs from "node:fs";
import path from "node:path";
import type { WebContents } from "electron";
import type { Readable, Writable } from "node:stream";
import { createHash } from "node:crypto";
import { authenticationExecutionEnv, backgroundExecutionEnv } from "./backgroundExecution.js";

import {
  buildCommand,
  buildDshAcpRuntimeDiagnostics,
  dshAcpKoffiGuardPath,
  dshAcpManagedRoot,
  dshAcpWindowsResiduePath,
  ensureDshAcpCwd,
  getAdapterDefinition,
  hasExplicitToolSessionArg,
  mergeNodeOptions,
  patchDshAcpRuntimeFromCommand,
  sanitizeCliAgentEnv,
  syncDshAcpManagedConfig
} from "./adapters.js";
import {
  ensurePiSettings,
  piLauncherDir,
  resolvePiAcpRuntime
} from "./piRuntime.js";
import { ensurePackagedPiRuntime } from "./piRuntimePackage.js";
import { runAcpAgent } from "./acpRuntime.js";
import { acpProcessPool, type AcpWarmConnection } from "./acpProcessPool.js";
import { unregisterBrowserToolSession } from "../browserToolService.js";
import { unregisterContextToolSession } from "../contextToolService.js";
import { getCallerUserId } from "./callerContext.js";
import { runLegacyCliAgent } from "./legacyRuntime.js";
import { getDataDir, getLogDir } from "./db.js";
import { applyManagedNodeEnvironment, ensureManagedNodeRuntime } from "./managedNodeRuntime.js";
import { updateRuntimeRun, waitForCodexToolchainAutoUpdate } from "./check.js";
import { safeSendToWebContents } from "./ipcSend.js";
import { getToolSession } from "./store.js";
import {
  appendLog,
  channelName,
  failTaskAfterStartupError,
  hasActiveRunsForAdapter,
  insertTask,
  markAdapterRunActive,
  setTaskPid,
  unmarkAdapterRunActive,
  updateTaskStatus,
  waitForCliRunCompletion,
  retryStartupTaskFailure,
  type CliEvent,
  type CliEventSink,
  type CliRunArgs,
  type Running
} from "./runtimeShared.js";
import { retainHeadlessConversationSendRecovery } from "./messageQueue.js";
import { getActiveAccountContext } from "./accounts/accountContext.js";
import { getConversationMcpServerIds } from "./conversations.js";
import { mcpConfigFingerprint } from "./mcpServers.js";
import { killProcessTree } from "./process-kill.js";
import {
  ensureCodexChatBridge,
  resolveClaudeByokSessionOptions,
  resolveCliByokEnv,
  resolvePiByokDefaultModel
} from "./store.js";
import { getSkillOwnershipRoots } from "./skills.js";
import {
  buildSkillAnnouncement,
  reconcileNativeSkillLinks
} from "./skillRuntime.js";
import { logMain } from "../debugLog.js";
import {
  cleanupSandboxCommand,
  isRemoteIsolatedCaller,
  prepareSandboxedSpawn,
  sandboxWorkingDirectory,
  shouldSandboxCurrentCaller,
  type SandboxedSpawn
} from "./sandboxRuntime.js";
import { isolateRemoteCwdForCaller } from "./remoteWorkspaceAccess.js";
import { clearSessionOwner } from "./sessionOwners.js";
import { RunMetricsCollector } from "./runMetricsCollector.js";
import { remoteAttachmentService } from "../remote/attachmentService.js";

/** Persist agent inline base64 images to generated media so references survive snapshots. */
function materializeInlineImages<T>(items: T[]): T[] {
  try {
    return remoteAttachmentService.materializeStreamItemsInlineImages(items);
  } catch {
    return items;
  }
}
import { resolveAntigravitySession } from "./antigravitySessions.js";
import { isAntigravityBridgeBinary } from "../shared/antigravity.js";

export { hasActiveRunsForAdapter };
export type { CliEvent, CliEventSink, CliRunArgs } from "./runtimeShared.js";

const running = new Map<string, Running>();
const capturedSessions = new Map<string, string>();

type StreamItemEntry = Extract<CliEvent, { type: "items" }>["items"][number];

/**
 * Coalesce consecutive high-frequency `items` events (ACP agent_message
 * chunks, tool calls, ...) into a single event flushed on a short timer or
 * before any non-items event. ACP agents can emit hundreds of small updates
 * per second; without batching every chunk triggers a renderer state update,
 * a React render and (in workflow mode) a synchronous DB write + full-message
 * reload. A 12.5 Hz visual update rate remains smooth for text streaming while
 * preventing several concurrent agents from collectively driving hundreds of
 * renderer updates per second.
 */
function createItemsBatchingEmit(
  send: (e: CliEvent) => void
): ((e: CliEvent) => void) & { flush: () => void } {
  const FLUSH_MS = 80;
  const MAX_BUFFER = 200;
  let buffer: StreamItemEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (buffer.length === 0) return;
    const items = buffer;
    buffer = [];
    send({ type: "items", items });
  };

  const emit = (e: CliEvent) => {
    if (e.type === "items" && e.items.length) {
      for (const it of e.items) buffer.push(it);
      if (buffer.length >= MAX_BUFFER) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        flush();
      } else if (timer === null) {
        timer = setTimeout(flush, FLUSH_MS);
      }
      return;
    }
    // Preserve ordering: flush pending items before a non-items event
    // (permission / done / error / started) so the renderer observes them
    // first, and so finalizeRun sees the complete item set on `done`.
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (buffer.length > 0) flush();
    send(e);
  };
  return Object.assign(emit, { flush });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepMergeJsonObjects(
  current: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const existing = next[key];
    next[key] =
      isPlainObject(existing) && isPlainObject(value)
        ? deepMergeJsonObjects(existing, value)
        : value;
  }
  return next;
}

function mergeJsonEnvValue(current: string | undefined, patch: string) {
  if (!current) return patch;
  try {
    const currentJson = JSON.parse(current);
    const patchJson = JSON.parse(patch);
    if (isPlainObject(currentJson) && isPlainObject(patchJson)) {
      return JSON.stringify(deepMergeJsonObjects(currentJson, patchJson));
    }
    return patch;
  } catch {
    return patch;
  }
}

export function mergeBuiltEnv(
  base: Record<string, string | undefined>,
  patch?: Record<string, string>
) {
  if (!patch) return sanitizeCliAgentEnv(base);
  const next: Record<string, string | undefined> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    next[key] =
      key === "OPENCODE_CONFIG_CONTENT" || key === "CODEX_CONFIG"
        ? mergeJsonEnvValue(next[key], value)
        : key === "NODE_OPTIONS"
          ? mergeNodeOptions(next[key], value)
          : value;
  }
  const sanitized = sanitizeCliAgentEnv(next);
  // Built commands may explicitly opt into Electron-as-Node (the bundled pi
  // runtime does when no user node is available). sanitize strips the
  // *inherited* value so Electron children of CLI agents never misbehave; an
  // explicit patch from buildCommand must still win.
  if (typeof patch.ELECTRON_RUN_AS_NODE === "string") {
    sanitized.ELECTRON_RUN_AS_NODE = patch.ELECTRON_RUN_AS_NODE;
  }
  return sanitized;
}

export async function cliRun(
  webContents: WebContents | null | undefined,
  args: CliRunArgs,
  onEvent?: CliEventSink,
  retainStartupTaskRecovery?: (recover: () => boolean) => void
): Promise<void> {
  const channel = channelName(args.sessionId);
  const send = createItemsBatchingEmit((e) => {
    const notifySink = () => {
      try {
        onEvent?.(e);
      } catch (error) {
        logMain().error("runtime", "CLI event sink failed", {
          sessionId: args.sessionId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    };
    if (e.type === "error" || e.type === "done") {
      // A terminal sink may synchronously release its claim and clear the owner.
      safeSendToWebContents(webContents, channel, e);
      notifySink();
    } else {
      notifySink();
      safeSendToWebContents(webContents, channel, e);
    }
  });
  const metrics = new RunMetricsCollector(args.sessionId, (runMetrics) => {
    send({ type: "items", items: [{ kind: "usage", runId: args.sessionId, runMetrics }] });
  });
  const emit = (event: CliEvent) => {
    if (event.type === "error") metrics.error();
    if (event.type === "done") metrics.finish(event.exitCode === 0 ? "done" : "failed");
    if (event.type === "items") {
      const items = event.items.map(item => item.kind === "usage"
        ? { ...item, runId: args.sessionId } : item);
      event = { ...event, items: materializeInlineImages(items) };
    }
    send(event);
  };
  metrics.emit();
  try {
    await runCliAgent(webContents, args, emit, metrics, retainStartupTaskRecovery);
  } catch (error) {
    metrics.error();
    metrics.finish("failed");
    send.flush();
    const active = running.get(args.sessionId);
    const processActive = Boolean(active && active.child.pid && active.child.exitCode == null && active.child.signalCode == null);
    try {
      failTaskAfterStartupError(args.sessionId, error instanceof Error ? error.message : String(error), processActive);
    } catch {
      if (!processActive) {
        const message = error instanceof Error ? error.message : String(error);
        try { retainStartupTaskRecovery?.(() => retryStartupTaskFailure(args.sessionId, message)); }
        catch { /* the shared accepted claim remains the fail-closed lock */ }
      }
    }
    if (!processActive) clearSessionOwner(args.sessionId);
    throw error;
  }
}

/** Headless variant waits for ACP and legacy runs to emit their terminal event. */
export function cliRunHeadless(args: CliRunArgs, onEvent: CliEventSink): Promise<void> {
  const retainTaskRecovery = args.conversationId
    ? (recover: () => boolean) => retainHeadlessConversationSendRecovery(
      { conversationId: args.conversationId!, sessionId: args.sessionId }, recover
    )
    : undefined;
  return waitForCliRunCompletion((sink) => cliRun(undefined, args, sink, retainTaskRecovery), onEvent);
}

async function runCliAgent(
  webContents: WebContents | null | undefined,
  args: CliRunArgs,
  emit: (event: CliEvent) => void,
  metrics: RunMetricsCollector,
  retainStartupTaskRecovery?: (recover: () => boolean) => void
): Promise<void> {
  markAdapterRunActive(args.sessionId, args.adapter);
  let delegatedRunCleanupToChild = false;
  let startupProcessStillActive = false;
  let spawnedChild: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
  try {
  const activeAccount = getActiveAccountContext(args.adapter) ?? { revision: 0 };
  const logFile = path.join(getLogDir(), `${args.sessionId}.jsonl`);
  let logStream: fs.WriteStream | null = null;
  try {
    logStream = fs.createWriteStream(logFile, { flags: "w" });
  } catch {
    /* best-effort */
  }

  const remoteIsolated = isRemoteIsolatedCaller();
  const readOnlyWorkspace = args.workspaceAccess === "read-only";
  // OS process sandbox is only for remote callers who enabled strictIsolation.
  // Local read-only reviewers stay unsandboxed so CLIs installed under AppData
  // can start; workspaceAccess still gates native skill mounts and, when the
  // process is already sandboxed, extra denyWrite on the workspace.
  const processSandboxed = shouldSandboxCurrentCaller();
  let toolSessionId: string | undefined;
  const toolSessionScope = args.toolSessionScope || args.cwd;
  const definition = getAdapterDefinition(args.adapter);
  const userControlsResume = hasExplicitToolSessionArg(args.adapter, args.extraArgs);
  if (
    args.resumeToolSession !== false &&
    !userControlsResume &&
    definition?.capabilities.toolSession
  ) {
    const prev = toolSessionScope
      ? getToolSession(args.agentId, toolSessionScope)
      : undefined;
    const accountMismatch = Boolean(
      activeAccount.accountId &&
        prev?.accountId &&
        prev.accountId !== activeAccount.accountId
    );
    if (!accountMismatch) {
      if (remoteIsolated) {
        // Renderer history can contain a desktop-owned ACP session id. Remote
        // callers may resume only the owner-scoped session stored server-side;
        // trusting a renderer-supplied id can load another user's cwd/config.
        if (prev?.adapter === args.adapter) {
          toolSessionId = prev.sessionId;
        }
      } else {
        toolSessionId = args.toolSessionId;
        if (!toolSessionId && prev?.adapter === args.adapter) {
          toolSessionId = prev.sessionId;
        }
      }
    }
  }

  insertTask(args, logFile, toolSessionId);
  logMain().info("runtime", "agent run start", {
    adapter: args.adapter,
    sessionId: args.sessionId,
    approvalMode: args.approvalMode ?? "default"
  });
  appendLog(
    logStream,
    "system",
    `start adapter=${args.adapter} approvalMode=${args.approvalMode ?? "default"} cwd=${args.cwd ?? "."} resume=${toolSessionId ?? "-"}`
  );

  // Wait until any installation replacing this agent's files has finished.
  // A failed background update is non-fatal and resolves this wait normally.
  await waitForCodexToolchainAutoUpdate(args.adapter);

  const skillSupport = definition?.capabilities.skills;
  let nativeSkillsMounted = false;
  if (
    !readOnlyWorkspace &&
    args.cwd &&
    args.skills &&
    skillSupport?.nativeDirs?.length
  ) {
    nativeSkillsMounted = reconcileNativeSkillLinks(
      args.cwd,
      skillSupport.nativeDirs,
      args.skills,
      getSkillOwnershipRoots()
    );
  }
  const effectiveArgs: CliRunArgs =
    args.announceSkills && args.skills?.length
      ? {
          ...args,
          prompt: buildSkillAnnouncement(args.prompt, args.skills, {
            nativeSkillsMounted
          })
        }
      : args;
  const withWorkspace: CliRunArgs =
    effectiveArgs.adapter === "dsh-acp"
      ? {
          ...effectiveArgs,
          cwd: ensureDshAcpCwd(effectiveArgs.cwd, getDataDir())
        }
      : effectiveArgs;
  if (withWorkspace.adapter === "dsh-acp") {
    syncDshAcpManagedConfig(getDataDir());
  }
  const isolatedCwd = remoteIsolated
    ? await isolateRemoteCwdForCaller(withWorkspace.cwd)
    : withWorkspace.cwd;
  const executionArgs: CliRunArgs = remoteIsolated
    ? { ...withWorkspace, cwd: sandboxWorkingDirectory(isolatedCwd) }
    : { ...withWorkspace, cwd: isolatedCwd };

  let built;
  try {
    await ensureManagedNodeRuntime(getDataDir());
    if (executionArgs.adapter === "pi-acp") {
      await ensurePackagedPiRuntime(getDataDir());
    }
    if (executionArgs.adapter === "agy-acp" && toolSessionId && !remoteIsolated &&
        !isAntigravityBridgeBinary(executionArgs.binary)) {
      const resolved = resolveAntigravitySession(toolSessionId);
      if (resolved.migrated) {
        appendLog(logStream, "system", `migrated Antigravity bridge session ${toolSessionId} to ${resolved.sessionId ?? "new session"}`);
        toolSessionId = resolved.sessionId;
      }
    }
    built = buildCommand({
      adapter: executionArgs.adapter,
      binary: executionArgs.binary,
      prompt: executionArgs.prompt,
      extraArgs: executionArgs.extraArgs,
      cwd: executionArgs.cwd,
      toolSessionId,
      workspaceRoots: args.workspaceRoots,
      nodeEnv: process.platform === "win32" ? { ...process.env, ...effectiveArgs.env } : undefined,
      dshAcpRuntimeRoot:
        executionArgs.adapter === "dsh-acp"
          ? dshAcpManagedRoot(getDataDir())
          : undefined,
      piDataDir:
        executionArgs.adapter === "pi-acp" ? getDataDir() : undefined
    });
    if (executionArgs.adapter === "dsh-acp") {
      patchDshAcpRuntimeFromCommand(built);
      const configIdx = built.args.findIndex(
        (arg) => arg === "--config" || arg === "-c"
      );
      const configPath =
        configIdx >= 0
          ? built.args[configIdx + 1]
          : built.args
              .find((arg) => arg.startsWith("--config=") || arg.startsWith("-c="))
              ?.split("=")
              .slice(1)
              .join("=");
      appendLog(
        logStream,
        "system",
        `dsh-acp runtime ${JSON.stringify(
          buildDshAcpRuntimeDiagnostics({
            runtimeRoot: dshAcpManagedRoot(getDataDir()),
            configPath,
            spawnBin: built.bin,
            spawnArgs: built.args
          })
        )}`
      );
    }
  } catch (e) {
    const msg = `build command failed: ${(e as Error)?.message || e}`;
    appendLog(logStream, "system", msg);
    emit({ type: "error", message: msg });
    emit({ type: "done", exitCode: -1 });
    clearSessionOwner(args.sessionId);
    updateTaskStatus(args.sessionId, "failed", -1, msg);
    updateRuntimeRun(args.adapter, msg);
    logStream?.end();
    return;
  }

  await ensureCodexChatBridge();
  const byokEnv = resolveCliByokEnv(
    args.agentId,
    args.adapter,
    args.configOptionOverrides?.model ?? built.env?.ANTHROPIC_MODEL
  );
  if (byokEnv && effectiveArgs.env?.FREEBUDDY_NODE_BIN) byokEnv.FREEBUDDY_NODE_BIN = effectiveArgs.env.FREEBUDDY_NODE_BIN;
  if (args.adapter === "pi-acp") {
    const defaultModel = resolvePiByokDefaultModel(args.agentId, args.adapter);
    if (defaultModel) {
      ensurePiSettings(getDataDir(), {
        defaultProvider: "freebuddy-relay",
        defaultModel: defaultModel.replace(/^freebuddy-relay\//, "")
      });
    }
  }
  const env = mergeBuiltEnv(
    mergeBuiltEnv(
      mergeBuiltEnv(
        applyManagedNodeEnvironment({ ...process.env, ...(effectiveArgs.env || {}) }, { install: true }),
        built.env
      ),
      activeAccount.env
    ),
    byokEnv
  );

  let spawnCommand: SandboxedSpawn = {
    bin: built.bin,
    args: built.args,
    env: backgroundExecutionEnv(env)
  };
  if (processSandboxed) {
    try {
      spawnCommand = await prepareSandboxedSpawn({
        adapter: executionArgs.adapter,
        bin: built.bin,
        args: built.args,
        cwd: executionArgs.cwd ?? process.cwd(),
        readOnlyWorkspace,
        env: spawnCommand.env,
        extraReadPaths: [
          ...(executionArgs.promptAttachments ?? []).map(
            (attachment) => attachment.path
          ),
          ...(executionArgs.skills ?? []).map((skill) => skill.rootPath),
          ...(executionArgs.adapter === "dsh-acp"
            ? [
                dshAcpManagedRoot(getDataDir()),
                dshAcpKoffiGuardPath(),
                dshAcpWindowsResiduePath() ?? ""
              ].filter(Boolean)
            : []),
          ...(executionArgs.adapter === "pi-acp"
            ? [
                resolvePiAcpRuntime().root ?? "",
                piLauncherDir(getDataDir()),
                path.join(getDataDir(), "pi-agent")
              ].filter(Boolean)
            : [])
        ]
      });
    } catch (error) {
      const msg = `sandbox setup failed: ${
        (error as Error)?.message || String(error)
      }`;
      appendLog(logStream, "system", msg);
      emit({ type: "error", message: msg });
      emit({ type: "done", exitCode: -1 });
      clearSessionOwner(args.sessionId);
      updateTaskStatus(args.sessionId, "failed", -1, msg);
      updateRuntimeRun(args.adapter, msg);
      logStream?.end();
      return;
    }
  }

  if (built.protocol !== "acp" && !built.promptViaStdin) metrics.promptSubmitted();
  const warmKey = webContents && built.protocol === "acp" && args.adapter === "agy-acp" && args.conversationId &&
      !processSandboxed && !remoteIsolated && !args.delegation && !userControlsResume && !args.butlerProactiveReply
    ? JSON.stringify([getCallerUserId(), webContents.id, args.conversationId, args.agentId, toolSessionScope]) : undefined;
  const mcpServerIds = args.conversationId ? getConversationMcpServerIds(args.conversationId) : [];
  const warmFingerprint = createHash("sha256").update(JSON.stringify({
    bin: spawnCommand.bin, args: spawnCommand.args, cwd: executionArgs.cwd,
    env: Object.entries(spawnCommand.env).sort(([a], [b]) => a.localeCompare(b)),
    access: executionArgs.workspaceAccess, approval: executionArgs.approvalMode,
    account: { accountId: activeAccount.accountId ?? null, revision: activeAccount.revision },
    mcpServerIds: mcpServerIds.slice().sort(),
    mcpConfig: mcpConfigFingerprint(mcpServerIds),
    skills: (executionArgs.skills ?? []).map(({ id, contentHash, rootPath }) =>
      ({ id, contentHash, rootPath })).sort((a, b) => a.id.localeCompare(b.id)),
    contextReferences: (executionArgs.contextReferences ?? []).map(
      ({ id, referenceType, createdAt, transcript }) => ({
        id,
        referenceType,
        createdAt,
        transcriptPath: transcript?.path ?? null
      })
    ),
  })).digest("hex");
  const reused = warmKey ? acpProcessPool.take(warmKey, warmFingerprint, toolSessionId) : undefined;
  const child = reused?.child ?? spawn(spawnCommand.bin, spawnCommand.args, {
    cwd: executionArgs.cwd,
    env: spawnCommand.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: process.platform === "win32"
  }) as ChildProcessByStdio<Writable, Readable, Readable>;
  spawnedChild = child;
  const attachSandboxStdin = (
    target: ChildProcessByStdio<Writable, Readable, Readable>,
    reset = false
  ) => {
    if (!spawnCommand.stdinPath) return;
    if (reset) fs.writeFileSync(spawnCommand.stdinPath, "");
    const stdin = fs.createWriteStream(spawnCommand.stdinPath, { flags: "a" });
    Object.defineProperty(target, "stdin", { value: stdin });
    target.once("close", () => stdin.end());
  };

  if (!reused) attachSandboxStdin(child);

  let resolved = false;
  let spawnFailure: Error | undefined;
  await new Promise<void>((resolve) => {
    const done = () => {
      if (!resolved) {
        resolved = true;
        resolve();
      }
    };
    if (reused) { done(); return; }
    const spawned = () => {
      child.off("error", spawnErrorListener);
      done();
    };
    const spawnErrorListener = (error: Error) => {
      spawnFailure = error;
      child.off("spawn", spawned);
      done();
    };
    child.once("spawn", spawned);
    child.once("error", spawnErrorListener);
  });

  if (spawnFailure) {
    const message = `spawn failed: ${spawnFailure.message}`;
    try { appendLog(logStream, "system", message); } catch { /* best-effort log write */ }
    try {
      failTaskAfterStartupError(args.sessionId, message, false);
    } catch {
      try {
        retainStartupTaskRecovery?.(() => retryStartupTaskFailure(args.sessionId, message));
      } catch {
        /* The shared accepted claim remains the fail-closed lock. */
      }
    }
    try { updateRuntimeRun(args.adapter, message); } catch { /* task/message recovery owns persistence */ }
    try {
      emit({ type: "error", message });
      emit({ type: "done", exitCode: -1 });
    } finally {
      // WebUI session routing needs the owner while the standard channel is broadcast.
      try { clearSessionOwner(args.sessionId); } catch { /* no process owner remains */ }
    }
    try { logStream?.end(); } catch { /* best-effort log close */ }
    if (processSandboxed) {
      try { cleanupSandboxCommand(); } catch { /* best-effort sandbox cleanup */ }
    }
    return;
  }

  const pid = child.pid ?? 0;
  if (!pid) {
    if (processSandboxed) cleanupSandboxCommand();
    return;
  }
  // Track the spawned child before ACP setup performs more asynchronous work.
  // If that setup throws, startup recovery can distinguish a lost process
  // from a process that is still alive.
  running.set(args.sessionId, { child, pid });
  setTaskPid(args.sessionId, pid);
  emit({ type: "started", pid });

  if (built.protocol === "acp") {
    const connection: AcpWarmConnection | undefined = warmKey ? reused ?? {
      child, adapter: args.adapter, fingerprint: warmFingerprint, conversationId: args.conversationId!, requestId: 0,
      dispose: () => {
        if (connection?.previousRunId) {
          unregisterBrowserToolSession(connection.previousRunId);
          unregisterContextToolSession(connection.previousRunId);
        }
        try { killProcessTree(connection?.child ?? child, "term"); } catch { /* already closed */ }
      },
    } : undefined;
    let parked = false;
    try {
      await runAcpAgent({
        child,
        webContents,
        args: executionArgs,
        pid,
        logStream,
        toolSessionId,
        toolSessionScope,
        running,
        capturedSessions,
        emit,
        metrics,
        warmConnection: connection,
        parkConnection: connection && warmKey ? () => {
          parked = true;
          acpProcessPool.put(warmKey, connection);
        } : undefined,
        agentCommand: {
          bin: spawnCommand.bin,
          args: spawnCommand.args,
          cwd: executionArgs.cwd,
          env: authenticationExecutionEnv(spawnCommand.env, env)
        },
        claudeAcpSessionOptions: resolveClaudeByokSessionOptions(
          args.agentId,
          args.adapter
        ),
        restartAgent: async () => {
          const restarted = spawn(spawnCommand.bin, spawnCommand.args, {
            cwd: executionArgs.cwd,
            env: spawnCommand.env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: process.platform === "win32"
          }) as ChildProcessByStdio<Writable, Readable, Readable>;
          attachSandboxStdin(restarted, true);
          await new Promise<void>((resolve, reject) => {
            restarted.once("spawn", resolve);
            restarted.once("error", reject);
          });
          const restartedPid = restarted.pid ?? 0;
          if (!restartedPid) {
            throw new Error("Restarted ACP agent did not report a process id.");
          }
          setTaskPid(args.sessionId, restartedPid);
          emit({ type: "started", pid: restartedPid });
          return { child: restarted, pid: restartedPid };
        }
      });
    } finally {
      if (connection && !parked) connection.dispose();
      if (processSandboxed) cleanupSandboxCommand();
    }
    return;
  }

  if (processSandboxed) child.once("close", cleanupSandboxCommand);
  delegatedRunCleanupToChild = true;
  child.once("close", () => unmarkAdapterRunActive(args.sessionId));
  runLegacyCliAgent({
    child,
    args: executionArgs,
    built,
    pid,
    logStream,
    toolSessionScope,
    running,
    capturedSessions,
    emit,
    metrics,
    resumed: Boolean(toolSessionId) || userControlsResume,
    retainTaskRecovery: retainStartupTaskRecovery
  });
  } catch (error) {
    const active = running.get(args.sessionId);
    if (spawnedChild && active?.child === spawnedChild) {
      if (spawnedChild.exitCode == null && spawnedChild.signalCode == null) {
        try { killProcessTree(spawnedChild, "term"); } catch { /* already closed */ }
        await waitForCliProcessExit(spawnedChild, 2_000);
      }
      if (spawnedChild.exitCode != null || spawnedChild.signalCode != null) running.delete(args.sessionId);
      else {
        startupProcessStillActive = true;
        spawnedChild.once("close", () => {
          if (running.get(args.sessionId)?.child === spawnedChild) running.delete(args.sessionId);
          try {
            failTaskAfterStartupError(args.sessionId, error instanceof Error ? error.message : String(error), false);
          } catch {
            const message = error instanceof Error ? error.message : String(error);
            try { retainStartupTaskRecovery?.(() => retryStartupTaskFailure(args.sessionId, message)); }
            catch { /* the shared accepted claim remains the fail-closed lock */ }
          }
          clearSessionOwner(args.sessionId);
          unmarkAdapterRunActive(args.sessionId);
        });
      }
    }
    throw error;
  } finally {
    if (!delegatedRunCleanupToChild && !startupProcessStillActive) {
      unmarkAdapterRunActive(args.sessionId);
    }
  }
}

export function cliKill(sessionId: string): boolean {
  const r = running.get(sessionId);
  if (!r) return false;
  try {
    r.cancel?.();
    killProcessTree(r.child, "term");
    if (process.platform !== "win32") {
      setTimeout(() => {
        const still = running.get(sessionId);
        if (still) {
          try {
            killProcessTree(still.child, "force");
          } catch {
            /* noop */
          }
        }
      }, 2000);
    }
    updateTaskStatus(sessionId, "killed");
    return true;
  } catch {
    return false;
  }
}

function waitForCliProcessExit(
  child: Running["child"],
  timeoutMs: number
): Promise<void> {
  if (child.exitCode != null || child.signalCode != null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off("close", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once("close", done);
  });
}

export async function shutdownCliProcesses(timeoutMs = 2000): Promise<void> {
  acpProcessPool.dispose();
  const entries = [...running.entries()];
  for (const [sessionId] of entries) cliKill(sessionId);
  await Promise.all(
    entries.map(([, entry]) => waitForCliProcessExit(entry.child, timeoutMs))
  );
}

/** Ask an ACP-backed agent to end its current turn successfully. */
export function cliYield(sessionId: string): boolean {
  const current = running.get(sessionId);
  if (!current?.yield) return false;
  try {
    current.yield();
    return true;
  } catch {
    return false;
  }
}
