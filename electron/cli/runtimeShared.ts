import fs from "node:fs";
import { type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { getDb } from "./db.js";
import { getCallerUserId } from "./callerContext.js";
import { broadcastEvent } from "../eventBus.js";
import type { CLIAdapterId } from "./adapters.js";
import type { AcpStreamItem } from "./acp.js";
import type { SkillSnapshot } from "./skillTypes.js";
import type { ConversationContextPayload } from "../shared/handoffTypes.js";
import { trackTelemetryEvent } from "../telemetry.js";
import {
  categorizeTelemetryError,
  normalizeTelemetryAdapter,
  telemetryDurationMs
} from "../telemetryPrivacy.js";
import { scheduleAgentUsageReconciliation } from "./usageReconciler.js";
import { linkAgentUsageSessionForTask } from "./usageStore.js";
import { redactsecrets } from "../shared/logSanitize.js";
import { formatLocalTimestamp } from "../shared/debugLogCore.js";
import { stripAgentLanguagePreference } from "./agentLanguage.js";
import { authenticationTerminalPendingCount, authenticationTerminalPendingSessionIds } from "./authenticationTerminalPending.js";
export { setAuthenticationTerminalPending } from "./authenticationTerminalPending.js";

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
  /** Enforced by the process sandbox for delegation roles that may not mutate the workspace. */
  workspaceAccess?: "read-only" | "read-write";
  configOptionOverrides?: Record<string, string>;
  showStderr?: boolean;
  resumeToolSession?: boolean;
  timeoutMs?: number;
  /** DB id of the user message for this prompt (ACP dedup). */
  userMessageId?: string;
  /** Known stream messageIds from prior assistant turns (replay suppression). */
  knownStreamMessageIds?: string[];
  /** Normalized text signatures of prior turns (replay suppression when messageIds are absent). */
  knownStreamContentSignatures?: string[];
  /**
   * Agent-chunk messageIds (text/thinking only) persisted from prior turns.
   * Empty for adapters (e.g. Qoder) that stream live without messageIds, which
   * enables replay-phase suppression on resumed sessions.
   */
  knownAgentStreamMessageIds?: string[];
  skills?: SkillSnapshot[];
  announceSkills?: boolean;
  contextReferences?: ConversationContextPayload[];
  /** When set, attach the freebuddy-delegate MCP so this agent can delegate in a delegation run. */
  delegation?: DelegationCliContext;
  /** Capsule label for the in-chat assistant bubble (e.g. step/title). */
  roleLabel?: string;
  /** True when the turn is an automatic proactive ButlerBuddy inbox follow-up. */
  butlerProactiveReply?: boolean;
}

export interface DelegationCliContext {
  runId: string;
  parentEventId: string;
  depth: number;
  selfAgentId: string;
  selfLabel: string;
}

export type CliPermissionOptionKind =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always"
  | string;

