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
export const DEV_DESKTOP_HTTP_BASE_URL = "http://127.0.0.1:29082";
export const DEV_DESKTOP_WS_BASE_URL = "ws://127.0.0.1:29082";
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

/** Shown on the entry so a DEV connection is never mistaken for a WeChat administrator login. */
export const DEV_DESKTOP_NOTICE =
  "仅 develop 构建可用：直连固定本机地址 127.0.0.1:29082 与固定主机 host_dev_desktop。" +
  "粘贴启动端打印的临时令牌后连接；令牌只保存在内存，输入框会清空且不打印。" +
  "这是 Relay 的 DEV 操作令牌，不是微信管理员登录，不会向本机发送已保存的微信凭据，也不会改动其它环境的登录状态、主机或游标。" +
  "连接会安全关闭原有连接，全程只保留一个 socket。";
