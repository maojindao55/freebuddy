import { randomBytes } from "node:crypto";
import { getOwnerUser, listUsers } from "../cli/users.js";
import { runAsCaller } from "../cli/callerContext.js";
import {
  MAX_ATTACHMENT_BYTES,
  REMOTE_PROTOCOL_VERSION,
  READ_REMOTE_METHODS,
  isRemoteId,
  isRemoteMethod,
  type AttachmentTransferParams,
  type AttachmentTransferResult,
  type RemoteFrame,
  type RpcRequestFrame,
  type RpcResponseFrame,
  type RemoteMethod,
  type RemoteMethodParamsMap,
  type RemoteMethodResultMap
} from "@freebuddy/protocol/remote";
import { SnapshotService } from "./snapshotService.js";
import { listConversationModels } from "./conversationModels.js";
import { readRemoteConversationDigest } from "./conversationDigest.js";
import { readRemoteDailyBrief, readRemoteDailyBriefList } from "./dailyWorkBrief.js";
import {
  ButlerRemoteConflictError,
  ButlerRemoteNotFoundError,
  inspectRemoteButlerWorktree,
  readRemoteButlerDispatchList,
  readRemoteButlerInboxList,
  readRemoteButlerMemoryList,
  readRemoteButlerOverview
} from "./butlerService.js";
import {
  ScheduledSendRemoteConflictError,
  ScheduledSendRemoteNotFoundError,
  readRemoteScheduledSendList
} from "./scheduledSendService.js";
import { readYearSummary, validYearParams } from "./yearSummary.js";
import { readUsageSummary } from "./usageSummary.js";
import { RemoteAttachmentInvalidError, RemoteAttachmentNotFoundError } from "./attachmentService.js";

type ErrorCode = "invalid_request" | "method_not_allowed" | "not_found" | "conflict" | "internal_error";
const allowed = new Set<string>(READ_REMOTE_METHODS);
const BUTLER_INBOX_STATUS_FILTER = new Set(["pending", "approved", "dismissed", "resolved", "all"]);
const BUTLER_DISPATCH_STATUS_FILTER = new Set(["running", "completed", "failed", "cancelled", "all"]);
const BUTLER_MEMORY_CATEGORY = new Set(["preference", "project", "workflow", "fact"]);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
const page = (value: unknown) => object(value) && (value.cursor === undefined || typeof value.cursor === "string") && (value.limit === undefined || typeof value.limit === "number" && Number.isInteger(value.limit) && value.limit >= 1 && value.limit <= 100);
const id = isRemoteId;
const localDate = (value: unknown): value is string => typeof value === "string" && /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/.test(value);
const opaqueToken = (value: unknown): value is string => typeof value === "string" && value.length >= 32 && value.length <= 512 && /^[A-Za-z0-9._~-]+$/.test(value);
const mimeType = (value: unknown): value is string => typeof value === "string" && value.length >= 3 && value.length <= 128 && /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/.test(value);

