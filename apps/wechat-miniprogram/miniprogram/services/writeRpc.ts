/**
 * Typed conversation creation and turn controls. The RPC client enables only
 * the methods explicitly listed in `CONVERSATION_WRITE_ALLOWLIST`.
 *
 * One user-confirmed action = one fresh >=128-bit idempotency key from a system entropy source.
 * No `Math.random`, no browser crypto, no `TextEncoder`: the bytes come from `wx.getRandomValues`
 * through `SecureEntropy`, and when that source is unavailable or malformed the write is refused
 * locally before anything reaches the transport. The key is never re-minted on timeout, disconnect
 * or host switch: the App-owned flows keep the receipt, and an explicit operator recovery replays
 * the *same* key (`retryReceipt`) so the host's at-most-once guard answers.
 */

import {
  getMethodSpec,
  MAX_MESSAGE_ATTACHMENTS,
  type RemoteId,
  type RemoteMethodParamsMap,
  type RemoteMethodResultMap,
  type WriteRemoteMethod
} from "../protocol/remote.generated";
import type { WechatApi } from "../platform/wechatApi";
import type { RpcClient, RpcFailure, RpcResult } from "./rpcClient";
import { pickConversationModel } from "../stores/entityFields";

export const CREATE_WRITE_METHOD = "conversation.create" as const;
export const SET_MODEL_WRITE_METHOD = "conversation.setModel" as const;
export const SEND_WRITE_METHOD = "conversation.send" as const;
export const MARK_READ_WRITE_METHOD = "conversation.markRead" as const;
export const STOP_WRITE_METHOD = "run.stop" as const;
export const PERMISSION_WRITE_METHOD = "permission.respond" as const;
export const AUTHENTICATION_WRITE_METHOD = "authentication.respond" as const;
export const GENERATE_BRIEF_WRITE_METHOD = "brief.generate" as const;
export const SEND_WRITE_ALLOWLIST = [SEND_WRITE_METHOD] as const;
export const CONVERSATION_WRITE_ALLOWLIST = [
  CREATE_WRITE_METHOD,
  SET_MODEL_WRITE_METHOD,
  SEND_WRITE_METHOD,
  MARK_READ_WRITE_METHOD,
  STOP_WRITE_METHOD,
  PERMISSION_WRITE_METHOD,
  AUTHENTICATION_WRITE_METHOD,
  GENERATE_BRIEF_WRITE_METHOD
] as const;

/** 16 bytes = 128 bits, base64url-encoded without padding => 22 URL-safe characters. */
export const IDEMPOTENCY_KEY_BYTES = 16;
export const MAX_SEND_CONTENT_CHARS = 32_768;
export const MAX_CONVERSATION_TITLE_CHARS = 200;
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export interface SecureEntropy {
  /** Exactly `byteLength` secure bytes, or null when no secure source is available. */
  randomBytes(byteLength: number): Promise<Uint8Array | null>;
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  );
}

/** Production adapter over `wx.getRandomValues`. Never falls back to a weaker source. */
export function createWechatEntropy(api: WechatApi): SecureEntropy {
  return {
    async randomBytes(byteLength) {
      if (typeof api.getRandomValues !== "function") {
        return null;
      }
      try {
        const result = await api.getRandomValues({ length: byteLength });
        const buffer = result?.randomValues;
        if (!isArrayBufferLike(buffer) || buffer.byteLength !== byteLength) {
          return null;
        }
        return new Uint8Array(buffer);
      } catch {
        return null;
      }
    }
  };
}

/**
 * Encodes bytes as unpadded base64url. Pure arithmetic: no TextEncoder, no `btoa`, no randomness.
 * Returns null unless it received exactly 16 genuinely random bytes.
 */
