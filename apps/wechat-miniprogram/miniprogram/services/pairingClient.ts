/**
 * Companion HTTP client for one-time host pairing (`protocol/remote/v1/http.schema.json`).
 *
 *   POST /v1/pairings/claim   admin access token + { pairingId, secret } -> host identity
 *
 * Deliberate properties:
 *
 * - **The endpoint is not operator input.** The base URL is taken from the resolved environment
 *   table, with no setter. A scanned QR payload cannot change it: the only accepted payload shape
 *   is `freebuddy-remote://pair/v1?pairingId=…&secret=…`, and the request target is always
 *   `<configured base>/v1/pairings/claim`.
 * - **The body is exactly the frozen contract.** `pairingId` + `secret` are admitted through
 *   `parsePairingClaimRequest` before a request is built, so a display code, a short secret or an
 *   unknown field never leaves the device. `displayCode` is a caption, not a credential.
 * - **The access token is a header, never a URL or a body field.**
 * - **No secret is echoed.** Failures carry a fixed, UI-safe message; the request body, the
 *   pairing secret and the access token are never included in a failure, a log or a thrown value.
 * - **Failure is a value, not an exception**, and the failure kinds are the ones the operator
 *   needs to act on: expired / already claimed / not found / non-admin / unauthorized / network /
 *   invalid response / rate limited / server error.
 */

import { parseEndpoint, type ResolvedEnvironment } from "../config/runtimeConfig";
import {
  parseHttpBody,
  parsePairingClaimRequest,
  type HttpError,
  type PairingClaimResponse,
  type RemoteErrorCode
} from "../protocol/index";
import type { WechatApi } from "../platform/wechatApi";

/** Path fixed by the companion HTTP contract; never assembled from caller input. */
const PAIRING_CLAIM_PATH = "/v1/pairings/claim";

export const PAIRING_REQUEST_TIMEOUT_MS = 10_000;

export type PairingFailureKind =
  /** The host's 5-minute pairing window elapsed; a new QR is required. */
  | "expired"
  /** Already claimed (including a concurrent claim that won the race). */
  | "already_claimed"
  /** Unknown pairing id, or the pairing was removed. */
  | "not_found"
  /** The WeChat account is not the unique administrator. Terminal. */
  | "non_admin"
  /** The access token is missing/expired/revoked. */
  | "unauthorized"
  | "unsupported_version"
  | "invalid_request"
  /** No credential was available locally, so nothing was sent. */
  | "missing_credential"
  /** The request never produced an answer (offline, DNS, TLS, timeout). */
  | "network"
  /** An answer arrived but did not satisfy the frozen body contract. */
  | "invalid_response"
  | "rate_limited"
  | "server_error";

export interface PairingFailure {
  readonly kind: PairingFailureKind;
  /** Protocol error code when the server spoke `StructuredError`; otherwise null. */
  readonly code: RemoteErrorCode | null;
  /** Fixed, redacted, safe to render. Never contains a secret, token or endpoint. */
  readonly message: string;
  readonly retryable: boolean;
  readonly statusCode: number | null;
}

export type PairingClaimOutcome =
  | { readonly ok: true; readonly value: PairingClaimResponse }
  | { readonly ok: false; readonly failure: PairingFailure };

export interface PairingClient {
  /** Derived from the environment table; exposed for diagnostics, never settable. */
  readonly httpBaseUrl: string;
  /** Claims one pairing. The token and secret are used for this call only. */
  claim(
    accessToken: string | null,
    pairingId: string,
    secret: string
  ): Promise<PairingClaimOutcome>;
}

export interface PairingClientOptions {
  readonly api: Pick<WechatApi, "request">;
  readonly environment: ResolvedEnvironment;
  readonly timeoutMs?: number;
}

const FAILURE_MESSAGES: Readonly<Record<PairingFailureKind, string>> = {
  expired: "配对已过期，请在桌面端重新生成二维码后重试。",
  already_claimed: "该配对已被领取，请重新生成二维码。",
  not_found: "配对不存在或已失效，请重新生成二维码。",
  non_admin: "当前微信账号不是唯一管理员，无法配对。",
  unauthorized: "鉴权未通过（登录状态已失效或配对 secret 不正确），请核对后重试或重新登录。",
  unsupported_version: "客户端协议版本不受支持，请升级小程序。",
  invalid_request: "配对信息格式无效，请重新扫码或核对配对 ID 与 secret。",
  missing_credential: "请先完成微信管理员登录，再提交配对。",
  network: "网络不可用，未能提交配对；可稍后重试。",
  invalid_response: "Relay 响应不符合协议 v1，已拒绝。",
  rate_limited: "请求过于频繁，请稍后再试。",
  server_error: "Relay 暂时不可用，请稍后重试。"
};

