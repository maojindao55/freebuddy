import {
  appendItems,
  getParser,
  parseStoredStreamItems,
  plainAssistantText,
  serializeStreamItemsForPersist,
  type CliStreamItem,
  type ParseContext
} from "@freebuddy/cli-stream";

import { getAdapterDefinition, type CLIAdapterId } from "./adapters.js";
import { updateMessage, type ConversationMessage } from "./conversations.js";
import {
  waitForCliRunCompletion,
  type CliEvent,
  type CliEventSink,
  type CliRunArgs
} from "./runtimeShared.js";

const LIVE_PERSIST_INTERVAL_MS = 350;

export type CliAgentRunner = (
  args: CliRunArgs,
  onEvent: CliEventSink
) => Promise<void>;

/** Settle any pending or running tool calls once a CLI run finishes. */
export function settleStreamItems(
  items: CliStreamItem[],
  failed: boolean
): CliStreamItem[] {
  const danglingStatus = failed ? "failed" : "completed";
  return items.map((item) =>
    item.kind === "tool-call" &&
    (item.status === "pending" || item.status === "running")
      ? { ...item, status: danglingStatus }
      : item
  );
}

/** Collect messageIds and text signatures from prior turns to suppress ACP replay duplicates. */
export function collectReplayData(messages: ConversationMessage[]) {
  const messageIds = new Set<string>();
  const agentMessageIds = new Set<string>();
  const contentSignatures = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const items = parseStoredStreamItems(message.content, message.id) ?? [];
    for (const item of items) {
      if (
        (item.kind === "text" || item.kind === "thinking") &&
        typeof item.messageId === "string"
      ) {
        messageIds.add(item.messageId);
        agentMessageIds.add(item.messageId);
      } else if (item.kind === "tool-call" && typeof item.id === "string") {
        messageIds.add(item.id);
      }
      if (
        (item.kind === "text" || item.kind === "thinking") &&
        item.content.trim()
      ) {
        contentSignatures.add(item.content.trim());
      }
    }
  }
  return {
    knownStreamMessageIds: [...messageIds],
    knownAgentStreamMessageIds: [...agentMessageIds],
    knownStreamContentSignatures: [...contentSignatures]
  };
}

/** Find the most recent stored CLI session id matching the conversation's adapter. */
export function latestSessionId(
  messages: ConversationMessage[],
  adapter: string
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    if (message.adapter && message.adapter !== adapter) continue;
    const items = parseStoredStreamItems(message.content, message.id) ?? [];
    const session = [...items].reverse().find((item) => item.kind === "session");
    if (session?.kind === "session" && session.sessionId) {
      return session.sessionId;
    }
  }
  return undefined;
}

/** Format recent finished turns for prompt fallback when a CLI session id cannot be resumed. */
export function buildPriorConversationPrefix(
  messages: ConversationMessage[],
  options?: { heading?: string; maxMessages?: number }
): string {
  const maxMessages = options?.maxMessages ?? 8;
  const recent = messages
    .filter(
      (message) =>
        (message.role === "user" || message.role === "assistant") &&
        !(
          message.role === "assistant" &&
          (message.status === "running" || message.status === "starting")
        )
    )
    .slice(-maxMessages);
  if (recent.length === 0) return "";
  const blocks = recent.flatMap((message) => {
    if (message.role === "user") {
      const content = String(message.content ?? "").trim();
      return content ? [`User:\n${content.slice(-1200)}`] : [];
    }
    const items = parseStoredStreamItems(message.content, message.id) ?? [];
    const text = plainAssistantText(items).trim();
    return text ? [`Assistant:\n${text.slice(-1500)}`] : [];
  });
  if (blocks.length === 0) return "";
  const heading = options?.heading ?? "Prior conversation history:";
  return [heading, blocks.join("\n\n")].join("\n\n");
}

export interface ExecuteCliRunResult {
  items: CliStreamItem[];
  errored: string | null;
  exitCode: number | null;
  thrownError: unknown;
}

/**
 * Execute a CLI run while parsing events and persisting live streaming updates
 * to the placeholder assistant message on a short throttle.
 */
export async function executeCliRunWithLivePersistence(input: {
  assistantMessageId: string;
  runArgs: CliRunArgs;
  runner: CliAgentRunner;
  onRawEvent?: (event: CliEvent) => void;
  shouldSkipLivePersist?: () => boolean;
}): Promise<ExecuteCliRunResult> {
  const adapterDef = getAdapterDefinition(input.runArgs.adapter as CLIAdapterId);
  const parser = getParser(adapterDef?.streamMode ?? "raw");
  const parseContext: ParseContext = {};
  let items: CliStreamItem[] = [];
  let errored: string | null = null;
  let exitCode: number | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let finalized = false;

  const flushLiveItems = () => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (finalized || input.shouldSkipLivePersist?.()) return;
    try {
      updateMessage({
        id: input.assistantMessageId,
        status: "running",
        content: serializeStreamItemsForPersist(items)
      });
    } catch {
      // Best-effort live persistence.
    }
  };

  const scheduleLiveFlush = () => {
    if (persistTimer || finalized || input.shouldSkipLivePersist?.()) return;
    persistTimer = setTimeout(flushLiveItems, LIVE_PERSIST_INTERVAL_MS);
    persistTimer.unref?.();
  };

  const handleEvent = (event: CliEvent) => {
    input.onRawEvent?.(event);
    if (event.type === "stdout") {
      items = appendItems(
        items,
        parser.parseStdoutLine(event.content, parseContext)
      );
      scheduleLiveFlush();
    } else if (event.type === "stderr") {
      const parsedStderr = parser.parseStderrLine?.(
        event.content,
        parseContext
      ) ?? [
        {
          kind: "command-output" as const,
          content: event.content,
          stream: "stderr" as const
        }
      ];
      items = appendItems(items, parsedStderr);
      scheduleLiveFlush();
    } else if (event.type === "items") {
      items = appendItems(items, event.items as unknown as CliStreamItem[]);
      scheduleLiveFlush();
    } else if (event.type === "terminal-update") {
      items = appendItems(items, [
        {
          kind: "terminal-embed",
          terminalId: event.terminalId,
          output: event.output,
          truncated: event.truncated,
          exitCode: event.exitCode,
          exited: event.exited,
          running: event.running
        }
      ]);
      scheduleLiveFlush();
    } else if (event.type === "error") {
      errored = event.message;
      items = appendItems(items, [
        { kind: "error", message: event.message, terminal: true }
      ]);
      scheduleLiveFlush();
    } else if (event.type === "done") {
      exitCode = event.exitCode ?? 0;
    }
  };

  let thrownError: unknown = null;
  try {
    await waitForCliRunCompletion(
      (sink) => input.runner(input.runArgs, sink),
      handleEvent
    );
  } catch (error) {
    thrownError = error;
  } finally {
    finalized = true;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
  }

  return { items, errored, exitCode, thrownError };
}