export function encodeIdempotencyKey(bytes: Uint8Array | null): string | null {
  if (bytes === null || bytes.length !== IDEMPOTENCY_KEY_BYTES) {
    return null;
  }
  let encoded = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const word = (b0 << 16) | (b1 << 8) | b2;
    encoded += BASE64URL[(word >>> 18) & 63] + BASE64URL[(word >>> 12) & 63];
    if (i + 1 < bytes.length) {
      encoded += BASE64URL[(word >>> 6) & 63];
    }
    if (i + 2 < bytes.length) {
      encoded += BASE64URL[word & 63];
    }
  }
  return encoded;
}

/** Returns null (and therefore no send) when secure entropy is missing. */
export async function nextIdempotencyKey(entropy: SecureEntropy): Promise<string | null> {
  return encodeIdempotencyKey(await entropy.randomBytes(IDEMPOTENCY_KEY_BYTES));
}

const REMOTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LOCAL_DATE_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const RETRY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
export function isValidRemoteId(value: unknown): value is RemoteId {
  return typeof value === "string" && REMOTE_ID_PATTERN.test(value);
}

export interface ConversationSendRequest {
  readonly conversationId: RemoteId;
  readonly content: string;
  readonly attachmentIds?: readonly RemoteId[];
}

/** Fields the caller may keep: never the content, never a token. */
export interface WriteActionReceipt {
  readonly idempotencyKey: string;
  readonly expiresAt: string;
  readonly hostId: RemoteId;
}

export type ConversationSendReceipt = WriteActionReceipt;

/** The authoritative ACK from `conversation.send.result` (no new protocol fields). */
export interface ConversationSendAck {
  readonly conversationId: RemoteId;
  readonly messageId: RemoteId;
  readonly runId: RemoteId;
}

export interface RunStopRequest {
  readonly runId: RemoteId;
  /** Explicit recovery of an unknown outcome: reuse the original key, never mint a new one. */
  readonly retryReceipt?: WriteActionReceipt;
}

export interface RunStopAck {
  readonly runId: RemoteId;
  readonly status: "stopped";
}

export interface DecisionRespondRequest {
  readonly decisionId: RemoteId;
  readonly allow: boolean;
  /** Explicit recovery of an unknown outcome: reuse the original key, never mint a new one. */
  readonly retryReceipt?: WriteActionReceipt;
}

export interface DecisionRespondAck {
  readonly decisionId: RemoteId;
  readonly resolved: true;
}

export type WriteActionOutcome<T> =
  | { readonly ok: true; readonly ack: T; readonly receipt: WriteActionReceipt }
  | { readonly ok: false; readonly error: RpcFailure; readonly receipt: WriteActionReceipt | null };

export type ConversationSendOutcome = WriteActionOutcome<ConversationSendAck>;

export interface ConversationCreateRequest {
  readonly projectId: RemoteId;
  readonly agentId: RemoteId;
  readonly title?: string;
}

export type ConversationCreateAck = RemoteMethodResultMap[typeof CREATE_WRITE_METHOD];

export interface BriefGenerateRequest {
  readonly localDate: string;
  readonly force?: boolean;
  readonly retryReceipt?: WriteActionReceipt;
}

export type BriefGenerateAck = RemoteMethodResultMap[typeof GENERATE_BRIEF_WRITE_METHOD];

export interface WriteRpcApi {
  createConversation(request: ConversationCreateRequest, retryReceipt?: WriteActionReceipt): Promise<WriteActionOutcome<ConversationCreateAck>>;
  setConversationModel(request: RemoteMethodParamsMap["conversation.setModel"]): Promise<WriteActionOutcome<RemoteMethodResultMap["conversation.setModel"]>>;
  sendText(request: ConversationSendRequest): Promise<ConversationSendOutcome>;
  markConversationRead(request: RemoteMethodParamsMap["conversation.markRead"]): Promise<WriteActionOutcome<RemoteMethodResultMap["conversation.markRead"]>>;
  stopRun(request: RunStopRequest): Promise<WriteActionOutcome<RunStopAck>>;
  respondPermission(request: DecisionRespondRequest): Promise<WriteActionOutcome<DecisionRespondAck>>;
  respondAuthentication(request: DecisionRespondRequest): Promise<WriteActionOutcome<DecisionRespondAck>>;
  generateDailyBrief(request: BriefGenerateRequest): Promise<WriteActionOutcome<BriefGenerateAck>>;
}

