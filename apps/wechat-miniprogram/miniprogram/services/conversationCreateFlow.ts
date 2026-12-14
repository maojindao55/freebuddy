import { createStore } from "../stores/createStore";
import type { ConversationStore } from "../stores/conversationStore";
import type { RpcFailure } from "./rpcClient";
import type { ConversationCreateAck, ConversationCreateRequest, WriteActionReceipt, WriteRpcApi } from "./writeRpc";

type CreateState =
  | { phase: "idle"; error?: string }
  | { phase: "creating"; request: ConversationCreateRequest }
  | { phase: "unknown"; request: ConversationCreateRequest; receipt: WriteActionReceipt }
  | { phase: "created"; ack: ConversationCreateAck };

// Host receipts are pruned after 24 hours. Leave room for clock skew.
const RECOVERY_WINDOW_MS = 23 * 60 * 60 * 1000;

function createError(error: RpcFailure): string {
  switch (error.code) {
    case "not_found": return "该项目已不存在，请重新选择项目";
    case "conflict": return "所选 Agent 已不可用，请重新选择";
    case "method_not_allowed": return "当前连接无法新建会话，请检查桌面端版本和连接状态";
    case "host_offline": return "桌面主机离线，请连接后重试";
    case "invalid_request": return "无法提交，请检查项目、Agent 和会话名称";
    default: return "新建会话失败，请稍后重试";
  }
}

export function createConversationCreateFlow(writes: WriteRpcApi, conversations: ConversationStore) {
  const store = createStore<CreateState>({ phase: "idle" });

  async function submit(request: ConversationCreateRequest, receipt?: WriteActionReceipt): Promise<void> {
    const pending = { phase: "creating" as const, request };
    store.setState(() => pending);
    try {
      const outcome = await writes.createConversation(request, receipt);
      if (store.getState() !== pending) return;
      if (outcome.ok) {
        const { createdAt, ...summary } = outcome.ack;
        conversations.upsert({ ...summary, archived: false, updatedAt: createdAt });
        store.setState(() => ({ phase: "created", ack: outcome.ack }));
        return;
      }
      const originalReceipt = receipt ?? outcome.receipt;
      if (originalReceipt && (outcome.error.unknownOutcome || outcome.error.code === "internal_error" ||
          outcome.error.code === "rpc_timeout" || outcome.error.code === "duplicate_request" ||
          (receipt && (outcome.error.retryable || outcome.receipt === null)))) {
        store.setState(() => ({ phase: "unknown", request, receipt: originalReceipt }));
        return;
      }
      store.setState(() => ({ phase: "idle", error: createError(outcome.error) }));
    } catch {
      if (store.getState() !== pending) return;
      store.setState(() => receipt
        ? { phase: "unknown", request, receipt }
        : { phase: "idle", error: "新建会话失败，请刷新列表后重试" });
    }
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    create(request: ConversationCreateRequest) {
      if (store.getState().phase === "idle") void submit(request);
    },
    confirm() {
      const state = store.getState();
      if (state.phase !== "unknown") return;
      if (Date.now() - Date.parse(state.receipt.expiresAt) >= RECOVERY_WINDOW_MS) {
        store.setState(() => ({ phase: "idle", error: "确认时限已过，请先刷新列表查看会话是否已创建" }));
        return;
      }
      void submit(state.request, state.receipt);
    },
    reset() {
      store.setState(() => ({ phase: "idle" }));
    }
  };
}