export interface CliPermissionOption {
  optionId: string;
  name?: string;
  kind?: CliPermissionOptionKind;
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

export type CliEvent =
  | { type: "started"; pid: number }
  | { type: "stdout"; content: string }
  | { type: "stderr"; content: string }
  | { type: "items"; items: AcpStreamItem[] }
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

export type CliEventSink = (event: CliEvent) => void;

/**
 * Main-process callers need the full process lifetime. Legacy CLI adapters
 * return from cliRun after installing child listeners, before the child emits
 * its terminal event; keep that existing cliRun contract for renderer callers.
 */
export async function waitForCliRunCompletion(
  start: (sink: CliEventSink) => Promise<void>,
  sink: CliEventSink
): Promise<void> {
  let started = false;
  let done = false;
  let resolveTerminal!: () => void;
  let sinkError: unknown;
  const terminal = new Promise<void>((resolve) => { resolveTerminal = resolve; });
  const observe: CliEventSink = (event) => {
    // A terminal event closes the stream even if persistence in the consumer
    // fails. Later output or duplicate terminal callbacks must not overwrite
    // the failure recovery path owned by that consumer.
    if (done) return;
    if (event.type === "started") started = true;
    if (event.type === "done") {
      done = true;
      resolveTerminal();
    }
    try {
      sink(event);
    } catch (error) {
      sinkError ??= error;
    }
  };

  await start(observe);
  if (!done && !started) {
    throw new Error("CLI runtime returned without starting or completing");
  }
  if (!done) await terminal;
  if (sinkError) throw sinkError;
}

export interface Running {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  pid: number;
  cancel?: () => void;
  /** End the current turn successfully without marking the task as killed. */
  yield?: () => void;
}

export function channelName(sessionId: string) {
  return `cli://${sessionId}`;
}

export function insertTask(
  args: CliRunArgs,
  logPath: string,
  toolSessionId?: string
) {
  const now = new Date().toISOString();
  const summary = stripAgentLanguagePreference(args.prompt || "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 60);
  getDb()
    .prepare(
      `INSERT INTO cli_tasks
         (id, agent_id, agent_name, adapter, status, cwd, prompt, prompt_summary,
          session_id, tool_session_id, log_path, started_at, owner_id,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      args.sessionId,
      args.agentId,
      args.agentName,
      args.adapter,
      args.cwd ?? null,
      args.prompt,
      summary,
      args.sessionId,
      toolSessionId ?? null,
      logPath,
      now,
      getCallerUserId(),
      now,
      now
    );
  if (toolSessionId) linkAgentUsageSessionForTask(args.sessionId);
  broadcastEvent("tasks://changed", { taskId: args.sessionId });
  trackTelemetryEvent("agent_run_started", {
    adapter: normalizeTelemetryAdapter(args.adapter),
    run_context: args.toolSessionScope?.startsWith("workflow:")
      ? "workflow"
      : "conversation",
    resumed_session: Boolean(toolSessionId),
    has_attachments: Boolean(args.promptAttachments?.length),
    attachment_count: args.promptAttachments?.length ?? 0,
    approval_mode: args.approvalMode ?? "default",
    has_workspace: Boolean(args.cwd)
  });
}

export function updateTaskStatus(
  id: string,
  status: "running" | "done" | "failed" | "killed",
  exitCode?: number | null,
  errorMessage?: string | null
) {
  const previous = getDb()
    .prepare(`SELECT adapter, status, started_at FROM cli_tasks WHERE id = ?`)
    .get(id) as
    | { adapter: string; status: string; started_at: string | null }
    | undefined;
  const now = new Date().toISOString();
  const endedAt = status === "running" ? null : now;
  getDb()
    .prepare(
      `UPDATE cli_tasks SET
         status = ?,
         exit_code = COALESCE(?, exit_code),
         error_message = COALESCE(?, error_message),
         ended_at = COALESCE(?, ended_at),
         updated_at = ?
       WHERE id = ?`
    )
    .run(status, exitCode ?? null, errorMessage ?? null, endedAt, now, id);
  broadcastEvent("tasks://changed", { taskId: id });
  if (status !== "running" && previous?.status === "running") {
    trackTelemetryEvent("agent_run_finished", {
      adapter: normalizeTelemetryAdapter(previous.adapter),
      status,
      duration_ms: telemetryDurationMs(previous.started_at ?? undefined),
      ...(typeof exitCode === "number" ? { exit_code: exitCode } : {}),
      ...(status === "failed"
        ? { error_category: categorizeTelemetryError(errorMessage) }
        : {})
    });
    scheduleAgentUsageReconciliation();
  }
}

/** Persist a child exit without replacing a terminal state already written by its owner. */
export function finishTaskAfterChildExit(
  id: string,
  exitCode: number
): "done" | "failed" | "killed" | "running" | undefined {
  const db = getDb();
  const previous = db
    .prepare("SELECT adapter, status, started_at FROM cli_tasks WHERE id = ?")
    .get(id) as
    | { adapter: string; status: string; started_at: string | null }
    | undefined;
  if (!previous) return undefined;
  if (previous.status === "killed") return "killed";
  if (previous.status !== "running") {
    return previous.status === "done" || previous.status === "failed"
      ? previous.status
      : undefined;
  }

  const status = exitCode === 0 ? "done" : "failed";
  const now = new Date().toISOString();
  const updated = db.prepare(`UPDATE cli_tasks SET
      status = ?, exit_code = COALESCE(?, exit_code),
      ended_at = COALESCE(?, ended_at), updated_at = ?
    WHERE id = ? AND status = 'running'`)
    .run(status, exitCode, now, now, id);
  if (!updated.changes) {
    const current = db.prepare("SELECT status FROM cli_tasks WHERE id = ?").get(id) as
      | { status: string }
      | undefined;
    return current?.status === "running" || current?.status === "done" ||
      current?.status === "failed" || current?.status === "killed"
      ? current.status
      : undefined;
  }

  trackTelemetryEvent("agent_run_finished", {
    adapter: normalizeTelemetryAdapter(previous.adapter),
    status,
    duration_ms: telemetryDurationMs(previous.started_at ?? undefined),
    exit_code: exitCode,
    ...(status === "failed"
      ? { error_category: categorizeTelemetryError(undefined) }
      : {})
  });
  scheduleAgentUsageReconciliation();
  broadcastEvent("tasks://changed", { taskId: id });
  return status;
}

/** Retry a child-exit task write only while the task is still running. */
export function retryTaskAfterChildExit(id: string, exitCode: number): boolean {
  try {
    return finishTaskAfterChildExit(id, exitCode) !== "running";
  } catch {
    return false;
  }
}

/** Mark only this run's still-running task failed when startup unwinds before a live process owns it. */
export function failTaskAfterStartupError(
  id: string,
  errorMessage: string,
  processActive: boolean
): boolean {
  if (processActive) return false;
  const previous = getDb().prepare("SELECT adapter, status, started_at FROM cli_tasks WHERE id = ?").get(id) as
    | { adapter: string; status: string; started_at: string | null }
    | undefined;
  if (!previous || previous.status !== "running") return false;
  const now = new Date().toISOString();
  const updated = getDb().prepare(`UPDATE cli_tasks SET status = 'failed', exit_code = -1,
      error_message = COALESCE(error_message, ?), ended_at = COALESCE(ended_at, ?), updated_at = ?
    WHERE id = ? AND status = 'running'`).run(errorMessage, now, now, id);
  if (!updated.changes) return false;
  trackTelemetryEvent("agent_run_finished", {
    adapter: normalizeTelemetryAdapter(previous.adapter),
    status: "failed",
    duration_ms: telemetryDurationMs(previous.started_at ?? undefined),
    exit_code: -1,
    error_category: categorizeTelemetryError(errorMessage)
  });
  scheduleAgentUsageReconciliation();
  broadcastEvent("tasks://changed", { taskId: id });
  return true;
}

/** Retry a confirmed-dead startup task write without changing an existing terminal state. */
export function retryStartupTaskFailure(id: string, errorMessage: string): boolean {
  try {
    const task = getDb().prepare("SELECT status FROM cli_tasks WHERE id = ?").get(id) as
      | { status: string }
      | undefined;
    if (!task || task.status !== "running") return true;
    return failTaskAfterStartupError(id, errorMessage, false);
  } catch {
    return false;
  }
}

export function setTaskPid(id: string, pid: number) {
  getDb().prepare(`UPDATE cli_tasks SET pid = ? WHERE id = ?`).run(pid, id);
}

export function setTaskToolSessionId(id: string, toolSessionId: string) {
  getDb()
    .prepare(`UPDATE cli_tasks SET tool_session_id = ?, updated_at = ? WHERE id = ?`)
    .run(toolSessionId, new Date().toISOString(), id);
  linkAgentUsageSessionForTask(id);
}

/** Cap a single log line so the main process never synchronously
 *  JSON.stringify + write a multi-megabyte blob (e.g. an inline video base64
 *  returned by the agent), which would freeze window/event handling. */
const MAX_LOG_LINE_CHARS = 64_000;

export function appendLog(
  file: fs.WriteStream | null,
  kind: string,
  content: string
) {
  if (!file || file.writableEnded || file.destroyed) return;
  const REDACT_OVERLAP_CHARS = 256; // > max realistic key length
  const slice =
    content.length > MAX_LOG_LINE_CHARS
      ? content.slice(0, MAX_LOG_LINE_CHARS + REDACT_OVERLAP_CHARS)
      : content;
  let safeContent = redactsecrets(slice);
  if (safeContent.length > MAX_LOG_LINE_CHARS) {
    safeContent = `${safeContent.slice(0, MAX_LOG_LINE_CHARS)}\n… [log truncated]`;
  }
  const entry = JSON.stringify({
    ts: formatLocalTimestamp(new Date()),
    type: kind,
    content: safeContent
  });
  try {
    file.write(entry + "\n");
  } catch {
    /* best-effort: stream may close while the agent is shutting down */
  }
}

export function maybeCaptureSessionId(
  capturedSessions: Map<string, string>,
  args: CliRunArgs,
  rawLine: string
) {
  if (capturedSessions.has(args.sessionId)) return;
  const line = rawLine.trim();
  if (!line.startsWith("{")) return;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  const o = obj as Record<string, any>;
  const msg = o?.msg ?? o;
  const candidate =
    o?.session_id ||
    o?.sessionId ||
    o?.thread_id ||
    o?.threadId ||
    o?.session?.id ||
    o?.data?.session_id ||
    o?.data?.sessionId ||
    msg?.session_id ||
    msg?.sessionId ||
    msg?.thread_id ||
    msg?.threadId ||
    msg?.session?.id;
  if (typeof candidate === "string" && candidate.length > 0) {
    capturedSessions.set(args.sessionId, candidate);
  }
}

// ---- Permission request registry ----------------------------------------
// Renderer dispatches decisions back to the main process via IPC; we look up
// the pending resolver by sessionId+requestId and let acpRuntime write the
// JSON-RPC response back to the agent.

export type CliPermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export type CliPermissionResolver = (decision: CliPermissionDecision) => void;

const permissionRegistry = new Map<string, Map<string, CliPermissionResolver>>();

export function registerPermissionResolver(
  sessionId: string,
  requestId: string,
  resolver: CliPermissionResolver
) {
  let bucket = permissionRegistry.get(sessionId);
  if (!bucket) {
    bucket = new Map();
    permissionRegistry.set(sessionId, bucket);
  }
  bucket.set(requestId, resolver);
}

export function takePermissionResolver(
  sessionId: string,
  requestId: string
): CliPermissionResolver | undefined {
  const bucket = permissionRegistry.get(sessionId);
  if (!bucket) return undefined;
  const resolver = bucket.get(requestId);
  if (resolver) {
    bucket.delete(requestId);
    if (bucket.size === 0) permissionRegistry.delete(sessionId);
  }
  return resolver;
}

export function clearPermissionResolversForSession(sessionId: string) {
  const bucket = permissionRegistry.get(sessionId);
  if (!bucket) return;
  for (const resolver of bucket.values()) {
    try {
      resolver({ outcome: "cancelled" });
    } catch {
      /* noop */
    }
  }
  permissionRegistry.delete(sessionId);
}

// ---- Authentication method registry ------------------------------------

export type CliAuthenticationDecision =
  | { outcome: "selected"; methodId: string }
  | { outcome: "cancelled" };

export type CliAuthenticationResolver = (
  decision: CliAuthenticationDecision
) => void;

const authenticationRegistry = new Map<
  string,
  Map<string, CliAuthenticationResolver>
>();

export function registerAuthenticationResolver(
  sessionId: string,
  requestId: string,
  resolver: CliAuthenticationResolver
) {
  let bucket = authenticationRegistry.get(sessionId);
  if (!bucket) {
    bucket = new Map();
    authenticationRegistry.set(sessionId, bucket);
  }
  bucket.set(requestId, resolver);
}

export function takeAuthenticationResolver(
  sessionId: string,
  requestId: string
): CliAuthenticationResolver | undefined {
  const bucket = authenticationRegistry.get(sessionId);
  if (!bucket) return undefined;
  const resolver = bucket.get(requestId);
  if (resolver) {
    bucket.delete(requestId);
    if (bucket.size === 0) authenticationRegistry.delete(sessionId);
  }
  return resolver;
}

export function clearAuthenticationResolversForSession(sessionId: string) {
  const bucket = authenticationRegistry.get(sessionId);
  if (!bucket) return;
  for (const resolver of bucket.values()) {
    try {
      resolver({ outcome: "cancelled" });
    } catch {
      /* noop */
    }
  }
  authenticationRegistry.delete(sessionId);
}

/** Read-only counts; the overview must never consume or resolve a request. */
export function pendingSessionInputCount(sessionId: string): number {
  return (permissionRegistry.get(sessionId)?.size ?? 0) +
    (authenticationRegistry.get(sessionId)?.size ?? 0) +
    authenticationTerminalPendingCount(sessionId);
}

/** Main-process overview aggregation; callers never receive registry contents. */
export function pendingSessionInputCounts(): ReadonlyMap<string, number> {
  const sessions = new Set([
    ...permissionRegistry.keys(), ...authenticationRegistry.keys(), ...authenticationTerminalPendingSessionIds()
  ]);
  return new Map([...sessions].map((sessionId) => [sessionId, pendingSessionInputCount(sessionId)]));
}

const activeRunAdapters = new Map<string, string>();

export function markAdapterRunActive(sessionId: string, adapter: string): void {
  if (!sessionId || !adapter) return;
  activeRunAdapters.set(sessionId, adapter);
}

export function unmarkAdapterRunActive(sessionId: string): void {
  activeRunAdapters.delete(sessionId);
}

export function hasActiveRunsForAdapter(adapter: string): boolean {
  for (const activeAdapter of activeRunAdapters.values()) {
    if (activeAdapter === adapter) return true;
  }
  return false;
}