export interface WriteRpcApiOptions {
  readonly client: RpcClient;
  readonly getHostId: () => RemoteId | null;
  readonly entropy: SecureEntropy;
  /** Environment/credential gate, evaluated for every call — never cached. */
  readonly canWrite: () => boolean;
  readonly isoNow: () => string;
}

function refused<T>(
  code: RpcFailure["code"],
  message: string,
  unknownOutcome = false
): WriteActionOutcome<T> {
  return { ok: false, error: { code, message, retryable: false, unknownOutcome }, receipt: null };
}

export function createWriteRpcApi(options: WriteRpcApiOptions): WriteRpcApi {
  async function executeWrite<M extends WriteRemoteMethod, Ack>(
    method: M,
    params: RemoteMethodParamsMap[M],
    refusedGateMessage: string,
    validateAck: (value: unknown) => Ack | null,
    retryReceipt?: WriteActionReceipt
  ): Promise<WriteActionOutcome<Ack>> {
    // Gate first: no key is minted and no frame is built when writes are not enabled.
    if (!options.canWrite()) {
      return refused("method_not_allowed", refusedGateMessage);
    }
    const hostId = options.getHostId();
    if (!isValidRemoteId(hostId)) {
      return refused("invalid_request", "尚未选定主机：服务端没有主机发现接口");
    }

    const spec = getMethodSpec(method);
    const sentAt = options.isoNow();
    const freshExpiry = new Date(Date.parse(sentAt) + spec.timeoutMs).toISOString();

    let idempotencyKey: string | null;
    let expiresAt = freshExpiry;
    if (retryReceipt !== undefined) {
      // Recovery replays the original key so the host's at-most-once guard can answer it.
      if (
        retryReceipt === null ||
        typeof retryReceipt !== "object" ||
        retryReceipt.hostId !== hostId ||
        typeof retryReceipt.idempotencyKey !== "string" ||
        !RETRY_KEY_PATTERN.test(retryReceipt.idempotencyKey)
      ) {
        return refused("invalid_request", "原请求凭据与当前主机不匹配，未重试");
      }
      idempotencyKey = retryReceipt.idempotencyKey;
      const previousExpiry = Date.parse(retryReceipt.expiresAt);
      if (Number.isFinite(previousExpiry) && previousExpiry > Date.parse(sentAt)) {
        expiresAt = retryReceipt.expiresAt;
      }
    } else {
      idempotencyKey = await nextIdempotencyKey(options.entropy);
    }
    if (idempotencyKey === null) {
      // Absent secure entropy is an explicit local refusal, not a weaker fallback.
      return refused("invalid_request", "设备未提供安全随机数，本次未发送");
    }
    if (!options.canWrite() || options.getHostId() !== hostId) {
      return refused("method_not_allowed", "连接已变更，本次未发送");
    }

    const receipt: WriteActionReceipt = { idempotencyKey, expiresAt, hostId };

    const result: RpcResult<RemoteMethodResultMap[M]> = await options.client.request(
      method,
      hostId,
      params,
      { idempotencyKey, expiresAt }
    );

    if (!result.ok) {
      const error: RpcFailure = result.error.unknownOutcome === true
        ? { ...result.error, unknownOutcome: true }
        : result.error;
      return { ok: false, error, receipt };
    }

    const validAck = validateAck(result.value);
    if (validAck === null) {
      // The host may already have applied the write. Keep the key and report an unknown
      // outcome; never mint a second key or claim a text match is a confirmation.
      return {
        ok: false,
        error: {
          code: "internal_error",
          message: "服务端确认不完整，结果未知，请刷新确认",
          retryable: false,
          unknownOutcome: true
        },
        receipt
      };
    }
    return { ok: true, ack: validAck, receipt };
  }

  function respondDecision(
    method: typeof PERMISSION_WRITE_METHOD | typeof AUTHENTICATION_WRITE_METHOD,
    request: DecisionRespondRequest
  ): Promise<WriteActionOutcome<DecisionRespondAck>> {
    if (
      request === null ||
      typeof request !== "object" ||
      !isValidRemoteId(request.decisionId) ||
      typeof request.allow !== "boolean"
    ) {
      return Promise.resolve(refused("invalid_request", "决策参数无效"));
    }
    return executeWrite(
      method,
      { decisionId: request.decisionId, allow: request.allow },
      "当前环境未启用决策响应",
      (raw): DecisionRespondAck | null => {
        if (raw === null || typeof raw !== "object") return null;
        const candidate = raw as Partial<DecisionRespondAck>;
        if (candidate.decisionId !== request.decisionId || candidate.resolved !== true) {
          return null;
        }
        return { decisionId: candidate.decisionId, resolved: true };
      },
      request.retryReceipt
    );
  }

  return {
    createConversation(request, retryReceipt) {
      if (!isValidRemoteId(request.projectId) || !isValidRemoteId(request.agentId)) {
        return Promise.resolve(refused("invalid_request", "请选择项目和 Agent"));
      }
      const title = request.title?.trim();
      if (title && Array.from(title).length > MAX_CONVERSATION_TITLE_CHARS) {
        return Promise.resolve(refused("invalid_request", "会话名称最多 200 字"));
      }
      return executeWrite(
        CREATE_WRITE_METHOD,
        { projectId: request.projectId, agentId: request.agentId, ...(title ? { title } : {}) },
        "当前连接无法新建会话",
        (raw): ConversationCreateAck | null => {
          if (raw === null || typeof raw !== "object") return null;
          const ack = raw as Partial<ConversationCreateAck>;
          if (!isValidRemoteId(ack.conversationId) || ack.projectId !== request.projectId ||
              typeof ack.title !== "string" || !ack.title.trim() || Array.from(ack.title).length > MAX_CONVERSATION_TITLE_CHARS ||
              typeof ack.createdAt !== "string" || !Number.isFinite(Date.parse(ack.createdAt))) {
            return null;
          }
          return { conversationId: ack.conversationId, projectId: ack.projectId, title: ack.title, createdAt: ack.createdAt };
        },
        retryReceipt
      );
    },

    setConversationModel(request) {
      const { conversationId, modelId } = request;
      if (!isValidRemoteId(conversationId) || typeof modelId !== "string" || !/^[a-f0-9]{64}$/.test(modelId)) {
        return Promise.resolve(refused("invalid_request", "请选择当前会话可用的模型"));
      }
      return executeWrite(SET_MODEL_WRITE_METHOD, { conversationId, modelId }, "当前连接无法切换模型", raw => {
        const ack = raw as Partial<RemoteMethodResultMap["conversation.setModel"]> | null;
        const current = pickConversationModel(ack?.current);
        return ack?.conversationId === conversationId && current?.modelId === modelId ? { conversationId, current } : null;
      });
    },

    sendText(request) {
      if (request === null || typeof request !== "object" || !isValidRemoteId(request.conversationId)) {
        return Promise.resolve(refused("invalid_request", "会话 ID 无效"));
      }
      const content = request.content;
      if (typeof content !== "string") {
        return Promise.resolve(refused("invalid_request", "消息格式无效"));
      }
      if (content.length > MAX_SEND_CONTENT_CHARS) {
        return Promise.resolve(refused("invalid_request", `消息过长（≤${MAX_SEND_CONTENT_CHARS} 字符）`));
      }
      let attachmentIds: RemoteId[] | undefined;
      if (request.attachmentIds !== undefined) {
        if (!Array.isArray(request.attachmentIds) || request.attachmentIds.length > MAX_MESSAGE_ATTACHMENTS) {
          return Promise.resolve(refused("invalid_request", `单次最多发送 ${MAX_MESSAGE_ATTACHMENTS} 个附件`));
        }
        const seen = new Set<RemoteId>();
        for (const attId of request.attachmentIds) {
          if (!isValidRemoteId(attId) || seen.has(attId)) {
            return Promise.resolve(refused("invalid_request", "附件 ID 无效或重复"));
          }
          seen.add(attId);
        }
        if (request.attachmentIds.length > 0) {
          attachmentIds = [...request.attachmentIds];
        }
      }
      if (content.trim().length === 0 && attachmentIds === undefined) {
        return Promise.resolve(refused("invalid_request", "请输入要发送的文本"));
      }
      return executeWrite(
        SEND_WRITE_METHOD,
        {
          conversationId: request.conversationId,
          content,
          ...(attachmentIds !== undefined ? { attachmentIds } : {})
        },
        "当前环境未启用消息发送",
        (raw): ConversationSendAck | null => {
          if (raw === null || typeof raw !== "object") return null;
          const candidate = raw as Partial<ConversationSendAck>;
          if (
            candidate.conversationId !== request.conversationId ||
            !isValidRemoteId(candidate.messageId) ||
            !isValidRemoteId(candidate.runId)
          ) {
            return null;
          }
          return {
            conversationId: candidate.conversationId,
            messageId: candidate.messageId,
            runId: candidate.runId
          };
        }
      );
    },

    markConversationRead(request) {
      if (request === null || typeof request !== "object" || !isValidRemoteId(request.conversationId)) {
        return Promise.resolve(refused("invalid_request", "会话 ID 无效"));
      }
      const { conversationId } = request;
      return executeWrite(
        MARK_READ_WRITE_METHOD,
        { conversationId },
        "当前连接无法同步已读状态",
        (raw) => {
          if (raw === null || typeof raw !== "object") return null;
          const candidate = raw as Partial<RemoteMethodResultMap["conversation.markRead"]>;
          if (
            candidate.conversationId !== conversationId ||
            typeof candidate.readAt !== "string" ||
            !Number.isFinite(Date.parse(candidate.readAt))
          ) {
            return null;
          }
          return {
            conversationId: candidate.conversationId,
            readAt: candidate.readAt
          };
        }
      );
    },

    stopRun(request) {
      if (request === null || typeof request !== "object" || !isValidRemoteId(request.runId)) {
        return Promise.resolve(refused("invalid_request", "运行 ID 无效"));
      }
      return executeWrite(
        STOP_WRITE_METHOD,
        { runId: request.runId },
        "当前环境未启用停止运行",
        (raw): RunStopAck | null => {
          if (raw === null || typeof raw !== "object") return null;
          const candidate = raw as Partial<RunStopAck>;
          if (candidate.runId !== request.runId || candidate.status !== "stopped") {
            return null;
          }
          return { runId: candidate.runId, status: "stopped" };
        },
        request.retryReceipt
      );
    },

    respondPermission(request) {
      return respondDecision(PERMISSION_WRITE_METHOD, request);
    },

    respondAuthentication(request) {
      return respondDecision(AUTHENTICATION_WRITE_METHOD, request);
    },

    generateDailyBrief(request) {
      if (
        request === null ||
        typeof request !== "object" ||
        typeof request.localDate !== "string" ||
        !LOCAL_DATE_PATTERN.test(request.localDate)
      ) {
        return Promise.resolve(refused("invalid_request", "请选择有效日期"));
      }
      const { localDate } = request;
      return executeWrite(
        GENERATE_BRIEF_WRITE_METHOD,
        {
          localDate,
          ...(request.force === true ? { force: true } : {})
        },
        "当前连接无法生成工作简报",
        (raw): BriefGenerateAck | null => {
          if (raw === null || typeof raw !== "object") return null;
          const candidate = raw as Partial<BriefGenerateAck>;
          if (
            candidate.localDate !== localDate ||
            (candidate.status !== "running" &&
              candidate.status !== "ready" &&
              candidate.status !== "empty")
          ) {
            return null;
          }
          return {
            localDate: candidate.localDate,
            status: candidate.status
          };
        },
        request.retryReceipt
      );
    }
  };
}
