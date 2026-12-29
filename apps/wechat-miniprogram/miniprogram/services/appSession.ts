/**
 * App-scoped session: the one place the transport, the recovery layer and the DEV gate are
 * assembled.
 *
 * The mini program may be reclaimed at any moment, and pages come and go with navigation, so
 * everything with a lifetime longer than a page lives here and is owned by the App:
 *
 * - exactly **one** `AdminConnection` (one socket, one RPC client, one resume manager) per
 *   process. Pages receive typed reads and stores; they never see a socket and never call
 *   `wx.connectSocket`.
 * - exactly **one** network-status listener. The socket already suppresses duplicate reconnect
 *   timers, but re-registering on every `onShow` would still leak listeners across a long
 *   session, so registration is idempotent.
 * - `onShow` re-evaluates the connection (a backgrounded mini program must not assume its socket
 *   survived) and `onHide` persists the cursor before WeChat may freeze the process.
 * - the administrator credential (`services/authSession.ts`): a WeChat-issued, persisted session
 *   refreshed on foreground, plus the local-only DEV operator token. The pages never hold either;
 *   they ask this session, which is also what the transport's credential seam reads.
 *
 * This file decides *nothing* about what the wire means — that is `services/adminState.ts`. It only
 * supplies the write gate and the SDK entropy source.
 */

import { getActiveEnvironment, isLocalSendFixture, type ResolvedEnvironment } from "../config/runtimeConfig";
import {
  createHostTargetRegistry,
  createWechatHostTargetStorage,
  sanitizeHostId,
  type HostTargetRegistry
} from "../config/hostTarget";
import {
  DEV_DESKTOP_HOST_ID,
  resolveDevDesktopTarget
} from "../config/devDesktop";
import type { AdminConnection } from "./adminConnection";
import { createAdminConnection } from "./adminConnection";
import type { SocketTaskLike, WechatApi } from "../platform/wechatApi";
import { getWechatApi } from "../platform/wechatApiProvider";
import {
  createMemoryResumeCursorStorage,
  createWechatResumeCursorStorage,
  type ResumeCursorStorage
} from "./resumeCursorStorage";
import { createDefaultScheduler, nextIdFactory, type IdFactory, type Scheduler } from "../utils/scheduler";
import { createDevConnectController, type DevConnectController } from "./devConnect";
import { createWechatEntropy, type SecureEntropy } from "./writeRpc";
import { createAuthSession, type AuthSession } from "./authSession";
import { createAttachmentClient, type AttachmentClient } from "./attachmentClient";
import { createOperatorTokenSession, getOperatorTokenSession, type OperatorTokenSession } from "./adminSession";
import { createDevDesktopAuth } from "./devDesktopSession";
import {
  createDemoAttachmentClient,
  createDemoAuth,
  createDemoEntropy,
  createDemoSandboxHost,
  DEMO_HOST_ID,
  type DemoSandboxHost
} from "./demoSandbox";
import type { AuthTokenStore } from "./tokenStore";
import { createWechatBriefCacheStorage } from "./briefFlow";
import { createWechatButlerCacheStorage } from "./butlerFlow";
import { createYearReviewHistory } from "./yearReviewHistory";
import { createAdminStores, type AdminStores } from "../stores/adminStores";

/** The admin endpoint is derived from the environment table; it is never operator input. */
export function adminSocketUrlFor(wsBaseUrl: string): string {
  return `${wsBaseUrl}/v1/ws/admin`;
}

