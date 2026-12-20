import type {
  ButlerDispatchedTask,
  ButlerInboxItem
} from "@/services/cli/types";

export function resolveInboxTargetConversationId(
  item: ButlerInboxItem
): string | undefined {
  return item.proposedAction?.type === "open_conversation"
    ? item.proposedAction.conversationId
    : item.conversationId;
}

export function findWorktreeDispatchForItem(
  item: ButlerInboxItem,
  dispatches: readonly ButlerDispatchedTask[]
): ButlerDispatchedTask | undefined {
  if (!item.dispatchId) return undefined;
  return dispatches.find(
    (entry) =>
      entry.dispatchId === item.dispatchId &&
      entry.workspaceMode === "worktree" &&
      Boolean(entry.worktreeRoot)
  );
}

export function extractActionErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
