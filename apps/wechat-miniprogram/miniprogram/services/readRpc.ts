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
  RemotePageParams,
  RemoteMethodResultMap,
  SnapshotPayload
} from "../protocol/remote.generated";
import type { RpcClient, RpcResult } from "./rpcClient";
import {
  pickConversationDigest,
  pickConversationModel,
  pickDailyBriefDetail,
  pickDailyBriefListItem,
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
    }
  };
}
