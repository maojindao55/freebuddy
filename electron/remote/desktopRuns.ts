import type { CliStreamItem } from "@freebuddy/protocol/cli";
import type { RemoteStreamItem, RunSummary } from "@freebuddy/protocol/remote";
import { getDb } from "../cli/db.js";
import { cancelConversationSend } from "../cli/messageQueue.js";
import type { CliEvent } from "../cli/runtimeShared.js";
import { broadcastEvent } from "../eventBus.js";
import { projectRemoteStreamItems } from "./streamProjection.js";
import { invalidateUsageSummaryCache } from "./usageSummary.js";

const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_RECENT_ENTRIES = 64;
const FINALIZE_FALLBACK_MS = 5_000;

interface DesktopRunRecord {
  readonly runId: string;
  readonly conversationId: string;
  readonly ownerId?: string;
  readonly agentId?: string;
  readonly startedAt: string;
  readonly cwd?: string;
  readonly workspaceRoots: readonly string[];
  stopped: boolean;
  failed: boolean;
  done: boolean;
  exitCode?: number;
  terminalPublished: boolean;
  streamIndex: number;
  finalizeTimer?: ReturnType<typeof setTimeout>;
}

const activeByRunId = new Map<string, DesktopRunRecord>();
const recentRunConversations = new Map<string, string>();
const recentStoppedRunIds = new Set<string>();

function trackRecentConversation(runId: string, conversationId: string): void {
  recentRunConversations.delete(runId);
  recentRunConversations.set(runId, conversationId);
  while (recentRunConversations.size > MAX_RECENT_ENTRIES) {
    const oldest = recentRunConversations.keys().next().value;
    if (oldest === undefined) break;
    recentRunConversations.delete(oldest);
  }
}

function trackStoppedRun(runId: string): void {
  recentStoppedRunIds.delete(runId);
  recentStoppedRunIds.add(runId);
  while (recentStoppedRunIds.size > MAX_RECENT_ENTRIES) {
    const oldest = recentStoppedRunIds.values().next().value;
    if (oldest === undefined) break;
    recentStoppedRunIds.delete(oldest);
  }
}

function hasPendingAssistantRow(conversationId: string, runId: string): boolean {
  try {
    const row = getDb()
      .prepare(
        `SELECT status FROM conversation_messages
         WHERE conversation_id = ? AND task_id = ? AND role = 'assistant'
         ORDER BY rowid DESC LIMIT 1`
      )
      .get(conversationId, runId) as { status: string } | undefined;
    return Boolean(row && (row.status === "starting" || row.status === "running"));
  } catch {
    return false;
  }
}

function finalizeDesktopRun(record: DesktopRunRecord): void {
  if (record.finalizeTimer) {
    clearTimeout(record.finalizeTimer);
    record.finalizeTimer = undefined;
  }
  if (activeByRunId.get(record.runId) !== record) return;
  activeByRunId.delete(record.runId);
  if (record.terminalPublished) return;
  record.terminalPublished = true;
  invalidateUsageSummaryCache();

  if (record.stopped) {
    broadcastEvent("remote-run://stopped", {
      runId: record.runId,
      conversationId: record.conversationId,
      ownerId: record.ownerId
    });
    return;
  }
  if (record.failed || (record.exitCode !== undefined && record.exitCode !== 0)) {
    broadcastEvent("remote-run://failed", {
      runId: record.runId,
      conversationId: record.conversationId,
      ownerId: record.ownerId,
      error: {
        code: "internal_error",
        message: "Agent run failed.",
        retryable: true
      }
    });
    return;
  }
  broadcastEvent("remote-run://finished", {
    runId: record.runId,
    conversationId: record.conversationId,
    ownerId: record.ownerId
  });
}

export function startDesktopRun(input: {
  runId: string;
  conversationId: string;
  ownerId?: string;
  agentId?: string;
  cwd?: string;
  workspaceRoots?: readonly string[];
  startedAt?: string;
}): void {
  if (!REMOTE_ID_RE.test(input.runId) || !REMOTE_ID_RE.test(input.conversationId)) {
    return;
  }
  const existing = activeByRunId.get(input.runId);
  if (existing?.finalizeTimer) {
    clearTimeout(existing.finalizeTimer);
  }
  const record: DesktopRunRecord = {
    runId: input.runId,
    conversationId: input.conversationId,
    ownerId: input.ownerId,
    agentId: input.agentId && REMOTE_ID_RE.test(input.agentId) ? input.agentId : undefined,
    startedAt: input.startedAt ?? new Date().toISOString(),
    cwd: input.cwd,
    workspaceRoots: [...(input.workspaceRoots ?? [])],
    stopped: false,
    failed: false,
    done: false,
    terminalPublished: false,
    streamIndex: 0
  };
  activeByRunId.set(record.runId, record);
  trackRecentConversation(record.runId, record.conversationId);
  broadcastEvent("remote-run://started", {
    runId: record.runId,
    conversationId: record.conversationId,
    ...(record.agentId ? { agentId: record.agentId } : {}),
    ownerId: record.ownerId
  });
}

