/**
 * Develop-only "连接本机开发版" shortcut.
 *
 * This is deliberately a **separate** target from the named environment table and from the
 * existing `local-send` fixture: it is not an environment override, it is not operator input,
 * and it never appears in a `trial`/`release` build. The daily `npm run dev` desktop prints a
 * short-lived operator token; this entry lets the operator paste that token and connect straight
 * to the loopback Relay it started, with the host id pinned by the desktop side.
 *
 * The two properties that make the shortcut safe are structural, not UI conventions:
 *
 * - the HTTP/WS base URLs and the host id are **fixed literals** in this file. No QR code, deep
 *   link, storage slot or input field can change them, so "arbitrary endpoint" is not reachable.
 * - the gate only opens for `develop`. `trial` and `release` are refused before any socket is
 *   created, and the loopback assertion re-checks that the literals really are loopback.
 *
 * A connection through this entry is **not** a WeChat administrator session. It must never carry
 * a stored WeChat credential (see `services/devDesktopSession.ts`), and it must never touch the
 * persisted credential/host/cursor of any other environment.
 */

import { isLiteralLoopbackEndpoint } from "./devAccess";
import type { RelayEnvironment } from "./environments";
import type { ResolvedEnvironment } from "./runtimeConfig";
import type { MiniProgramEnvVersion } from "../platform/wechatApi";

/** Fixed loopback endpoint of the desktop-side `npm run dev` opt-in. Never input. */
export const DEV_DESKTOP_PORT = 29082;
export const DEV_DESKTOP_HTTP_BASE_URL = `http://127.0.0.1:${DEV_DESKTOP_PORT}`;
export const DEV_DESKTOP_WS_BASE_URL = `ws://127.0.0.1:${DEV_DESKTOP_PORT}`;
/** Fixed host id used by the desktop dev session. Never input, never discovered. */
export const DEV_DESKTOP_HOST_ID = "host_dev_desktop";

/**
 * A dedicated environment record. It is *not* added to `ENVIRONMENTS` and is never written to
 * the override slot, so `dev`/`trial`/`prod` defaults and the `local-send` (29081) fixture are
 * left byte-for-byte unchanged.
 */
export const DEV_DESKTOP_ENVIRONMENT: RelayEnvironment = {
  name: "local",
  httpBaseUrl: DEV_DESKTOP_HTTP_BASE_URL,
  wsBaseUrl: DEV_DESKTOP_WS_BASE_URL,
  allowInsecureTransport: true,
  debugLogging: true
};

/** The resolved shape consumed by `createAppSession` (same literals, explicit provenance). */
export const DEV_DESKTOP_RESOLVED_ENVIRONMENT: ResolvedEnvironment = {
  name: DEV_DESKTOP_ENVIRONMENT.name,
  httpBaseUrl: DEV_DESKTOP_HTTP_BASE_URL,
  wsBaseUrl: DEV_DESKTOP_WS_BASE_URL,
  debugLogging: DEV_DESKTOP_ENVIRONMENT.debugLogging,
  source: "override"
};

export type DevDesktopBlockReason = "trial_or_release_build" | "endpoint_not_literal_loopback";

export type DevDesktopAvailability =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: DevDesktopBlockReason; readonly message: string };

const BLOCKED_MESSAGES: Readonly<Record<DevDesktopBlockReason, string>> = {
  trial_or_release_build: "连接本机开发版只在 develop 构建开放，试用版与正式版不可用。",
  endpoint_not_literal_loopback: "固定端点必须是字面回路地址（127.0.0.1），拒绝主机名或其它地址。"
};

/** Develop-only gate. No arming step, no stored opt-in: the entry itself is the explicit action. */
export function evaluateDevDesktopAccess(
  envVersion: MiniProgramEnvVersion | string | null | undefined
): DevDesktopAvailability {
  if (envVersion !== "develop") {
    return {
      allowed: false,
      reason: "trial_or_release_build",
      message: BLOCKED_MESSAGES.trial_or_release_build
    };
  }
  if (
    !isLiteralLoopbackEndpoint(DEV_DESKTOP_HTTP_BASE_URL) ||
    !isLiteralLoopbackEndpoint(DEV_DESKTOP_WS_BASE_URL)
  ) {
    return {
      allowed: false,
      reason: "endpoint_not_literal_loopback",
      message: BLOCKED_MESSAGES.endpoint_not_literal_loopback
    };
  }
  return { allowed: true };
}

