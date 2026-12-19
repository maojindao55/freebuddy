/**
 * Companion HTTP client for owner display profile (`GET` / `POST /v1/profile`).
 */

import { parseEndpoint, type ResolvedEnvironment } from "../config/runtimeConfig";
import {
  parseHttpBody,
  parseOwnerProfileResponse,
  parseOwnerProfileUpdateRequest,
  type HttpError,
  type OwnerProfileResponse,
  type OwnerProfileUpdateRequest,
  type RemoteErrorCode
} from "../protocol/index";
import type { RequestResult, WechatApi } from "../platform/wechatApi";

export const PROFILE_REQUEST_TIMEOUT_MS = 10_000;

export type ProfileFailureKind =
  | "content_rejected"
  | "wechat_code_required"
  | "wechat_code_invalid"
  | "unauthorized"
  | "forbidden"
  | "invalid_request"
  | "missing_credential"
  | "network"
  | "invalid_response"
  | "rate_limited"
  | "server_error";

export interface ProfileFailure {
  readonly kind: ProfileFailureKind;
  readonly code: RemoteErrorCode | null;
  readonly message: string;
  readonly retryable: boolean;
  readonly statusCode: number | null;
}

export type ProfileOutcome<T = OwnerProfileResponse> =
  | { readonly ok: true; readonly value: T; readonly uid?: string }
  | { readonly ok: false; readonly failure: ProfileFailure };

export interface ProfileClient {
  getProfile(accessToken: string | null): Promise<ProfileOutcome<OwnerProfileResponse>>;
  updateProfile(
    accessToken: string | null,
    input: OwnerProfileUpdateRequest
  ): Promise<ProfileOutcome<OwnerProfileResponse>>;
}

export interface ProfileAuthSource {
  getAccessToken(): string | null;
  needsRefresh?(): boolean;
  refreshNow?(): Promise<boolean>;
  handleAuthRejected?(code: "unauthorized" | "forbidden"): Promise<boolean>;
}

export interface ProfileClientOptions {
  readonly api: Pick<WechatApi, "request">;
  readonly environment: ResolvedEnvironment;
  readonly timeoutMs?: number;
}

const FAILURE_MESSAGES: Readonly<Record<ProfileFailureKind, string>> = {
  content_rejected: "昵称或头像未通过安全审核，请更换后重试",
  wechat_code_required: "需要重新验证微信身份，请重试保存",
  wechat_code_invalid: "微信身份校验失败，请重试保存",
  unauthorized: "登录状态已失效，请重新登录",
  forbidden: "当前账号无法修改资料",
  invalid_request: "资料格式无效，请检查昵称长度或图片格式",
  missing_credential: "请先微信登录",
  network: "网络不可用，未能连接服务，请稍后重试",
  invalid_response: "资料读取失败，请稍后重试",
  rate_limited: "操作过于频繁，请稍后再试",
  server_error: "服务暂时不可用，请稍后重试"
};

function makeFailure(
  kind: ProfileFailureKind,
  options: { readonly code?: RemoteErrorCode | null; readonly retryable?: boolean; readonly statusCode?: number | null } = {}
): ProfileFailure {
  return {
    kind,
    code: options.code ?? null,
    message: FAILURE_MESSAGES[kind],
    retryable: options.retryable ?? (kind === "network" || kind === "server_error" || kind === "rate_limited"),
    statusCode: options.statusCode ?? null
  };
}

function classifyError(statusCode: number, error: HttpError | null): ProfileFailure {
  const reason = error?.details?.reason;
  if (reason === "content_rejected") {
    return makeFailure("content_rejected", { code: error?.code ?? null, retryable: false, statusCode });
  }
  if (reason === "wechat_code_required") {
    return makeFailure("wechat_code_required", { code: error?.code ?? null, retryable: true, statusCode });
  }
  if (reason === "wechat_code_invalid") {
    return makeFailure("wechat_code_invalid", { code: error?.code ?? null, retryable: true, statusCode });
  }
  if (statusCode === 401 || error?.code === "unauthorized") {
    return makeFailure("unauthorized", { code: error?.code ?? null, retryable: false, statusCode });
  }
  if (statusCode === 403 || error?.code === "forbidden") {
    return makeFailure("forbidden", { code: error?.code ?? null, retryable: false, statusCode });
  }
  if (statusCode === 429 || error?.code === "backpressure") {
    return makeFailure("rate_limited", { code: error?.code ?? null, retryable: true, statusCode });
  }
  if (statusCode === 400 || error?.code === "invalid_request") {
    return makeFailure("invalid_request", { code: error?.code ?? null, retryable: false, statusCode });
  }
  if (statusCode >= 500 || error?.code === "internal_error") {
    return makeFailure("server_error", { code: error?.code ?? null, retryable: true, statusCode });
  }
  return makeFailure("invalid_response", { code: error?.code ?? null, retryable: false, statusCode });
}

