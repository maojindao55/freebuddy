/**
 * Companion HTTP client for the administrator's emergency host revocation.
 *
 *   POST /v1/hosts/revoke   admin access token + { hostId } -> { hostId, revoked: true }
 *
 * This is the one narrow write the mini program performs in the read-only stage (W4): it unlinks
 * the currently selected host from the unique administrator. It is not a general host API and the
 * client deliberately cannot express anything else.
 *
 * Deliberate properties:
 *
 * - **The endpoint is not operator input.** The base URL comes from the resolved environment table
 *   and has no setter, so a page, a QR payload or a deep link cannot redirect the request.
 * - **The body is exactly the frozen contract.** `hostId` is admitted through
 *   `parseHostRevokeRequest` before a request is built; nothing else can be sent.
 * - **The access token is only ever an `Authorization: Bearer` header.** It never enters the URL,
 *   the body, the returned outcome, page data or a log line.
 * - **The echoed host must match.** A 200 is accepted only when `parseHostRevokeResponse` passes
 *   *and* the returned `hostId` is the one requested, so a proxy or a bug cannot make the caller
 *   clear the wrong host.
 * - **Failure is a value, not an exception**, classified into the reactions an operator needs:
 *   unauthorized (401), not found (404), non-admin, network, invalid response, rate limited,
 *   server error.
 */

import { parseEndpoint, type ResolvedEnvironment } from "../config/runtimeConfig";
import {
  parseHostRevokeRequest,
  parseHostRevokeResponse,
  parseHttpBody,
  type HttpError,
  type HostRevokeResponse,
  type RemoteErrorCode
} from "../protocol/index";
import type { WechatApi } from "../platform/wechatApi";

/** Path fixed by the companion HTTP contract; never assembled from caller input. */
const HOST_REVOKE_PATH = "/v1/hosts/revoke";

export const HOST_REVOKE_REQUEST_TIMEOUT_MS = 10_000;

export type HostRevokeFailureKind =
  /** The access token is missing/expired/revoked (401). */
  | "unauthorized"
  /** No such bound host (404); it is already gone. */
  | "not_found"
  /** The WeChat account is not the unique administrator. Terminal. */
  | "non_admin"
  /** No credential was available locally, so nothing was sent. */
  | "missing_credential"
  /** The host id did not satisfy the protocol's `RemoteId` rule, so nothing was sent. */
  | "invalid_request"
  | "unsupported_version"
  /** The request never produced an answer (offline, DNS, TLS, timeout). */
  | "network"
  /** An answer arrived but did not satisfy the frozen body contract (or echoed another host). */
  | "invalid_response"
  | "rate_limited"
  | "server_error";

export interface HostRevokeFailure {
  readonly kind: HostRevokeFailureKind;
  /** Protocol error code when the server spoke `StructuredError`; otherwise null. */
  readonly code: RemoteErrorCode | null;
  /** Fixed, redacted, safe to render. Never contains a token or endpoint. */
  readonly message: string;
  readonly retryable: boolean;
  readonly statusCode: number | null;
}

export type HostRevokeOutcome =
  | { readonly ok: true; readonly value: HostRevokeResponse }
  | { readonly ok: false; readonly failure: HostRevokeFailure };

export interface HostRevokeClient {
  /** Derived from the environment table; exposed for diagnostics, never settable. */
  readonly httpBaseUrl: string;
  /** Revokes one bound host. The token is used for this call only. */
  revoke(accessToken: string | null, hostId: string): Promise<HostRevokeOutcome>;
}

export interface HostRevokeClientOptions {
  readonly api: Pick<WechatApi, "request">;
  readonly environment: ResolvedEnvironment;
  readonly timeoutMs?: number;
}

const FAILURE_MESSAGES: Readonly<Record<HostRevokeFailureKind, string>> = {
  unauthorized: "登录状态已失效（401），请重新登录后再撤销主机。",
  not_found: "该主机不存在或已解除绑定（404），无需再次撤销。",
  non_admin: "当前微信账号不是唯一管理员，无法撤销主机。",
  missing_credential: "请先完成微信管理员登录，再撤销主机。",
  invalid_request: "主机标识无效，未发送撤销请求。",
  unsupported_version: "客户端协议版本不受支持，请升级小程序。",
  network: "网络不可用，未能撤销主机；绑定仍然有效，可稍后重试。",
  invalid_response: "Relay 响应不符合协议 v1，已拒绝撤销结果。",
  rate_limited: "请求过于频繁，请稍后再试。",
  server_error: "Relay 暂时不可用，请稍后重试。"
};