export type DevDesktopTargetResolution =
  | {
      readonly ok: true;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly environment: ResolvedEnvironment;
      readonly isLan: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

const INVALID_LAN_HOST_MESSAGE =
  `局域网地址仅支持内网 IPv4（如 192.168.x.x、10.x.x.x 或 172.16-31.x.x，固定端口 ${DEV_DESKTOP_PORT}）。`;

/** Strict RFC1918 private IPv4 validator (no ports, hostnames, schemes, or leading zeros). */
export function isPrivateLanIpv4(host: string): boolean {
  if (typeof host !== "string") {
    return false;
  }
  const parts = host.split(".");
  if (parts.length !== 4) {
    return false;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) {
      return false;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return false;
    }
    octets.push(num);
  }
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Resolves the target Relay endpoints for "连接本机开发版".
 *
 * Only `develop` builds may reach here; `rawLanHost` is restricted to either empty (fixed
 * loopback) or a strict RFC1918 private IPv4 / `127.0.0.1` on the fixed port `29082`.
 */
export function resolveDevDesktopTarget(
  envVersion: MiniProgramEnvVersion | string | null | undefined,
  rawLanHost?: unknown
): DevDesktopTargetResolution {
  const gate = evaluateDevDesktopAccess(envVersion);
  if (!gate.allowed) {
    return { ok: false, reason: gate.message };
  }
  if (rawLanHost === undefined || rawLanHost === null) {
    return {
      ok: true,
      httpBaseUrl: DEV_DESKTOP_HTTP_BASE_URL,
      wsBaseUrl: DEV_DESKTOP_WS_BASE_URL,
      environment: DEV_DESKTOP_RESOLVED_ENVIRONMENT,
      isLan: false
    };
  }
  if (typeof rawLanHost !== "string") {
    return { ok: false, reason: INVALID_LAN_HOST_MESSAGE };
  }
  const trimmed = rawLanHost.trim();
  if (trimmed.length === 0) {
    return {
      ok: true,
      httpBaseUrl: DEV_DESKTOP_HTTP_BASE_URL,
      wsBaseUrl: DEV_DESKTOP_WS_BASE_URL,
      environment: DEV_DESKTOP_RESOLVED_ENVIRONMENT,
      isLan: false
    };
  }
  const portSuffix = `:${DEV_DESKTOP_PORT}`;
  const ip = trimmed.endsWith(portSuffix) ? trimmed.slice(0, -portSuffix.length) : trimmed;
  if (ip !== "127.0.0.1" && !isPrivateLanIpv4(ip)) {
    return { ok: false, reason: INVALID_LAN_HOST_MESSAGE };
  }
  const httpBaseUrl = `http://${ip}:${DEV_DESKTOP_PORT}`;
  const wsBaseUrl = `ws://${ip}:${DEV_DESKTOP_PORT}`;
  return {
    ok: true,
    httpBaseUrl,
    wsBaseUrl,
    environment: {
      name: DEV_DESKTOP_ENVIRONMENT.name,
      httpBaseUrl,
      wsBaseUrl,
      debugLogging: DEV_DESKTOP_ENVIRONMENT.debugLogging,
      source: "override"
    },
    isLan: ip !== "127.0.0.1"
  };
}

export const DEV_DESKTOP_LAN_QR_PREFIX = "freebuddy-dev-lan://connect/v1?";
export const MAX_DEV_DESKTOP_LAN_QR_CHARS = 640;

export type DevDesktopLanQrParseResult =
  | { readonly ok: true; readonly ip: string; readonly token: string }
  | { readonly ok: false; readonly reason: string };

const INVALID_LAN_QR_MESSAGE = "不是有效的局域网开发版二维码，请扫描启动端终端打印的 --lan 二维码。";

/**
 * Strictly validates a develop-only LAN connect QR payload (`freebuddy-dev-lan://connect/v1?ip=...&token=...`).
 *
 * Unknown query keys, formal M4 pairing QRs, public IPs, hostnames, ports, fragments, and whitespace are rejected,
 * and neither the raw payload nor the token is ever echoed in error messages.
 */
export function parseDevDesktopLanQrPayload(raw: unknown): DevDesktopLanQrParseResult {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
  }
  if (raw.length > MAX_DEV_DESKTOP_LAN_QR_CHARS || /\s/.test(raw) || raw.includes("#")) {
    return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
  }
  if (!raw.startsWith(DEV_DESKTOP_LAN_QR_PREFIX)) {
    return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
  }
  const query = raw.slice(DEV_DESKTOP_LAN_QR_PREFIX.length);
  if (query.length === 0) {
    return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
  }

  let ip: string | undefined;
  let token: string | undefined;
  for (const part of query.split("&")) {
    if (part.length === 0) {
      return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
    }
    const eq = part.indexOf("=");
    if (eq <= 0) {
      return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
    }
    const rawKey = part.slice(0, eq);
    const rawVal = part.slice(eq + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey);
      value = decodeURIComponent(rawVal);
    } catch {
      return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
    }
    if (key === "ip") {
      if (ip !== undefined) {
        return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
      }
      ip = value;
    } else if (key === "token") {
      if (token !== undefined) {
        return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
      }
      token = value;
    } else {
      return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
    }
  }

  if (ip === undefined || !isPrivateLanIpv4(ip)) {
    return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
  }
  if (token === undefined || token.length === 0 || token.length > 512 || /\s/.test(token)) {
    return { ok: false, reason: INVALID_LAN_QR_MESSAGE };
  }
  return { ok: true, ip, token };
}

/** Shown on the entry so a DEV connection is never mistaken for a WeChat administrator login. */
export const DEV_DESKTOP_NOTICE =
  "仅 develop 构建可用：直连固定本机地址 127.0.0.1:29082 与固定主机 host_dev_desktop。" +
  "粘贴启动端打印的临时令牌后连接；令牌只保存在内存，输入框会清空且不打印。" +
  "这是 Relay 的 DEV 操作令牌，不是微信管理员登录，不会向本机发送已保存的微信凭据，也不会改动其它环境的登录状态、主机或游标。" +
  "连接会安全关闭原有连接，全程只保留一个 socket。";
