/**
 * Typed read-only RPC surface.
 *
 * Pages only ever call these wrappers. There is deliberately **no** `call(method, params)`
 * escape hatch, and no write wrapper exists in this substage (no conversation.send, no
 * run.stop, no permission/authentication response, no terminal anything): the read-only surface
 * is a compile-time boundary, not a UI convention. `services/rpcClient.ts` enforces the same
 * rule at runtime.
 *
 * Every method name and shape below comes from `RemoteMethodParamsMap` /
 * `RemoteMethodResultMap` in the generated binding, i.e. from `protocol/remote/v1`.
 */

import type {
  HostStatus,
  RemoteId,
  RemoteMethodParamsMap,
  RemotePageParams,
  RemoteMethodResultMap,
  SnapshotPayload
} from "../protocol/remote.generated";
import type { RpcClient, RpcResult } from "./rpcClient";
import {
  pickButlerDispatchedTask,
  pickButlerInboxItem,
  pickButlerInboxSummary,
  pickButlerMemoryItem,
  pickButlerOverview,
  pickButlerWorktreeInspect,
  pickConversationDigest,
  pickConversationModel,
  pickDailyBriefDetail,
  pickDailyBriefListItem,
  pickScheduledSendItem,
  pickUsageSummary
} from "../stores/entityFields";

export interface ReadRpcApi {
  hostStatus(): Promise<RpcResult<HostStatus>>;
  syncSnapshot(conversationLimit?: number): Promise<RpcResult<SnapshotPayload>>;
  listProjects(page?: RemotePageParams): Promise<RpcResult<RemoteMethodResultMap["project.list"]>>;
  listAgents(
    page?: RemotePageParams & { projectId?: RemoteId }
  ): Promise<RpcResult<RemoteMethodResultMap["agent.list"]>>;
  listConversations(
    page?: RemotePageParams & { projectId?: RemoteId }
  ): Promise<RpcResult<RemoteMethodResultMap["conversation.list"]>>;
  getConversation(
    conversationId: RemoteId
  ): Promise<RpcResult<RemoteMethodResultMap["conversation.get"]>>;
  listConversationModels(conversationId: RemoteId): Promise<RpcResult<RemoteMethodResultMap["conversation.models"]>>;
  getConversationDigest(conversationId: RemoteId): Promise<RpcResult<RemoteMethodResultMap["conversation.digest"]>>;
  getConversationYearSummary(
    params: RemoteMethodParamsMap["conversation.yearSummary"]
  ): Promise<RpcResult<RemoteMethodResultMap["conversation.yearSummary"]>>;
  listMessages(
    conversationId: RemoteId,
    page?: RemotePageParams
  ): Promise<RpcResult<RemoteMethodResultMap["message.list"]>>;
  listTasks(
    page?: RemotePageParams & { projectId?: RemoteId; conversationId?: RemoteId }
  ): Promise<RpcResult<RemoteMethodResultMap["task.list"]>>;
  readTaskLog(
    taskId: RemoteId,
    page?: RemotePageParams
  ): Promise<RpcResult<RemoteMethodResultMap["task.readLog"]>>;
  listWorkflows(page?: RemotePageParams): Promise<RpcResult<RemoteMethodResultMap["workflow.list"]>>;
  getWorkflow(workflowId: RemoteId): Promise<RpcResult<RemoteMethodResultMap["workflow.get"]>>;
  listDelegations(page?: RemotePageParams): Promise<RpcResult<RemoteMethodResultMap["delegation.list"]>>;
  getDelegation(
    delegationId: RemoteId
  ): Promise<RpcResult<RemoteMethodResultMap["delegation.get"]>>;
  getUsageSummary(): Promise<RpcResult<RemoteMethodResultMap["usage.summary"]>>;
  listDailyBriefs(limit?: number): Promise<RpcResult<RemoteMethodResultMap["brief.list"]>>;
  getDailyBrief(localDate?: string): Promise<RpcResult<RemoteMethodResultMap["brief.get"]>>;
  getButlerOverview(): Promise<RpcResult<RemoteMethodResultMap["butler.overview"]>>;
  listButlerInbox(params?: RemoteMethodParamsMap["butler.inbox.list"]): Promise<RpcResult<RemoteMethodResultMap["butler.inbox.list"]>>;
  listButlerDispatches(params?: RemoteMethodParamsMap["butler.dispatch.list"]): Promise<RpcResult<RemoteMethodResultMap["butler.dispatch.list"]>>;
  inspectButlerWorktree(dispatchId: RemoteId): Promise<RpcResult<RemoteMethodResultMap["butler.worktree.inspect"]>>;
  listButlerMemories(params?: RemoteMethodParamsMap["butler.memory.list"]): Promise<RpcResult<RemoteMethodResultMap["butler.memory.list"]>>;
  listScheduledSends(conversationId?: RemoteId): Promise<RpcResult<RemoteMethodResultMap["scheduledSend.list"]>>;
}