export interface AppSessionOptions {
  readonly api: WechatApi;
  readonly environment: ResolvedEnvironment;
  readonly clientVersion?: string;
  readonly scheduler?: Scheduler;
  readonly nextId?: IdFactory;
  /** Injection point for tests; production always builds one connection. */
  readonly connection?: AdminConnection;
  /** Injection point for tests; production always builds one auth session. */
  readonly auth?: AuthSession;
  readonly tokenStore?: AuthTokenStore;
  /** In-memory DEV credential, shared by the DEV controller and the auth session. */
  readonly devTokenSession?: OperatorTokenSession;
  /**
   * Fully isolated seams for the develop-only "本机开发版" session. When omitted, the normal
   * session keeps its process-wide stores/host target and WeChat-backed cursor storage.
   */
  readonly hostTarget?: HostTargetRegistry;
  readonly stores?: AdminStores;
  readonly resumeStorage?: ResumeCursorStorage;
  /** Overrides the local-DEV write gate for the isolated session. */
  readonly canWrite?: () => boolean;
  /** Lock the fixed local desktop target against the legacy DEV panel. */
  readonly lockTarget?: boolean;
  /** Explicit host id to lock when `lockTarget` is true. Defaults to `DEV_DESKTOP_HOST_ID`. */
  readonly lockedHostId?: string;
  /** Optional socket factory seam (used by the local in-memory Demo Sandbox). */
  readonly createSocket?: (url: string) => SocketTaskLike;
  /** Optional write-entropy seam (used by the local in-memory Demo Sandbox). */
  readonly entropy?: SecureEntropy;
  /** Optional attachment client override (used by Demo Sandbox or tests). */
  readonly attachments?: AttachmentClient;
}

export interface AppSession {
  readonly environment: ResolvedEnvironment;
  /** The App-owned platform adapter; pages receive it, they never build one. */
  readonly api: WechatApi;
  readonly connection: AdminConnection;
  readonly dev: DevConnectController;
  /** Administrator authentication (WeChat login, rotation, logout). */
  readonly auth: AuthSession;
  /** Registers the single network listener. Idempotent. */
  start(): void;
  onShow(): void;
  onHide(): void;
  /** Unregisters the network listener and tears the connection down. */
  dispose(): void;
  /**
   * Reversibly detach this session without touching persisted state: the single socket is closed
   * and in-flight work is settled, but no WeChat token/host/cursor is written or cleared and the
   * in-memory context can be resumed by `start()` later.
   */
  suspend(): void;
  /** Restore a suspended session: re-arm its listener and let it reconnect with its own credential. */
  resume(): void;
}