export function onDesktopRunEvent(runId: string, event: CliEvent): void {
  const record = activeByRunId.get(runId);
  if (!record || record.done) return;

  if (
    event.type === "error" ||
    (event.type === "items" && event.items.some((item) => item.kind === "error" && item.terminal))
  ) {
    record.failed = true;
  }

  if (event.type === "items" && event.items.length > 0) {
    const projected: RemoteStreamItem[] = projectRemoteStreamItems(
      event.items as unknown as CliStreamItem[],
      { cwd: record.cwd, workspaceRoots: record.workspaceRoots }
    );
    for (const item of projected) {
      broadcastEvent("remote-run://stream", {
        runId: record.runId,
        conversationId: record.conversationId,
        item,
        index: record.streamIndex++,
        ownerId: record.ownerId
      });
    }
    return;
  }

  if (event.type === "done") {
    record.done = true;
    record.exitCode = event.exitCode;
    // Wait briefly for the renderer's cli:updateMessage to persist the finalized
    // reply so the remote client's message.list reload sees the completed answer.
    if (!hasPendingAssistantRow(record.conversationId, record.runId)) {
      finalizeDesktopRun(record);
      return;
    }
    record.finalizeTimer = setTimeout(() => {
      finalizeDesktopRun(record);
    }, FINALIZE_FALLBACK_MS);
    record.finalizeTimer.unref?.();
  }
}

export function markDesktopRunStopped(
  runId: string,
  options?: { terminalPublished?: boolean }
): void {
  trackStoppedRun(runId);
  const record = activeByRunId.get(runId);
  if (!record) return;
  record.stopped = true;
  if (options?.terminalPublished) {
    record.terminalPublished = true;
  }
}

export function finishDesktopRunForMessage(
  messageId: string,
  status: "done" | "failed" | "killed"
): void {
  let row: { conversation_id: string; task_id: string | null } | undefined;
  try {
    row = getDb()
      .prepare(
        `SELECT conversation_id, task_id FROM conversation_messages
         WHERE id = ? AND role = 'assistant'`
      )
      .get(messageId) as { conversation_id: string; task_id: string | null } | undefined;
  } catch {
    return;
  }
  const runId = row?.task_id;
  if (!runId) return;
  const record = activeByRunId.get(runId);
  if (!record || record.conversationId !== row?.conversation_id) return;
  if (status === "killed") {
    record.stopped = true;
    trackStoppedRun(runId);
  } else if (status === "failed") {
    record.failed = true;
  }
  finalizeDesktopRun(record);
}

export function cancelDesktopRun(runId: string): void {
  const record = activeByRunId.get(runId);
  if (!record) return;
  record.failed = true;
  finalizeDesktopRun(record);
}

export function listActiveDesktopRuns(ownerId?: string): RunSummary[] {
  const runs: RunSummary[] = [];
  for (const record of activeByRunId.values()) {
    if (record.stopped && record.terminalPublished) continue;
    if (ownerId !== undefined && record.ownerId !== undefined && record.ownerId !== ownerId) continue;
    runs.push({
      runId: record.runId,
      conversationId: record.conversationId,
      ...(record.agentId ? { agentId: record.agentId } : {}),
      status: "running",
      startedAt: record.startedAt
    });
  }
  return runs;
}

export function getDesktopRunConversationId(runId: string): string | undefined {
  return activeByRunId.get(runId)?.conversationId ?? recentRunConversations.get(runId);
}

export function wasDesktopRunStopped(runId: string): boolean {
  return Boolean(activeByRunId.get(runId)?.stopped || recentStoppedRunIds.has(runId));
}

export function stopDesktopRun(
  runId: string,
  ownerId: string,
  killSession: (sessionId: string) => boolean
): boolean {
  const record = activeByRunId.get(runId);
  if (!record || record.done) return false;
  if (record.ownerId !== undefined && record.ownerId !== ownerId) return false;
  try {
    cancelConversationSend(runId);
  } catch {
    /* stop still proceeds */
  }
  const killed = killSession(runId);
  if (killed) {
    markDesktopRunStopped(runId, { terminalPublished: true });
  }
  return killed;
}

export function resetDesktopRunsForTests(): void {
  for (const record of activeByRunId.values()) {
    if (record.finalizeTimer) clearTimeout(record.finalizeTimer);
  }
  activeByRunId.clear();
  recentRunConversations.clear();
  recentStoppedRunIds.clear();
}