const NO_HOST_FAILURE = {
  ok: false as const,
  error: {
    code: "invalid_request" as const,
    message: "尚未显式配置 hostId：服务端没有主机发现接口",
    retryable: false
  }
};

export function createReadRpcApi(client: RpcClient, getHostId: () => string | null): ReadRpcApi {
  return {
    async hostStatus() {
      const hostId = getHostId();
      return hostId === null ? NO_HOST_FAILURE : client.request("host.status", hostId, {});
    },

    async syncSnapshot(conversationLimit) {
      const hostId = getHostId();
      return hostId === null
        ? NO_HOST_FAILURE
        : client.request("sync.snapshot", hostId, conversationLimit === undefined ? {} : { conversationLimit });
    },

    async listProjects(page = {}) {
      const hostId = getHostId();
      return hostId === null ? NO_HOST_FAILURE : client.request("project.list", hostId, page);
    },

    async listAgents(page = {}) {
      const hostId = getHostId();
      return hostId === null ? NO_HOST_FAILURE : client.request("agent.list", hostId, page);
    },

    async listConversations(page = {}) {
      const hostId = getHostId();
      return hostId === null ? NO_HOST_FAILURE : client.request("conversation.list", hostId, page);
    },

    async getConversation(conversationId) {
      const hostId = getHostId();
      return hostId === null
        ? NO_HOST_FAILURE
        : client.request("conversation.get", hostId, { conversationId });
    },

    async listConversationModels(conversationId) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      const result = await client.request("conversation.models", hostId, { conversationId });
      if (!result.ok) return result;
      if (!Array.isArray(result.value?.models)) {
        return { ok: false, error: { code: "internal_error", message: "主机返回的模型列表无效", retryable: false } };
      }
      const models = result.value.models.slice(0, 100).flatMap(raw => pickConversationModel(raw) ?? []);
      const current = pickConversationModel(result.value.current);
      return { ok: true, value: { models, ...(current ? { current } : {}) } };
    },

    async getConversationYearSummary(params) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      const result = await client.request("conversation.yearSummary", hostId, params);
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          return client.request("conversation.yearSummary", hostId, params);
        }
      }
      return result;
    },

    async listMessages(conversationId, page = {}) {
      const hostId = getHostId();
      return hostId === null
        ? NO_HOST_FAILURE
        : client.request("message.list", hostId, { conversationId, ...page });
    },

    async listTasks(page = {}) {
      const hostId = getHostId();
      return hostId === null ? NO_HOST_FAILURE : client.request("task.list", hostId, page);
    },

    async readTaskLog(taskId, page = {}) {
      const hostId = getHostId();
      return hostId === null
        ? NO_HOST_FAILURE
        : client.request("task.readLog", hostId, { taskId, ...page });
    },

    async listWorkflows(page = {}) {
      const hostId = getHostId();
      return hostId === null ? NO_HOST_FAILURE : client.request("workflow.list", hostId, page);
    },

    async getWorkflow(workflowId) {
      const hostId = getHostId();
      return hostId === null ? NO_HOST_FAILURE : client.request("workflow.get", hostId, { workflowId });
    },

    async listDelegations(page = {}) {
      const hostId = getHostId();
      return hostId === null ? NO_HOST_FAILURE : client.request("delegation.list", hostId, page);
    },

    async getDelegation(delegationId) {
      const hostId = getHostId();
      return hostId === null
        ? NO_HOST_FAILURE
        : client.request("delegation.get", hostId, { delegationId });
    },

    async getUsageSummary() {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      let result = await client.request("usage.summary", hostId, {});
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        // A fresh Relay connection needs a host status before it can safely forward this optional RPC.
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("usage.summary", hostId, {});
        }
      }
      if (!result.ok) return result;
      const summary = pickUsageSummary(result.value);
      return summary
        ? { ok: true, value: summary }
        : { ok: false, error: { code: "internal_error", message: "主机返回的用量数据无效", retryable: false } };
    },

    async getConversationDigest(conversationId) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      let result = await client.request("conversation.digest", hostId, { conversationId });
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("conversation.digest", hostId, { conversationId });
        }
      }
      if (!result.ok) return result;
      const digest = pickConversationDigest(result.value);
      return digest
        ? { ok: true, value: digest }
        : { ok: false, error: { code: "internal_error", message: "主机返回的需求目录无效", retryable: false } };
    },

    async listDailyBriefs(limit) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      const params = limit === undefined ? {} : { limit };
      let result = await client.request("brief.list", hostId, params);
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("brief.list", hostId, params);
        }
      }
      if (!result.ok) return result;
      if (!Array.isArray(result.value?.items)) {
        return { ok: false, error: { code: "internal_error", message: "主机返回的简报列表无效", retryable: false } };
      }
      const items = result.value.items.slice(0, 30).flatMap((raw) => pickDailyBriefListItem(raw) ?? []);
      return { ok: true, value: { items } };
    },

    async getDailyBrief(localDate) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      const params = localDate === undefined ? {} : { localDate };
      let result = await client.request("brief.get", hostId, params);
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("brief.get", hostId, params);
        }
      }
      if (!result.ok) return result;
      if (!result.value || typeof result.value !== "object" || !("brief" in result.value)) {
        return { ok: false, error: { code: "internal_error", message: "主机返回的简报详情无效", retryable: false } };
      }
      if (result.value.brief === null) {
        return { ok: true, value: { brief: null } };
      }
      const brief = pickDailyBriefDetail(result.value.brief);
      return brief
        ? { ok: true, value: { brief } }
        : { ok: false, error: { code: "internal_error", message: "主机返回的简报详情无效", retryable: false } };
    },

    async getButlerOverview() {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      let result = await client.request("butler.overview", hostId, {} as Record<string, never>);
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("butler.overview", hostId, {} as Record<string, never>);
        }
      }
      if (!result.ok) return result;
      const overview = pickButlerOverview(result.value);
      return overview
        ? { ok: true, value: overview }
        : { ok: false, error: { code: "internal_error", message: "主机返回的管家状态无效", retryable: false } };
    },

    async listButlerInbox(params) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      const requestParams = params ?? {};
      let result = await client.request("butler.inbox.list", hostId, requestParams);
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("butler.inbox.list", hostId, requestParams);
        }
      }
      if (!result.ok) return result;
      const summary = pickButlerInboxSummary(result.value?.summary);
      if (!Array.isArray(result.value?.items) || summary === null) {
        return { ok: false, error: { code: "internal_error", message: "主机返回的收件箱数据无效", retryable: false } };
      }
      const items = result.value.items.slice(0, 100).flatMap((raw) => pickButlerInboxItem(raw) ?? []);
      return { ok: true, value: { items, summary } };
    },

    async listButlerDispatches(params) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      const requestParams = params ?? {};
      let result = await client.request("butler.dispatch.list", hostId, requestParams);
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("butler.dispatch.list", hostId, requestParams);
        }
      }
      if (!result.ok) return result;
      if (!Array.isArray(result.value?.items)) {
        return { ok: false, error: { code: "internal_error", message: "主机返回的派单列表无效", retryable: false } };
      }
      const items = result.value.items.slice(0, 100).flatMap((raw) => pickButlerDispatchedTask(raw) ?? []);
      return { ok: true, value: { items } };
    },

    async inspectButlerWorktree(dispatchId) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      if (typeof dispatchId !== "string" || dispatchId.length === 0 || dispatchId.length > 128) {
        return { ok: false, error: { code: "invalid_request", message: "派单 ID 无效", retryable: false } };
      }
      const result = await client.request("butler.worktree.inspect", hostId, { dispatchId });
      if (!result.ok) return result;
      const detail = pickButlerWorktreeInspect(result.value);
      return detail
        ? { ok: true, value: detail }
        : { ok: false, error: { code: "internal_error", message: "主机返回的变更预览无效", retryable: false } };
    },

    async listButlerMemories(params) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      const requestParams = params ?? {};
      let result = await client.request("butler.memory.list", hostId, requestParams);
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("butler.memory.list", hostId, requestParams);
        }
      }
      if (!result.ok) return result;
      if (!Array.isArray(result.value?.items)) {
        return { ok: false, error: { code: "internal_error", message: "主机返回的记忆列表无效", retryable: false } };
      }
      const items = result.value.items.slice(0, 120).flatMap((raw) => pickButlerMemoryItem(raw) ?? []);
      return { ok: true, value: { items } };
    },

    async listScheduledSends(conversationId) {
      const hostId = getHostId();
      if (hostId === null) return NO_HOST_FAILURE;
      const params: RemoteMethodParamsMap["scheduledSend.list"] =
        conversationId === undefined ? {} : { conversationId };
      let result = await client.request("scheduledSend.list", hostId, params);
      if (!result.ok && result.error.code === "conflict" && result.error.retryable && getHostId() === hostId) {
        const status = await client.request("host.status", hostId, {});
        if (status.ok && status.value?.hostId === hostId && getHostId() === hostId) {
          result = await client.request("scheduledSend.list", hostId, params);
        }
      }
      if (!result.ok) return result;
      if (!Array.isArray(result.value?.items) || typeof result.value?.serverTime !== "string") {
        return { ok: false, error: { code: "internal_error", message: "主机返回的定时消息无效", retryable: false } };
      }
      const items = result.value.items.slice(0, 100).flatMap((raw) => pickScheduledSendItem(raw) ?? []);
      return { ok: true, value: { items, serverTime: result.value.serverTime } };
    }
  };
}