export function createAppSession(options: AppSessionOptions): AppSession {
  const { api, environment } = options;
  const envVersion = api.getEnvVersion();
  const clientVersion = options.clientVersion ?? api.getClientInfo().version ?? "0.0.0";

  // One DEV credential instance for the whole process: the DEV controller writes through the
  // connection, and the auth session reads the same object, so both always agree on whether a DEV
  // token is in force.
  const devTokenSession = options.devTokenSession ?? getOperatorTokenSession();

  // Set once the local DEV controller exists. Read lazily by the write gate: by the time a send
  // is tapped the controller is always present, but construction order keeps the transport pure.
  let devController: DevConnectController | null = null;

  const auth =
    options.auth ??
    createAuthSession({
      api,
      environment,
      clientVersion,
      tokenStore: options.tokenStore,
      devSession: devTokenSession,
      // A foreground socket can be closed before a refresh response reaches storage. If the
      // backoff timer then finds the old access token expired, the transport rests in `signedOut`;
      // the new credential must resume it without waiting for another onShow. The connection
      // guards background, explicit close, dispose and "not actually broken".
      onCredentialRefreshed: () => {
        connection.resumeAfterCredentialRefresh();
      }
    });

  // Persist selected hostId only for WeChat administrator sessions; DEV sessions keep it in memory.
  // An injected registry (the local-dev-desktop session) has no WeChat storage at all.
  const hostTarget =
    options.hostTarget ??
    createHostTargetRegistry({
      storage: createWechatHostTargetStorage(api),
      shouldPersist: () => auth.getState().mode === "wechat"
    });

  // Demo and local desktop sessions must not touch the normal administrator's caches.
  const isolated = options.lockTarget === true || !!options.resumeStorage;
  const connection: AdminConnection =
    options.connection ??
    createAdminConnection({
      adminSocketUrl: adminSocketUrlFor(environment.wsBaseUrl),
      clientVersion,
      showRelayCloseReason: envVersion === "develop",
      createSocket: options.createSocket ?? ((url) => api.connectSocket({ url })),
      scheduler: options.scheduler ?? createDefaultScheduler(),
      isoNow: () => new Date().toISOString(),
      nextId: options.nextId ?? nextIdFactory,
      stores: options.stores,
      tokenSession: devTokenSession,
      // The transport never learns where a token came from: it asks this credential.
      credential: auth.credential,
      attachments:
        options.attachments ??
        createAttachmentClient({
          api,
          httpBaseUrl: auth.httpBaseUrl,
          credential: auth.credential
        }),
      hostTarget,
      lockHostId: options.lockTarget === true,
      // The legacy DEV panel can send only through the explicitly selected send fixture.
      // The normal development desktop uses its own fixed session and write gate.
      entropy: options.entropy ?? createWechatEntropy(api),
      canWrite:
        options.canWrite ??
        (() => {
          const authState = auth.getState();
          // M5: the signed-in WeChat administrator (server-issued credential) may drive runs.
          if (authState.mode === "wechat" && authState.status === "signedIn") {
            return true;
          }
          const dev = devController?.getState();
          return (
            envVersion === "develop" &&
            isLocalSendFixture(environment) &&
            dev !== undefined &&
            dev.visible === true &&
            dev.available === true &&
            dev.armed === true &&
            authState.mode === "dev"
          );
        }),
      resumeStorage: options.resumeStorage ?? createWechatResumeCursorStorage(api),
      yearReviews: createYearReviewHistory(isolated ? undefined : api),
      briefCache: isolated ? undefined : createWechatBriefCacheStorage(api, () => auth.getState().mode === "wechat"),
      butlerCache: isolated ? undefined : createWechatButlerCacheStorage(api, () => auth.getState().mode === "wechat")
    });

  const dev = createDevConnectController({
    target: connection,
    envName: environment.name,
    envVersion,
    httpBaseUrl: environment.httpBaseUrl,
    wsBaseUrl: environment.wsBaseUrl,
    lockedHostId: options.lockTarget === true ? (options.lockedHostId ?? DEV_DESKTOP_HOST_ID) : undefined
  });
  devController = dev;

  // Refresh keeps the same administrator. A new login or a revoked credential ends that scope,
  // even when the annual review page is not mounted.
  const offReviewAuth = auth.subscribe(state => {
    if (state.mode === "none" || state.status === "signedOut" || state.status === "authenticating") {
      connection.yearReviews.clearAll();
    }
  });

  let networkUnsubscribe: (() => void) | null = null;
  let lifecycleEpoch = 0;

  function start(): void {
    if (networkUnsubscribe !== null || typeof api.onNetworkStatusChange !== "function") {
      return;
    }
    networkUnsubscribe = api.onNetworkStatusChange((status) => {
      connection.notifyNetworkChange(status.isConnected === true);
    });
  }

  function onShow(): void {
    start();
    const myEpoch = ++lifecycleEpoch;
    // A WeChat credential may have expired while this session was in the background.
    if (auth.needsRefresh()) {
      void auth.refreshNow().then(() => {
        if (myEpoch === lifecycleEpoch) connection.notifyForeground();
      });
      return;
    }
    connection.notifyForeground();
  }

  return {
    environment,
    api,
    connection,
    dev,
    auth,

    start,

    onShow,

    onHide() {
      lifecycleEpoch += 1;
      // WeChat may reclaim the process here, so the cursor is written while it is still accurate.
      connection.notifyBackground();
    },

    dispose() {
      lifecycleEpoch += 1;
      offReviewAuth();
      if (isolated) connection.yearReviews.clearAll();
      if (networkUnsubscribe !== null) {
        try {
          networkUnsubscribe();
        } catch {
          // An unsubscribe that fails must not prevent the rest of the teardown.
        }
        networkUnsubscribe = null;
      }
      connection.dispose();
      auth.dispose();
      dev.disarm();
    },

    suspend() {
      // Reversible detach: unregister this session's listener, cancel in-flight auth work and
      // close its single socket. Deliberately skip `onHide`/`dispose`'s cursor flush and every
      // credential/host/send-state clear.
      lifecycleEpoch += 1;
      if (networkUnsubscribe !== null) {
        try {
          networkUnsubscribe();
        } catch {
          // Nothing else may be skipped because an unsubscribe threw.
        }
        networkUnsubscribe = null;
      }
      // A pending rotation settles before suspend; stale login results may now be dropped.
      auth.invalidate();
      connection.suspend();
    },

    resume() {
      // Restore after a reversible suspend: re-arm the single listener and permit dialing again.
      connection.resumeTransport();
      onShow();
    }
  };
}

