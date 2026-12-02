import type { WebContents } from "electron";
import { randomUUID } from "node:crypto";
import {
  analyzeAgentOutput,
  EMPTY_AGENT_OUTPUT_ERROR,
  resolveAgentRunError
} from "@freebuddy/agent-runtime";
import { cliRun } from "./runtime.js";
import { conversationContextPromptPrefix, listResolvedConversationContextPayloads } from "./conversationContext.js";
import type { CliRunArgs } from "./runtimeShared.js";
import { appendMessage, updateMessage } from "./conversations.js";
import { serializeStreamItemsForPersist } from "./messagePayloadSanitize.js";
import { safeSendToWebContents } from "./ipcSend.js";

export interface DelegateRunResult {
  summary: string;
  exitCode: number | null;
  error: string | null;
  hasOutput: boolean;
  diagnostic: string | null;
}

export type DelegateAgentRunner = (args: CliRunArgs) => Promise<DelegateRunResult>;

export function summarizeDelegateOutput(items: unknown[]): string {
  return analyzeAgentOutput(items).summary;
}

const GENERIC_TOOL_NAMES = new Set([
  "tool",
  "other",
  "execute",
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "think",
  "fetch",
  "mode"
]);

function isGenericToolName(name: unknown): boolean {
  return (
    typeof name !== "string" ||
    !name.trim() ||
    GENERIC_TOOL_NAMES.has(name.trim().toLowerCase())
  );
}

/** Recognize `yield_to_delegates` across ACP adapter naming conventions. */
export function isYieldDelegateToolCall(call: Record<string, unknown>): boolean {
  const input = call.input as { server?: unknown; tool?: unknown } | undefined;
  if (
    typeof input?.server === "string" &&
    input.server.trim().toLowerCase().replace(/-+/g, "_") === "freebuddy_delegate" &&
    typeof input?.tool === "string" &&
    input.tool.trim().toLowerCase() === "yield_to_delegates"
  ) {
    return true;
  }
  if (typeof call.tool !== "string") return false;
  const raw = call.tool.trim().toLowerCase();
  if (raw === "yield to accepted delegates") return true;
  const normalized = raw
    .replace(/^tool\s*:\s*/i, "")
    .replace(/[\s:/.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
  return /^(?:(?:mcp_)?(?:freebuddy_)?(?:delegate_)?)?yield_to_delegates$/.test(normalized);
}

/** Close abandoned calls in the persisted turn, without overriding real results. */
export function finalizeDelegateToolCalls(items: unknown[], successful: boolean): unknown[] {
  const latest = new Map<unknown, Record<string, unknown>>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const call = item as Record<string, unknown>;
    if (call.kind !== "tool-call" || !call.id) continue;
    const prev = latest.get(call.id);
    if (!prev) {
      latest.set(call.id, { ...call });
      continue;
    }
    const merged: Record<string, unknown> = { ...prev, ...call };
    if (isGenericToolName(call.tool) && !isGenericToolName(prev.tool)) {
      merged.tool = prev.tool;
    }
    if (call.input === undefined && prev.input !== undefined) {
      merged.input = prev.input;
    }
    latest.set(call.id, merged);
  }
  const updates: unknown[] = [];
  for (const call of latest.values()) {
    if (call.status !== "pending" && call.status !== "running") continue;
    const isYield = isYieldDelegateToolCall(call);
    // Yield intentionally cancels the ACP prompt after acceptance. Other
    // abandoned calls have no successful result and must not be marked passed.
    updates.push({ ...call, status: successful && isYield ? "completed" : "failed" });
  }
  return updates.length ? [...items, ...updates] : items;
}

export function createDelegateAgentRunner(webContents: WebContents | undefined): DelegateAgentRunner {
  return async (args: CliRunArgs): Promise<DelegateRunResult> => {
    const collected: unknown[] = [];
    let exitCode: number | null = null;
    let errored: string | null = null;

    // When a conversation is present, mirror workflowRuntime.executeStep: post
    // a placeholder assistant message (taskId links it to the live cli://
    // stream), stream collected items into it on a debounce, then flip the
    // status once cliRun settles. Without a conversationId we harvest only.
    const conversationId = args.conversationId;
    let messageId: string | undefined;
    let flushTimer: NodeJS.Timeout | undefined;
    let settled = false;

    const broadcastMsg = (type: "appended" | "updated") => {
      if (messageId && conversationId) {
        safeSendToWebContents(webContents, `workflow://message/${conversationId}`, {
          type,
          conversationId,
          messageId
        });
      }
    };

    const scheduleFlush = () => {
      if (flushTimer || settled) return;
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        if (settled || !messageId) return;
        updateMessage({
          id: messageId,
          content: serializeStreamItemsForPersist(collected)
        });
        broadcastMsg("updated");
      }, 300);
    };

    if (conversationId) {
      messageId = randomUUID();
      appendMessage({
        id: messageId,
        conversationId,
        role: "assistant",
        status: "running",
        content: "[]",
        taskId: args.sessionId,
        agentId: args.agentId,
        agentName: args.agentName,
        adapter: args.adapter,
        roleLabel: args.roleLabel,
        workflowRunId: args.delegation?.runId
      });
      broadcastMsg("appended");
    }

    try {
      const contextReferences = conversationId ? listResolvedConversationContextPayloads(conversationId) : [];
      const runArgs = contextReferences.length ? {
        ...args,
        prompt: `${conversationContextPromptPrefix(contextReferences)}${args.prompt}`,
        contextReferences
      } : args;
      await cliRun(webContents as WebContents, runArgs, (e) => {
        if (settled) return;
        if (e.type === "items") {
          const items = (e as { items?: unknown[] }).items;
          if (items?.length) {
            collected.push(...items);
            if (messageId) scheduleFlush();
          }
        } else if (e.type === "done") {
          exitCode = (e as { exitCode?: number }).exitCode ?? 0;
        } else if (e.type === "error") {
          errored = (e as { message: string }).message;
        }
      });
    } catch (error) {
      errored = error instanceof Error ? error.message : String(error);
    } finally {
      settled = true;
      const evidence = analyzeAgentOutput(collected);
      const resolvedError = resolveAgentRunError(collected, errored, exitCode);
      // The shared resolver predates delegation artifacts such as images and
      // resource links. Keep its upstream/non-zero diagnostics, but let the
      // delegation evidence contract recognize those artifacts as output.
      errored =
        resolvedError === EMPTY_AGENT_OUTPUT_ERROR && evidence.hasOutput
          ? null
          : resolvedError;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (messageId) {
        updateMessage({
          id: messageId,
          content: serializeStreamItemsForPersist(finalizeDelegateToolCalls(collected, !errored && exitCode === 0)),
          status:
            errored || (!evidence.hasOutput && evidence.toolError)
              ? "failed"
              : "done"
        });
        broadcastMsg("updated");
      }
    }
    const evidence = analyzeAgentOutput(collected);
    return {
      summary: evidence.summary,
      exitCode,
      error: errored,
      hasOutput: evidence.hasOutput,
      diagnostic: evidence.toolError
        ? `Agent ended after a failed tool call without a final response or artifact: ${evidence.toolError}`
        : null
    };
  };
}