/** Maps a `StructuredError` code to the operator-facing reaction. */
export function kindForHostRevokeErrorCode(code: RemoteErrorCode): HostRevokeFailureKind {
  switch (code) {
    case "unauthorized":
      return "unauthorized";
    case "not_found":
      return "not_found";
    case "forbidden":
      return "non_admin";
    case "invalid_request":
    case "method_not_allowed":
      return "invalid_request";
    case "unsupported_version":
      return "unsupported_version";
    case "backpressure":
      return "rate_limited";
    case "host_offline":
    case "rpc_timeout":
    case "internal_error":
    default:
      return "server_error";
  }
}

/** Fallback when the server answered with a non-contract body (proxy, captive portal, drift). */
function kindForStatus(statusCode: number): HostRevokeFailureKind {
  switch (statusCode) {
    case 400:
      return "invalid_request";
    case 401:
      return "unauthorized";
    case 403:
      return "non_admin";
    case 404:
      return "not_found";
    case 405:
      return "invalid_request";
    case 426:
      return "unsupported_version";
    case 429:
      return "rate_limited";
    default:
      return statusCode >= 500 ? "server_error" : "invalid_response";
  }
}

function failure(
  kind: HostRevokeFailureKind,
  options: {
    readonly code?: RemoteErrorCode | null;
    readonly retryable?: boolean;
    readonly statusCode?: number | null;
  } = {}
): HostRevokeFailure {
  return {
    kind,
    code: options.code ?? null,
    message: FAILURE_MESSAGES[kind],
    retryable: options.retryable ?? (kind === "network" || kind === "server_error" || kind === "rate_limited"),
    statusCode: options.statusCode ?? null
  };
}

export function createHostRevokeClient(options: HostRevokeClientOptions): HostRevokeClient {
  const { api, environment } = options;
  const timeoutMs = options.timeoutMs ?? HOST_REVOKE_REQUEST_TIMEOUT_MS;

  // Re-prove the endpoint at construction, exactly like `authClient`/`pairingClient`:
  // `<scheme>://<host>` only, and a prod build may never talk to a plaintext host.
  const parsed = parseEndpoint(environment.httpBaseUrl);
  if (parsed.protocol !== "http" && parsed.protocol !== "https") {
    throw new Error(`host revoke base URL must use http or https, got ${parsed.protocol}`);
  }
  if (environment.name === "prod" && parsed.protocol !== "https") {
    throw new Error("prod host revoke base URL must use https");
  }
  const httpBaseUrl = environment.httpBaseUrl;

  async function post(
    accessToken: string,
    body: unknown
  ): Promise<
    | { readonly kind: "response"; readonly statusCode: number; readonly data: unknown }
    | { readonly kind: "transport_failure"; readonly failure: HostRevokeFailure }
  > {
    try {
      const result = await api.request<unknown>({
        url: `${httpBaseUrl}${HOST_REVOKE_PATH}`,
        method: "POST",
        header: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`
        },
        data: body,
        timeout: timeoutMs
      });
      return { kind: "response", statusCode: result.statusCode, data: result.data };
    } catch {
      // The platform error may embed the URL or the request; it is deliberately not surfaced.
      return { kind: "transport_failure", failure: failure("network", { retryable: true }) };
    }
  }

  return {
    httpBaseUrl,

    async revoke(accessToken, hostId) {
      if (typeof accessToken !== "string" || accessToken.length === 0) {
        return { ok: false, failure: failure("missing_credential") };
      }

      // Validate the exact wire body before it can be sent. This rejects an empty/oversized host
      // id and any unknown field; the request target is still assembled only from the fixed path.
      const body = parseHostRevokeRequest({ hostId });
      if (!body.ok) {
        return { ok: false, failure: failure("invalid_request") };
      }

      const outcome = await post(accessToken, body.value);
      if (outcome.kind === "transport_failure") {
        return { ok: false, failure: outcome.failure };
      }

      if (outcome.statusCode !== 200) {
        const parsedError = parseHttpBody("HttpError", outcome.data);
        if (!parsedError.ok) {
          return {
            ok: false,
            failure: failure(kindForStatus(outcome.statusCode), { statusCode: outcome.statusCode })
          };
        }
        const error: HttpError = parsedError.value;
        const kind = kindForHostRevokeErrorCode(error.code);
        return {
          ok: false,
          failure: failure(kind, {
            code: error.code,
            retryable: error.retryable === true || kind === "network" || kind === "server_error",
            statusCode: outcome.statusCode
          })
        };
      }

      const parsedBody = parseHostRevokeResponse(outcome.data);
      if (!parsedBody.ok || parsedBody.value.hostId !== body.value.hostId) {
        // A response that echoes another host must never make the caller clear its selection.
        return {
          ok: false,
          failure: failure("invalid_response", { statusCode: outcome.statusCode, retryable: false })
        };
      }
      return { ok: true, value: parsedBody.value };
    }
  };
}