let normalSession: AppSession | null = null;
let devDesktopSession: { session: AppSession; isLan: boolean } | null = null;
let demoSession: AppSession | null = null;
let demoSandboxHost: DemoSandboxHost | null = null;
let sessionEpoch = 0;
let desktopActivation = 0;
let manualLoginReturn = false;

/** Remembers that the user deliberately returned to the connect/account page from home. */
export function markManualLoginReturn(): void {
  manualLoginReturn = true;
}

/** Consumes the manual-return flag once when the connect page mounts. */
export function consumeManualLoginReturn(): boolean {
  const value = manualLoginReturn;
  manualLoginReturn = false;
  return value;
}

/** Changes whenever the active App session is swapped; pages use it to rebind on `onShow`. */
export function getSessionEpoch(): number {
  return sessionEpoch;
}

export function isDevDesktopActive(): boolean {
  return devDesktopSession !== null;
}

/** Only the active develop session established with a validated private LAN target qualifies. */
export function isDevDesktopLanSession(session: AppSession): boolean {
  return devDesktopSession?.session === session && devDesktopSession.isLan;
}

function disposeDevDesktop(): void {
  devDesktopSession?.session.dispose();
  devDesktopSession = null;
}

export function isDemoSessionActive(): boolean {
  return demoSession !== null;
}

/**
 * The active App session for this launch. Created on first use so importing this module never
 * needs `wx`. While the isolated Demo Sandbox or develop-only local-desktop session is active,
 * this returns that isolated session instead — pages keep using the same getter and never see
 * two sockets.
 */
export function getAppSession(): AppSession {
  if (demoSession) {
    return demoSession;
  }
  if (devDesktopSession) {
    return devDesktopSession.session;
  }
  if (!normalSession) {
    normalSession = createAppSession({ api: getWechatApi(), environment: getActiveEnvironment() });
  }
  return normalSession;
}