export function createProfileClient(options: ProfileClientOptions): ProfileClient {
  const { api, environment } = options;
  const timeoutMs = options.timeoutMs ?? PROFILE_REQUEST_TIMEOUT_MS;
  const parsed = parseEndpoint(environment.httpBaseUrl);
  if (parsed.protocol !== "http" && parsed.protocol !== "https") {
    throw new Error(`profile base URL must use http or https, got ${parsed.protocol}`);
  }
  if (environment.name === "prod" && parsed.protocol !== "https") {
    throw new Error("prod profile base URL must use https");
  }
  const httpBaseUrl = environment.httpBaseUrl;

  async function execute(
    accessToken: string | null,
    method: "GET" | "POST",
    body?: OwnerProfileUpdateRequest
  ): Promise<ProfileOutcome<OwnerProfileResponse>> {
    if (typeof accessToken !== "string" || accessToken.length === 0) {
      return { ok: false, failure: makeFailure("missing_credential") };
    }
    let response: RequestResult<unknown>;
    try {
      response = await api.request<unknown>({
        url: `${httpBaseUrl}/v1/profile`,
        method,
        header: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`
        },
        ...(body === undefined ? {} : { data: body }),
        timeout: timeoutMs
      });
    } catch {
      return { ok: false, failure: makeFailure("network", { retryable: true }) };
    }

    if (response.statusCode !== 200) {
      const parsedError = parseHttpBody("HttpError", response.data);
      return {
        ok: false,
        failure: classifyError(response.statusCode, parsedError.ok ? parsedError.value : null)
      };
    }

    const parsedProfile = parseOwnerProfileResponse(response.data);
    if (!parsedProfile.ok) {
      return { ok: false, failure: makeFailure("invalid_response", { statusCode: response.statusCode }) };
    }
    const uid = Object.entries(response.header ?? {}).find(([name]) => name.toLowerCase() === "x-freebuddy-uid")?.[1];
    return {
      ok: true,
      value: parsedProfile.value,
      ...(typeof uid === "string" && /^[A-F0-9]{12}$/.test(uid) ? { uid } : {})
    };
  }

  return {
    getProfile: (accessToken) => execute(accessToken, "GET"),
    async updateProfile(accessToken, input) {
      const validated = parseOwnerProfileUpdateRequest(input);
      if (!validated.ok) {
        return { ok: false, failure: makeFailure("invalid_request") };
      }
      return execute(accessToken, "POST", validated.value);
    }
  };
}

export async function fetchProfileWithAuth(
  auth: ProfileAuthSource,
  client: ProfileClient
): Promise<ProfileOutcome<OwnerProfileResponse>> {
  if (auth.needsRefresh?.()) {
    await auth.refreshNow?.();
  }
  let outcome = await client.getProfile(auth.getAccessToken());
  if (!outcome.ok && outcome.failure.statusCode === 401 && await auth.handleAuthRejected?.("unauthorized")) {
    outcome = await client.getProfile(auth.getAccessToken());
  }
  return outcome;
}

export async function saveProfileWithAuth(
  auth: ProfileAuthSource,
  api: Pick<WechatApi, "login"> | undefined,
  client: ProfileClient,
  input: Omit<OwnerProfileUpdateRequest, "wechatCode"> & { readonly wechatCode?: string }
): Promise<ProfileOutcome<OwnerProfileResponse>> {
  if (auth.needsRefresh?.()) {
    await auth.refreshNow?.();
  }
  let wechatCode = input.wechatCode;
  if (!wechatCode && api) {
    try {
      const ticket = await api.login();
      if (typeof ticket?.code === "string" && ticket.code.length > 0) {
        wechatCode = ticket.code;
      }
    } catch {
      /* DEV / fallback environments may not support wx.login */
    }
  }
  const payload: OwnerProfileUpdateRequest = {
    ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
    ...(input.avatarDataUrl !== undefined ? { avatarDataUrl: input.avatarDataUrl } : {}),
    ...(input.clearAvatar !== undefined ? { clearAvatar: input.clearAvatar } : {}),
    ...(wechatCode ? { wechatCode } : {})
  };
  let outcome = await client.updateProfile(auth.getAccessToken(), payload);
  if (!outcome.ok && outcome.failure.statusCode === 401 && await auth.handleAuthRejected?.("unauthorized")) {
    outcome = await client.updateProfile(auth.getAccessToken(), payload);
  }
  return outcome;
}
