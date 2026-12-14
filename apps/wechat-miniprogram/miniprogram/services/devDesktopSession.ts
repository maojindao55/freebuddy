/**
 * Credential stub for the develop-only "连接本机开发版" session.
 *
 * The shortcut must never present a WeChat identity, and above all must never put an already
 * stored WeChat access token on the wire to the local Relay. The normal `services/authSession.ts`
 * seam deliberately prefers a DEV token over a WeChat token, but it still *falls back* to the
 * persisted WeChat token; that is correct for the normal app and wrong for this entry. So this
 * module owns a narrow `AuthSession` whose only source is the in-memory operator token created
 * for this one session. It:
 *
 * - reads the token from its own `OperatorTokenSession` (never from `tokenStore.ts`);
 * - refuses `loginWithWeChat()` — real login must not land on the local Relay;
 * - performs no HTTP refresh/revocation at all — logout only drops the in-memory token;
 * - publishes no credential material in its state.
 *
 * The rest of the session (socket, recovery, stores, send flow) is assembled by
 * `services/appSession.ts`, which injects this stub together with memory-only host/cursor/storage
 * so switching sessions cannot write or clear another environment's persisted state.
 */

import type { AdminCredential } from "./adminConnection";
import type { OperatorTokenSession } from "./adminSession";
import type {
  AuthSession,
  AuthState,
  LoginOutcome,
  LogoutOutcome
} from "./authSession";
import type { RemoteErrorCode } from "../protocol/index";

export interface DevDesktopAuthOptions {
  readonly tokenSession: OperatorTokenSession;
  readonly httpBaseUrl: string;
}

/** The local entry must never start a real WeChat login. */
export const DEV_DESKTOP_LOGIN_REFUSED = "本机开发版入口不提供微信登录；请从普通登录入口操作。";

export function createDevDesktopAuth(options: DevDesktopAuthOptions): AuthSession {
  const { tokenSession } = options;
  const listeners = new Set<(state: AuthState) => void>();

  const credential: AdminCredential = {
    getAccessToken: () => tokenSession.readToken(),
    // A static operator token is not rotatable; a refusal is terminal for this session.
    handleAuthRejected: () => Promise.resolve(false),
    clear: () => tokenSession.clear()
  };

  function state(): AuthState {
    const has = tokenSession.hasToken();
    return {
      mode: "dev",
      status: has ? "signedIn" : "signedOut",
      hasCredential: has,
      accessExpiresAtMs: null,
      refreshExpiresAtMs: null,
      accessExpired: false,
      refreshExpired: false,
      lastErrorKind: null,
      lastError: ""
    };
  }

  function publish(): void {
    const next = state();
    for (const listener of [...listeners]) {
      listener(next);
    }
  }

  return {
    credential,
    httpBaseUrl: options.httpBaseUrl,

    getState: state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    loginWithWeChat(): Promise<LoginOutcome> {
      // No `wx.login`, no HTTP call, no persisted write: forbidden on this entry.
      return Promise.resolve({
        ok: false,
        kind: "unauthorized",
        message: DEV_DESKTOP_LOGIN_REFUSED
      });
    },

    needsRefresh() {
      return false;
    },

    refreshNow(): Promise<boolean> {
      return Promise.resolve(false);
    },

    pendingRefresh() {
      return null;
    },

    handleAuthRejected(_code: RemoteErrorCode | null): Promise<boolean> {
      return Promise.resolve(false);
    },

    logout(): Promise<LogoutOutcome> {
      // Memory-only cleanup: no server revocation, no WeChat storage access.
      tokenSession.clear();
      publish();
      return Promise.resolve({ localCleared: true, revoked: "skipped" });
    },

    getAccessToken() {
      return tokenSession.readToken();
    },

    hasCredential() {
      return tokenSession.hasToken();
    },

    invalidate() {
      // Nothing asynchronous exists on this entry; kept so a reversible suspend is uniform.
    },

    dispose() {
      tokenSession.clear();
      listeners.clear();
    }
  };
}