/** Maps a `StructuredError` code to the operator-facing reaction. */
export function kindForPairingErrorCode(code: RemoteErrorCode): PairingFailureKind {
  switch (code) {
    case "request_expired":
      return "expired";
    case "conflict":
    case "duplicate_request":
      return "already_claimed";
    case "not_found":
      return "not_found";
    case "forbidden":
      return "non_admin";
    case "unauthorized":
      return "unauthorized";
    case "unsupported_version":
      return "unsupported_version";
    case "invalid_request":
    case "method_not_allowed":
      return "invalid_request";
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
function kindForStatus(statusCode: number): PairingFailureKind {
  switch (statusCode) {
    case 400:
      return "invalid_request";
    case 401:
      return "unauthorized";
    case 403:
      return "non_admin";
    case 404:
      return "not_found";
    case 408:
      return "expired";
    case 409:
      return "already_claimed";
    case 426:
      return "unsupported_version";
    case 429:
      return "rate_limited";
    default:
      return statusCode >= 500 ? "server_error" : "invalid_response";
  }
}

function failure(
  kind: PairingFailureKind,
  options: { readonly code?: RemoteErrorCode | null; readonly retryable?: boolean; readonly statusCode?: number | null } = {}
): PairingFailure {
  return {
    kind,
    code: options.code ?? null,
    message: FAILURE_MESSAGES[kind],
    retryable: options.retryable ?? (kind === "network" || kind === "server_error" || kind === "rate_limited"),
    statusCode: options.statusCode ?? null
  };
}

export function createPairingClient(options: PairingClientOptions): PairingClient {
  const { api, environment } = options;
  const timeoutMs = options.timeoutMs ?? PAIRING_REQUEST_TIMEOUT_MS;

  // Re-prove the endpoint at construction, exactly like `authClient`: `<scheme>://<host>` only,
  // and a prod build may never talk to a plaintext host. Calling this with a QR-derived URL would
  // therefore throw rather than redirect a pairing secret.
  const parsed = parseEndpoint(environment.httpBaseUrl);
  if (parsed.protocol !== "http" && parsed.protocol !== "https") {
    throw new Error(`pairing base URL must use http or https, got ${parsed.protocol}`);
  }
  if (environment.name === "prod" && parsed.protocol !== "https") {
    throw new Error("prod pairing base URL must use https");
  }
  const httpBaseUrl = environment.httpBaseUrl;

  async function post(
    accessToken: string,
    body: unknown
  ): Promise<
    | { readonly kind: "response"; readonly statusCode: number; readonly data: unknown }
    | { readonly kind: "transport_failure"; readonly failure: PairingFailure }
  > {
    try {
      const result = await api.request<unknown>({
        url: `${httpBaseUrl}${PAIRING_CLAIM_PATH}`,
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

    async claim(accessToken, pairingId, secret) {
      if (typeof accessToken !== "string" || accessToken.length === 0) {
        return { ok: false, failure: failure("missing_credential") };
      }

      // Validate the exact wire body before it can be sent. `parsePairingClaimRequest` rejects a
      // short/absent secret, a missing pairing id, a display code and any unknown field.
      const body = parsePairingClaimRequest({ pairingId, secret });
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
          return { ok: false, failure: failure(kindForStatus(outcome.statusCode), { statusCode: outcome.statusCode }) };
        }
        const error: HttpError = parsedError.value;
        const kind = kindForPairingErrorCode(error.code);
        return {
          ok: false,
          failure: failure(kind, {
            code: error.code,
            retryable: error.retryable === true || kind === "network" || kind === "server_error",
            statusCode: outcome.statusCode
          })
        };
      }

      const parsedBody = parseHttpBody("PairingClaimResponse", outcome.data);
      if (!parsedBody.ok) {
        return {
          ok: false,
          failure: failure("invalid_response", { statusCode: outcome.statusCode, retryable: false })
        };
      }
      return { ok: true, value: parsedBody.value };
    }
  };
}