export interface DevDesktopActivationResult {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Switch, in memory only, to a dedicated app-owned session bound to the fixed develop target.
 *
 * The old context is detached before the new one is built, so there is never more than one live
 * socket. Detach uses `suspend()` rather than `dispose()`/`signOut()`: it closes the socket and
 * settles in-flight work but does not flush a cursor, clear a WeChat token, or drop a host target.
 * The new session gets its own token, stores, host registry and cursor storage, all in memory, so
 * no other environment's persisted state is read, written or cleared.
 */
export async function activateDevDesktop(
  rawToken: unknown,
  isRequested: () => boolean = () => true,
  options?: { readonly lanHost?: unknown }
): Promise<DevDesktopActivationResult> {
  const api = getWechatApi();
  const target = resolveDevDesktopTarget(api.getEnvVersion(), options?.lanHost);
  if (!target.ok) {
    return { ok: false, reason: target.reason };
  }
  if (sanitizeHostId(DEV_DESKTOP_HOST_ID) !== DEV_DESKTOP_HOST_ID) {
    return { ok: false, reason: "固定主机标识不符合协议 v1" };
  }

  // Validate before any socket work: an empty or malformed token must never reach the transport.
  const tokenSession = createOperatorTokenSession();
  const accepted = tokenSession.setToken(rawToken as string | null | undefined);
  if (!accepted.accepted) {
    return { ok: false, reason: accepted.reason ?? "令牌无效" };
  }

  const attempt = ++desktopActivation;
  let pending = normalSession?.auth.pendingRefresh();
  while (pending) {
    await pending.catch(() => false);
    if (attempt !== desktopActivation || !isRequested()) break;
    pending = normalSession?.auth.pendingRefresh();
  }
  if (attempt !== desktopActivation || !isRequested()) {
    tokenSession.clear();
    return { ok: false, reason: "本机开发版连接已取消" };
  }

  // Replace an earlier demo or dev-desktop session if one is already active. Same isolation rules.
  if (demoSession) {
    demoSession.dispose();
    demoSession = null;
  }
  if (demoSandboxHost) {
    demoSandboxHost.dispose();
    demoSandboxHost = null;
  }
  disposeDevDesktop();
  // Detach the normal context first: one socket at a time, zero persistence writes.
  if (normalSession) {
    normalSession.suspend();
  }

  // Seed the isolated host registry before the transport is built, then lock it. The host is
  // config, never operator input and never a post-connect mutation.
  const hostTarget = createHostTargetRegistry();
  hostTarget.setHostId(DEV_DESKTOP_HOST_ID);

  const session = createAppSession({
    api,
    environment: target.environment,
    devTokenSession: tokenSession,
    auth: createDevDesktopAuth({ tokenSession, httpBaseUrl: target.httpBaseUrl }),
    stores: createAdminStores(),
    hostTarget,
    resumeStorage: createMemoryResumeCursorStorage(),
    canWrite: () => true,
    lockTarget: true
  });
  session.start();
  session.connection.connect(target.isLan ? "局域网开发版直连" : "本机开发版直连");
  devDesktopSession = { session, isLan: target.isLan };
  sessionEpoch += 1;
  return { ok: true };
}

/** Restore the normal app session. The dev-desktop context is memory-only and is fully dropped. */
export function deactivateDevDesktop(): void {
  desktopActivation += 1;
  if (!devDesktopSession) {
    return;
  }
  disposeDevDesktop();
  sessionEpoch += 1;
  // Restore the previous context completely: listener, dial permission and (if it still has a
  // credential) its own connection. The switch never wrote or cleared its persisted state.
  normalSession?.resume();
}

/**
 * Switch, in memory only, to the public interactive Demo Sandbox.
 *
 * Uses the exact same reversible isolation seam as `activateDevDesktop`: the normal session is
 * suspended (zero persisted WeChat tokens/hosts/cursors touched), zero real network requests are
 * made, and every real Mini Program page runs against an in-memory protocol-v1 demo host.
 */
export function activateDemoSession(): AppSession {
  desktopActivation += 1;
  if (demoSession) {
    demoSession.dispose();
    demoSession = null;
  }
  if (demoSandboxHost) {
    demoSandboxHost.dispose();
    demoSandboxHost = null;
  }
  disposeDevDesktop();
  if (normalSession) {
    normalSession.suspend();
  }

  const api = getWechatApi();
  const environment = getActiveEnvironment();
  const host = createDemoSandboxHost();
  const hostTarget = createHostTargetRegistry();
  hostTarget.setHostId(DEMO_HOST_ID);

  const session = createAppSession({
    api,
    environment,
    auth: createDemoAuth(),
    stores: createAdminStores(),
    hostTarget,
    resumeStorage: createMemoryResumeCursorStorage(),
    createSocket: (url) => host.createSocket(url),
    entropy: createDemoEntropy(api),
    attachments: createDemoAttachmentClient(api, host),
    canWrite: () => true,
    lockTarget: true,
    lockedHostId: DEMO_HOST_ID
  });
  session.start();
  session.connection.connect("体验演示模式");
  demoSandboxHost = host;
  demoSession = session;
  sessionEpoch += 1;
  return session;
}

/** Restore the normal app session. The memory-only Demo Sandbox is cleanly disposed. */
export function deactivateDemoSession(): void {
  if (!demoSession && !demoSandboxHost) {
    return;
  }
  if (demoSession) {
    demoSession.dispose();
    demoSession = null;
  }
  if (demoSandboxHost) {
    demoSandboxHost.dispose();
    demoSandboxHost = null;
  }
  sessionEpoch += 1;
  normalSession?.resume();
}

/** Test/teardown hook. Production never calls it: a session lasts the whole launch. */
export function resetAppSession(): void {
  desktopActivation += 1;
  manualLoginReturn = false;
  if (demoSession) {
    demoSession.dispose();
    demoSession = null;
  }
  if (demoSandboxHost) {
    demoSandboxHost.dispose();
    demoSandboxHost = null;
  }
  disposeDevDesktop();
  if (normalSession) {
    normalSession.dispose();
    normalSession = null;
  }
  sessionEpoch += 1;
}