/** D4 has no write descriptors. The protocol's terminal.snapshot is deliberately rejected as write. */
export class AdminDispatcher {
  constructor(
    private readonly hostId: string,
    private readonly snapshots: SnapshotService,
    private readonly now: () => number = Date.now,
    private readonly options: {
      allowEmptyDatabaseReadOnly?: boolean;
      readUsageSummary?: () => Promise<RemoteMethodResultMap["usage.summary"]>;
      readConversationDigest?: (conversationId: string) => RemoteMethodResultMap["conversation.digest"] | undefined;
      readDailyBriefList?: (limit?: number) => RemoteMethodResultMap["brief.list"];
      readDailyBrief?: (localDate?: string) => RemoteMethodResultMap["brief.get"];
      attachmentTransfer?: (params: AttachmentTransferParams) => Promise<AttachmentTransferResult>;
    } = {}
  ) {}
  async dispatch(frame: RemoteFrame): Promise<RpcResponseFrame | undefined> {
    if (frame.type !== "rpc.request") return undefined;
    const request = frame as RpcRequestFrame;
    if (request.hostId !== this.hostId || !isRemoteMethod(request.payload.method) || !allowed.has(request.payload.method)) return this.fail(request, "method_not_allowed", "This host permits read methods only");
    if (!this.validParams(request.payload.method, request.payload.params)) return this.fail(request, "invalid_request", "Parameters do not match protocol/remote/v1");
    try {
      const invoke = () => this.invoke(request.payload.method, request.payload.params as Record<string, unknown>);
      const result = await this.runAsLocalOwner(invoke);
      return this.ok(request, result);
    } catch (error) {
      if (error instanceof LocalOwnerUnavailable) return this.fail(request, "internal_error", "Local owner administrator is unavailable");
      if (error instanceof MethodNotAllowed) return this.fail(request, "method_not_allowed", "Method is not enabled on this host");
      if (error instanceof RemoteAttachmentInvalidError) return this.fail(request, "invalid_request", error.message);
      if (error instanceof ButlerRemoteConflictError || error instanceof ScheduledSendRemoteConflictError) return this.fail(request, "conflict", error.message);
      if (error instanceof RemoteAttachmentNotFoundError || error instanceof ButlerRemoteNotFoundError || error instanceof ScheduledSendRemoteNotFoundError || error instanceof NotFound) return this.fail(request, "not_found", "Resource was not found");
      return this.fail(request, "internal_error", "Read request failed");
    }
  }
  /** Runs every remote read path under the same local owner/admin context. */
  runAsLocalOwner<T>(action: () => T): T {
    const owner = getOwnerUser();
    if (owner && !owner.disabled && owner.isOwner) return runAsCaller(owner.id, action, true);
    if (this.canReadEmptyDevelopmentDatabase()) return action();
    throw new LocalOwnerUnavailable();
  }
  private canReadEmptyDevelopmentDatabase(): boolean {
    return this.options.allowEmptyDatabaseReadOnly === true && listUsers().length === 0;
  }
  private validParams(method: RemoteMethod, params: unknown): boolean {
    if (!object(params)) return false;
    if (method === "host.status" || method === "usage.summary" || method === "butler.overview") return only(params, []);
    if (method === "brief.list") return only(params, ["limit"]) && (params.limit === undefined || typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= 30);
    if (method === "brief.get") return only(params, ["localDate"]) && (params.localDate === undefined || localDate(params.localDate));
    if (method === "butler.inbox.list") {
      return only(params, ["status", "limit"])
        && (params.status === undefined || (typeof params.status === "string" && BUTLER_INBOX_STATUS_FILTER.has(params.status)))
        && (params.limit === undefined || (typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= 50));
    }
    if (method === "butler.dispatch.list") {
      return only(params, ["status", "limit"])
        && (params.status === undefined || (typeof params.status === "string" && BUTLER_DISPATCH_STATUS_FILTER.has(params.status)))
        && (params.limit === undefined || (typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= 50));
    }
    if (method === "butler.worktree.inspect") return only(params, ["dispatchId"]) && id(params.dispatchId);
    if (method === "butler.memory.list") {
      return only(params, ["category", "limit"])
        && (params.category === undefined || (typeof params.category === "string" && BUTLER_MEMORY_CATEGORY.has(params.category)))
        && (params.limit === undefined || (typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= 100));
    }
    if (method === "scheduledSend.list") {
      return only(params, ["conversationId"]) && (params.conversationId === undefined || id(params.conversationId));
    }
    if (method === "sync.snapshot") return only(params, ["conversationLimit"]) && (params.conversationLimit === undefined || typeof params.conversationLimit === "number" && Number.isInteger(params.conversationLimit) && params.conversationLimit >= 1 && params.conversationLimit <= 100);
    if (["project.list", "workflow.list", "delegation.list"].includes(method)) return page(params) && only(params, ["cursor", "limit"]);
    if (method === "agent.list" || method === "conversation.list" || method === "task.list") return page(params) && only(params, method === "task.list" ? ["cursor", "limit", "projectId", "conversationId"] : ["cursor", "limit", "projectId"]) && Object.values(params).every(v => v === undefined || typeof v === "string" || Number.isInteger(v));
    if (method === "conversation.yearSummary") return only(params, ["year", "asOf", "timeZone"]) && validYearParams(params);
    if (method === "conversation.get" || method === "conversation.models" || method === "conversation.digest") return only(params, ["conversationId"]) && id(params.conversationId);
    if (["message.list"].includes(method)) return page(params) && only(params, ["cursor", "limit", "conversationId"]) && id(params.conversationId);
    if (["task.readLog"].includes(method)) return page(params) && only(params, ["cursor", "limit", "taskId"]) && id(params.taskId);
    if (["workflow.get"].includes(method)) return only(params, ["workflowId"]) && id(params.workflowId);
    if (["delegation.get"].includes(method)) return only(params, ["delegationId"]) && id(params.delegationId);
    if (method === "attachment.transfer") {
      if (params.direction === "upload") {
        return only(params, ["direction", "transferId", "transferToken", "name", "mimeType", "declaredSize"])
          && id(params.transferId)
          && opaqueToken(params.transferToken)
          && typeof params.name === "string" && params.name.trim().length >= 1 && Array.from(params.name).length <= 120
          && (params.mimeType === undefined || mimeType(params.mimeType))
          && (params.declaredSize === undefined || typeof params.declaredSize === "number" && Number.isInteger(params.declaredSize) && params.declaredSize >= 0 && params.declaredSize <= MAX_ATTACHMENT_BYTES);
      }
      if (params.direction === "download") {
        return only(params, ["direction", "transferId", "transferToken", "attachmentId", "variant"])
          && id(params.transferId)
          && opaqueToken(params.transferToken)
          && id(params.attachmentId)
          && (params.variant === undefined || params.variant === "thumb");
      }
      return false;
    }
    return false;
  }
  private async invoke(method: RemoteMethod, params: Record<string, unknown>): Promise<any> {
    switch (method) {
      case "host.status": return this.snapshots.snapshot(1).host;
      case "sync.snapshot": return this.snapshots.snapshot(params.conversationLimit as number | undefined);
      case "project.list": return this.snapshots.paged(this.snapshots.projects(), params.cursor as string | undefined, params.limit as number | undefined);
      case "agent.list":
        if (params.projectId && !this.snapshots.project(params.projectId as string)) throw new NotFound();
        return this.snapshots.paged(this.snapshots.agents(), params.cursor as string | undefined, params.limit as number | undefined);
      case "conversation.list": {
        const projectId = params.projectId as string | undefined;
        if (projectId && !this.snapshots.project(projectId)) throw new NotFound();
        return this.snapshots.conversationPage(
          projectId,
          params.cursor as string | undefined,
          params.limit as number | undefined
        );
      }
      case "conversation.get": { const result = this.snapshots.conversation(params.conversationId as string); if (!result) throw new NotFound(); return result; }
      case "conversation.models": {
        const result = await listConversationModels(params.conversationId as string);
        if (!result) throw new NotFound();
        return result;
      }
      case "conversation.yearSummary": return readYearSummary(params as RemoteMethodParamsMap["conversation.yearSummary"]);
      case "conversation.digest": {
        const result = (this.options.readConversationDigest ?? readRemoteConversationDigest)(params.conversationId as string);
        if (!result) throw new NotFound();
        return result;
      }
      case "message.list": {
        const result = this.snapshots.messagePage(params.conversationId as string, params.cursor as string | undefined, params.limit as number | undefined);
        if (!result) throw new NotFound();
        return result;
      }
      case "task.list": {
        if (params.projectId && !this.snapshots.project(params.projectId as string)) throw new NotFound();
        if (params.conversationId) {
          const conversation = this.snapshots.conversation(params.conversationId as string);
          if (!conversation || (params.projectId && conversation.projectId !== params.projectId)) throw new NotFound();
        }
        // Existing task rows do not carry a project/conversation foreign key.
        // Do not pretend that an arbitrary task belongs to a requested resource.
        return this.snapshots.paged(params.projectId || params.conversationId ? [] : this.snapshots.tasks(), params.cursor as string | undefined, params.limit as number | undefined);
      }
      case "task.readLog":
        if (!this.snapshots.task(params.taskId as string)) throw new NotFound();
        return this.snapshots.paged(await this.snapshots.taskLog(params.taskId as string), params.cursor as string | undefined, params.limit as number | undefined);
      case "workflow.list": return this.snapshots.paged(this.snapshots.workflows(), params.cursor as string | undefined, params.limit as number | undefined);
      case "workflow.get": { const result = this.snapshots.workflows().find(w => w.workflowId === params.workflowId); if (!result) throw new NotFound(); return result; }
      case "delegation.list": return this.snapshots.paged(this.snapshots.delegations(), params.cursor as string | undefined, params.limit as number | undefined);
      case "delegation.get": { const result = this.snapshots.delegation(params.delegationId as string); if (!result) throw new NotFound(); return result; }
      case "usage.summary": return (this.options.readUsageSummary ?? readUsageSummary)();
      case "brief.list": return (this.options.readDailyBriefList ?? readRemoteDailyBriefList)(params.limit as number | undefined);
      case "brief.get": return (this.options.readDailyBrief ?? readRemoteDailyBrief)(params.localDate as string | undefined);
      case "butler.overview": return readRemoteButlerOverview();
      case "butler.inbox.list": return readRemoteButlerInboxList(params as any);
      case "butler.dispatch.list": return readRemoteButlerDispatchList(params as any);
      case "butler.worktree.inspect": return await inspectRemoteButlerWorktree(params.dispatchId as string);
      case "butler.memory.list": return readRemoteButlerMemoryList(params as any);
      case "scheduledSend.list": return readRemoteScheduledSendList(params.conversationId as string | undefined, { now: this.now });
      case "attachment.transfer":
        if (!this.options.attachmentTransfer) throw new MethodNotAllowed();
        return await this.options.attachmentTransfer(params as unknown as AttachmentTransferParams);
      default: throw new NotFound();
    }
  }
  private ok(request: RpcRequestFrame, result: any): RpcResponseFrame { return { v: REMOTE_PROTOCOL_VERSION, type: "rpc.response", id: `msg_${randomBytes(12).toString("base64url")}`, hostId: this.hostId, sentAt: new Date(this.now()).toISOString(), payload: { requestId: request.id, ok: true, result } }; }
  private fail(request: RpcRequestFrame, code: ErrorCode, message: string): RpcResponseFrame { return { v: REMOTE_PROTOCOL_VERSION, type: "rpc.response", id: `msg_${randomBytes(12).toString("base64url")}`, hostId: this.hostId, sentAt: new Date(this.now()).toISOString(), payload: { requestId: request.id, ok: false, error: { code, message, retryable: false } } }; }
}
class NotFound extends Error {}
class MethodNotAllowed extends Error {}
class LocalOwnerUnavailable extends Error {}
