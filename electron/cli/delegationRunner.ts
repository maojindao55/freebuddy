import type { WebContents } from "electron";
import { randomUUID } from "node:crypto";
import {
  analyzeAgentOutput,
  EMPTY_AGENT_OUTPUT_ERROR,
  resolveAgentRunError
} from "@freebuddy/agent-runtime";
import { cliRun } from "./runtime.js";
import {
  extractYieldRequestIds,
  isYieldDelegateToolCall,
  sameYieldRequestIdSet
} from "./acp.js";
import {
  takeAcceptedDelegateYieldReceipt,
  type AcceptedDelegateYieldReceipt
} from "../delegationToolService.js";
import { conversationContextPromptPrefix, listResolvedConversationContextPayloads } from "./conversationContext.js";
import type { CliRunArgs } from "./runtimeShared.js";
import { appendMessage, updateMessage } from "./conversations.js";
import { serializeStreamItemsForPersist } from "./messagePayloadSanitize.js";
import { safeSendToWebContents } from "./ipcSend.js";

export { isYieldDelegateToolCall };

export type AcceptedDelegateYield =
  | Pick<AcceptedDelegateYieldReceipt, "requestedIds" | "response">
  | {
      requestedIds?: readonly string[];
      response?: Record<string, unknown> & {
        ok?: boolean;
        status?: string;
        request_ids?: readonly string[];
        instruction?: string;
      };
    };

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

function resolveMatchedYieldCallId(
  latest: Map<unknown, Record<string, unknown>>,
  acceptedYield: AcceptedDelegateYield
): unknown {
  const expectedRequestedIds = acceptedYield.requestedIds?.length
    ? extractYieldRequestIds({ request_ids: acceptedYield.requestedIds })
    : undefined;
  const expectedResponseIds = acceptedYield.response?.request_ids?.length
    ? extractYieldRequestIds({ request_ids: acceptedYield.response.request_ids })
    : undefined;
  const hasExpectedIds = Boolean(expectedRequestedIds || expectedResponseIds);
  const matchesExpectedIds = (callIds: string[] | undefined): boolean =>
    Boolean(
      callIds &&
        ((expectedRequestedIds && sameYieldRequestIdSet(callIds, expectedRequestedIds)) ||
          (expectedResponseIds && sameYieldRequestIdSet(callIds, expectedResponseIds)))
    );

  const calls = [...latest.values()];
  const alreadySatisfied = calls.some(
    (call) =>
      call.status === "completed" &&
      call.isError !== true &&
      isYieldDelegateToolCall(call) &&
      (!hasExpectedIds || matchesExpectedIds(extractYieldRequestIds(call.input)))
  );
  if (alreadySatisfied) return undefined;

  const pendingYields = calls.filter(
    (call) =>
      (call.status === "pending" || call.status === "running") &&
      isYieldDelegateToolCall(call)
  );
  if (hasExpectedIds) {
    const exactMatches = pendingYields.filter((call) =>
      matchesExpectedIds(extractYieldRequestIds(call.input))
    );
    if (exactMatches.length > 0) return exactMatches.at(-1)!.id;
    if (
      pendingYields.length === 1 &&
      extractYieldRequestIds(pendingYields[0]!.input) === undefined
    ) {
      return pendingYields[0]!.id;
    }
    return undefined;
  }
  return pendingYields.length === 1 ? pendingYields[0]!.id : undefined;
}

/** Close abandoned calls in the persisted turn, without overriding real results. */
export function finalizeDelegateToolCalls(
  items: unknown[],
  successful: boolean,
  acceptedYield?: AcceptedDelegateYield | null
): unknown[] {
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
  const matchedYieldId =
    successful && acceptedYield ? resolveMatchedYieldCallId(latest, acceptedYield) : undefined;
  const updates: unknown[] = [];
  for (const call of latest.values()) {
    if (call.status !== "pending" && call.status !== "running") continue;
    const isAcceptedYield = matchedYieldId !== undefined && call.id === matchedYieldId;
    if (isAcceptedYield) {
      const hasOutput =
        (typeof call.output === "string" && call.output.trim().length > 0) ||
        (Array.isArray(call.toolOutputs) && call.toolOutputs.length > 0);
      const receiptText =
        !hasOutput && acceptedYield?.response
          ? JSON.stringify(acceptedYield.response, null, 2)
          : undefined;
      updates.push({
        ...call,
        status: "completed",
        ...(receiptText ? { output: receiptText } : {})
      });
      continue;
    }
    // Only the single server-accepted yield call completes on park; other
    // abandoned calls have no successful result and must not be marked passed.
    updates.push({ ...call, status: "failed" });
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
      const acceptedYield = takeAcceptedDelegateYieldReceipt(args.sessionId);
      if (messageId) {
        updateMessage({
          id: messageId,
          content: serializeStreamItemsForPersist(
            finalizeDelegateToolCalls(collected, !errored && exitCode === 0, acceptedYield)
          ),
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
