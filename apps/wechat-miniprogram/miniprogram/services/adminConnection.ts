/**
 * App-level composition of the W2 transport and the W3 recovery/cache layer.
 *
 * Everything below this file owns exactly one concern (frames, timers, correlation, sequence
 * bookkeeping, cache merges, page-level reads). This module is the only place that knows how they
 * fit together, and it is owned by the App rather than by a page so a navigation can never tear
 * down recovery state.
 *
 * Responsibilities that are *transport* concerns and therefore belong here:
 * - the singleton socket is created once per App; pages receive typed reads, never a socket;
 * - `rpc.response` frames are correlated by the layer that owns pending requests, and every
 *   response is checked against the currently configured host before it can settle anything;
 * - a Relay `error` frame that carries a request id settles that request with the server's own
 *   code, so `host_offline` reaches the UI immediately instead of as a local timeout;
 * - when the transport drops, every in-flight request is failed immediately with
 *   `unknownOutcome: true`. Waiting for the per-request timeout would leave the UI believing a
 *   request is still running after the host could already have applied it;
 * - sign-out additionally drops the in-memory credential, so a later connect cannot reuse it.
 *
 * Sequence/state responsibilities are delegated, not re-implemented: `services/adminState.ts`
 * decides whether a connection resumes or takes a snapshot, whether an event may be applied, and
 * how a snapshot replaces the caches. This file only hands it the frames the transport admitted.
 *
 * The App owns pending writes and uses the typed, gated methods in `services/writeRpc.ts`.
 */

import { getHostTargetRegistry, type HostTargetRegistry, type HostTargetState } from "../config/hostTarget";
import { getAdminStores, type AdminStores } from "../stores/adminStores";
import { MAX_CONVERSATION_ITEMS } from "../stores/conversationStore";
import { buildResumeFrame } from "../protocol/frameRules";
import type { EventFrame, RemoteErrorCode, RemoteId, SnapshotFrame } from "../protocol/remote.generated";
import type { SocketTaskLike } from "../platform/wechatApi";
import type { IdFactory, Scheduler } from "../utils/scheduler";
import { nextIdFactory } from "../utils/scheduler";
import { getOperatorTokenSession, type OperatorTokenSession, type SetTokenResult } from "./adminSession";
import { createAdminState, type AdminState } from "./adminState";
import { createReadRpcApi, type ReadRpcApi } from "./readRpc";
import { createRelaySocket, type ConnectionSnapshot, type RelaySocketHandlers } from "./relaySocket";
import { createRpcClient, DEFAULT_MAX_PENDING, type RpcClient, type RpcFailure } from "./rpcClient";
import { createResumeManager, type ResumeManager } from "./resumeManager";
import type { ResumeCursorStorage } from "./resumeCursorStorage";
import { createActionFlow, type ActionFlow } from "./actionFlow";
import { createNoopAttachmentClient, type AttachmentClient } from "./attachmentClient";
import { createConversationCreateFlow } from "./conversationCreateFlow";
import { createSendFlow, type SendFlow } from "./sendFlow";
import { createUsageFlow, type UsageFlow } from "./usageFlow";
import { createDigestFlow, type DigestFlow } from "./digestFlow";
import { createYearReviewHistory, type YearReviewHistory } from "./yearReviewHistory";
import {
  createBriefFlow,
  type BriefCacheStorage,
  type BriefFlow
} from "./briefFlow";
import {
  createButlerFlow,
  type ButlerCacheStorage,
  type ButlerFlow
} from "./butlerFlow";
import {
  createScheduledSendFlow,
  type ScheduledSendFlow
} from "./scheduledSendFlow";
import {
  CONVERSATION_WRITE_ALLOWLIST,
  createWriteRpcApi,
  isValidRemoteId,
  type SecureEntropy,
  type WriteRpcApi
} from "./writeRpc";

/** A dropped transport means the request may already have reached the host. */
const DISCONNECTED_FAILURE: RpcFailure = {
  code: "internal_error",
  message: "连接已断开，请求结果未知",
  retryable: true,
  unknownOutcome: true
};

/**
 * The credential seam of the transport.
 *
 * The socket only ever asks for a token and reports a refusal; it never learns where a token came
 * from. That is what lets an in-memory DEV operator token (local builds only) and a persisted
 * WeChat-issued session (`services/authSession.ts`) be swapped without touching the transport, and
 * it keeps "which token is in force" in exactly one place.
 */
export interface AdminCredential {
  /** Current usable credential, or null when there is none (or it is already expired). */
  getAccessToken(): string | null;
  /**
   * The Relay refused the credential (`unauthorized`/`forbidden`). Resolves true when a usable
   * credential is available again, in which case the caller may reconnect.
   */
  handleAuthRejected(code: RemoteErrorCode | null): Promise<boolean>;
  /** Explicit sign-out: no persisted or in-memory credential may survive it. */
  clear(): void;
}

/** Credential adapter used when the caller supplies nothing: DEV in-memory token only. */
function defaultCredential(tokenSession: OperatorTokenSession): AdminCredential {
  return {
    getAccessToken: () => tokenSession.readToken(),
    handleAuthRejected: () => Promise.resolve(false),
    clear: () => tokenSession.clear()
  };
}

export interface AdminConnectionOptions {
  /** Full admin endpoint, e.g. `${wsBaseUrl}/v1/ws/admin`. */
  readonly adminSocketUrl: string;
  readonly clientVersion: string;
  readonly showRelayCloseReason?: boolean;
  readonly createSocket: (url: string) => SocketTaskLike;
  readonly scheduler: Scheduler;
  readonly isoNow: () => string;
  readonly nextId?: IdFactory;
  readonly random?: () => number;
  readonly tokenSession?: OperatorTokenSession;
  /**
   * Where the transport gets its credential. Defaults to an adapter over `tokenSession` (DEV
   * in-memory token only), so existing callers keep their exact behaviour.
   */
  readonly credential?: AdminCredential;
  readonly hostTarget?: HostTargetRegistry;
  /** App-scoped caches. Defaults to the App singleton. */
  readonly stores?: AdminStores;
  /** Sequence bookkeeping. Defaults to a manager bound to `resumeStorage`. */
  readonly resume?: ResumeManager;
  /** Persisted per-host cursors. Nothing is persisted when omitted. */
  readonly resumeStorage?: ResumeCursorStorage;
  readonly maxPending?: number;
  readonly handlers?: RelaySocketHandlers;
  /** Optional persistent offline cache for daily work briefs (WeChat session only). */
  readonly briefCache?: BriefCacheStorage;
  /** Optional persistent offline cache for ButlerBuddy state (WeChat session only). */
  readonly butlerCache?: ButlerCacheStorage;
  readonly yearReviews?: YearReviewHistory;
  /** Secure entropy for write idempotency keys. Absent means writes are refused locally. */
  readonly entropy?: SecureEntropy;
  /** Environment/credential gate supplied by the App; combined with online + selected host here. */
  readonly canWrite?: () => boolean;
  /** For the isolated local desktop session: the fixed host may not be replaced. */
  readonly lockHostId?: boolean;
  /** App-owned attachment upload & media ticket client. Defaults to a noop stub in transport tests. */
  readonly attachments?: AttachmentClient;
}

export interface AdminConnection {
  /** Validates and stores the DEV operator token **in memory only**. */
  setToken(raw: string | null | undefined): SetTokenResult;
  clearToken(): void;
  /** True when the DEV operator token is present (drives the DEV panel). */
  hasToken(): boolean;
  /** True when *any* credential — DEV or WeChat-issued — is currently usable. */
  hasCredential(): boolean;
  setHostId(hostId: RemoteId | null): HostTargetState;
  getHostId(): RemoteId | null;
  connect(reason: string): void;
  /** Closes the transport without discarding the credential. */
  close(reason: string): void;
  /** Closes the transport and drops the credential: no later connect can reuse it. */
  signOut(reason: string): void;
  /** Clear a reversible `suspend()` so a restored session may dial again. */
  resumeTransport(): void;
  notifyForeground(): void;
  notifyBackground(): void;
  notifyNetworkChange(isConnected: boolean): void;
  /**
   * Called at the refresh-success boundary. Resumes a foreground connection that is `signedOut`
   * only because its reconnect attempt found the (now rotated) access token expired. Returns true
   * when it actually dialed. No-op for a background, explicitly closed, disposed or still-live
   * connection; never refreshes and never touches resume/host state.
   */
  resumeAfterCredentialRefresh(): boolean;
  getSnapshot(): ConnectionSnapshot;
  subscribe(listener: (snapshot: ConnectionSnapshot) => void): () => void;
  onEvent(listener: (frame: EventFrame) => void): () => void;
  onSnapshot(listener: (frame: SnapshotFrame) => void): () => void;
  pendingCount(): number;
  dispose(): void;
  /**
   * Reversible transport detach: close the single socket and settle in-flight work, but do NOT
   * flush cursors, clear a credential, or drop the host target. Used when switching to the
   * isolated local-dev-desktop session so another environment's persisted state is untouched.
   */
  suspend(): void;
  readonly reads: ReadRpcApi;
  /** Typed write seam. No generic `call(method, ...)` is exposed. */
  readonly writes: WriteRpcApi;
  readonly creations: ReturnType<typeof createConversationCreateFlow>;
  /** App-owned pending send state: phases, drafts, keys and recovery hints. */
  readonly sends: SendFlow;
  /** App-owned stop/decision state: single-flight, unknown-outcome lock, same-key recovery. */
  readonly actions: ActionFlow;
  /** App-owned Codex/Antigravity usage cache shared by Home and Chat. */
  readonly usage: UsageFlow;
  /** App-owned per-conversation digest cache for Chat. */
  readonly digest: DigestFlow;
  /** App-owned daily work brief cache shared by Home and Brief. */
  readonly brief: BriefFlow;
  readonly butler: ButlerFlow;
  readonly yearReviews: YearReviewHistory;
  readonly scheduledSend: ScheduledSendFlow;
  readonly attachments: AttachmentClient;
  /** Full write gate, including online + selected host. */
  canWrite(): boolean;
  /** Marks a conversation read locally and best-effort syncs the read state to the host. */
  markConversationRead(conversationId: RemoteId, options?: { readonly force?: boolean }): void;
  markConversationsRead(conversationIds: readonly RemoteId[]): void;
  /** Marks a newly claimed host so UI can present a waiting-to-come-online state. */
  noteHostJustPaired(hostId: RemoteId): void;
  /** True while waiting for the first baseline snapshot right after pairing. */
  isAwaitingPairedHost(hostId?: RemoteId | null): boolean;
  /** Recovery + cache coordination. Pages read state from here, never from the socket. */
  readonly state: AdminState;
  readonly resume: ResumeManager;
  readonly stores: AdminStores;
}

export function createAdminConnection(options: AdminConnectionOptions): AdminConnection {
  const nextId = options.nextId ?? nextIdFactory;
  const random = options.random ?? (() => Math.random());
  const tokenSession = options.tokenSession ?? getOperatorTokenSession();
  const credential = options.credential ?? defaultCredential(tokenSession);
  const hostTarget = options.hostTarget ?? getHostTargetRegistry();
  const stores = options.stores ?? getAdminStores();
  const resume = options.resume ?? createResumeManager({ storage: options.resumeStorage });

  const eventListeners = new Set<(frame: EventFrame) => void>();
  const snapshotListeners = new Set<(frame: SnapshotFrame) => void>();
  const BASELINE_SNAPSHOT_RETRY_DELAYS = [250, 500, 1_000, 1_500, 2_000, 3_000, 3_000, 4_000];
  let baselineSnapshotTimer: unknown = null;
  let baselineSnapshotAttempts = 0;
  let pendingPairedHostId: RemoteId | null = null;

  function clearBaselineSnapshotRetry(): void {
    if (baselineSnapshotTimer === null) return;
    options.scheduler.clearTimeout(baselineSnapshotTimer);
    baselineSnapshotTimer = null;
  }

  function resetBaselineSnapshotRetry(): void {
    clearBaselineSnapshotRetry();
    baselineSnapshotAttempts = 0;
  }

  function waitingForBaselineSnapshot(): boolean {
    if (disposed || suspended) return false;
    const snapshot = socket.getSnapshot();
    const hostId = hostTarget.getHostId();
    return snapshot.status === "online" && !snapshot.suspended && hostId !== null && !resume.state(hostId).materialized;
  }

  function retryBaselineSnapshot(code: RemoteErrorCode): void {
    if (code !== "host_offline" || !waitingForBaselineSnapshot()) {
      pendingPairedHostId = null;
      return;
    }
    if (baselineSnapshotTimer !== null) return;
    const delay = BASELINE_SNAPSHOT_RETRY_DELAYS[baselineSnapshotAttempts];
    if (delay === undefined) {
      pendingPairedHostId = null;
      return;
    }
    baselineSnapshotAttempts += 1;
    baselineSnapshotTimer = options.scheduler.setTimeout(() => {
      baselineSnapshotTimer = null;
      if (waitingForBaselineSnapshot()) {
        void state.requestSnapshot(options.lockHostId === true ? "等待本机开发版主机上线" : "等待主机上线");
      }
    }, delay);
  }

  const rpcClient: RpcClient = createRpcClient({
    // Evaluated per call, so it always targets the live socket rather than a captured one.
    send: (frame) => socket.send(frame),
    scheduler: options.scheduler,
    isoNow: options.isoNow,
    nextId,
    maxPending: options.maxPending,
    writeAllowlist: CONVERSATION_WRITE_ALLOWLIST
  });

  const socket = createRelaySocket({
    adminSocketUrl: options.adminSocketUrl,
    clientVersion: options.clientVersion,
    showRelayCloseReason: options.showRelayCloseReason,
    getAccessToken: () => credential.getAccessToken(),
    createSocket: options.createSocket,
    scheduler: options.scheduler,
    isoNow: options.isoNow,
    nextId,
    random,
    handlers: {
      ...options.handlers,
      onStatusChange(snapshot) {
        if (snapshot.status !== "online" || snapshot.suspended) clearBaselineSnapshotRetry();
        if (
          snapshot.status === "signedOut" ||
          snapshot.status === "forbidden" ||
          snapshot.status === "incompatible" ||
          snapshot.status === "offline"
        ) {
          pendingPairedHostId = null;
        }
        // Mirror the socket snapshot into the connection store so a page reads one source of
        // truth: status/reason/limits from the socket, plus the resync and diagnostic fields
        // `adminState` maintains. Without this a page would have to subscribe to both.
        stores.connection.applySocketSnapshot(snapshot);
        options.handlers?.onStatusChange?.(snapshot);
      },
      onRpcResponse(frame) {
        options.handlers?.onRpcResponse?.(frame);
        rpcClient.settle(frame, hostTarget.getHostId());
      },
      onErrorFrame(frame) {
        options.handlers?.onErrorFrame?.(frame);
        // The Relay rejects a request with an `error` frame carrying its id (host_offline,
        // request_expired, backpressure, ...). Settle it here; a frame that matches no pending
        // request is a connection-level error and is left to the transport layer.
        rpcClient.settleError(frame, hostTarget.getHostId());
      },
      onTerminalError(frame) {
        options.handlers?.onTerminalError?.(frame);
        // The Relay refused this credential. `unauthorized` may be recoverable by rotating the
        // access token; `forbidden` never is. The socket treats these as terminal and only leaves
        // that state through an explicit reconnect, so a successful recovery closes and reopens.
        recoverFromRejection(frame.payload.code);
      },
      onAuthOk(frame) {
        options.handlers?.onAuthOk?.(frame);
        // A connection is only useful once it has a baseline: resume from the last completely
        // applied seq, or take the snapshot when there is nothing to resume from.
        resetBaselineSnapshotRetry();
        state.onAuthenticated();
        flushPendingRemoteReads();
      },
      onEventFrame(frame) {
        options.handlers?.onEventFrame?.(frame);
        // Sequence bookkeeping runs first: a duplicate or out-of-window event must never reach a
        // store, and a gap must turn into a snapshot request before anything else sees it.
        state.onEventFrame(frame as EventFrame);
        for (const listener of [...eventListeners]) {
          listener(frame as EventFrame);
        }
      },
      onSnapshotFrame(frame) {
        options.handlers?.onSnapshotFrame?.(frame);
        state.onSnapshotFrame(frame as SnapshotFrame);
        for (const listener of [...snapshotListeners]) {
          listener(frame as SnapshotFrame);
        }
      },
      onDisconnected(event) {
        options.handlers?.onDisconnected?.(event);
        // A Relay that predates conversation.markRead closes with 1000/handler_exit before
        // routing the write. Some WeChat runtimes omit the reason from the close event.
        if (
          remoteReadSyncAvailable === null &&
          inFlightRemoteReadIds.size > 0 &&
          event?.code === 1000 &&
          (!event.reason || event.reason === "handler_exit")
        ) {
          disableRemoteReadSync();
        }
        // Fail every in-flight request now: once the transport is gone its outcome is unknown
        // and must be re-read, never assumed and never blindly retried.
        rpcClient.rejectAll(DISCONNECTED_FAILURE);
        // A send that was in flight keeps its key and becomes explicitly unknown in the UI.
        sends.onTransportLost();
        actions.onTransportLost();
      }
    }
  });
  socket.setExpectedHostId(hostTarget.getHostId());

  const reads = createReadRpcApi(rpcClient, () => hostTarget.getHostId());

  let recoveryInFlight = false;
  let sessionEpoch = 0;
  let disposed = false;
  /** Set by a reversible suspend; blocks every reconnect path until `resume()`. */
  let suspended = false;

  /**
   * Reacts to a credential the Relay rejected. Recovery is attempted once at a time: two
   * concurrent recoveries would spend a one-time refresh token twice and the second attempt would
   * be (correctly) rejected as a replay. A failed recovery leaves the socket terminal, which is
   * what the UI reports.
   */
  function recoverFromRejection(code: RemoteErrorCode | null): void {
    if (recoveryInFlight || disposed) {
      return;
    }
    const startEpoch = sessionEpoch;
    recoveryInFlight = true;
    void credential
      .handleAuthRejected(code)
      .then((recovered) => {
        if (disposed || !recovered || startEpoch !== sessionEpoch) {
          return;
        }
        // `forbidden` is sticky by design, so the only way back to a usable socket is a fresh
        // attempt with the new credential.
        socket.close("凭证已刷新");
        socket.connect("凭证刷新后重连");
      })
      .catch(() => {
        // A recovery path that throws must not take down the transport; the socket already
        // reported the refusal and will keep reporting it.
      })
      .finally(() => {
        recoveryInFlight = false;
      });
  }

  let butlerFlow: ButlerFlow | null = null;
  let scheduledSendFlow: ScheduledSendFlow | null = null;
  const state: AdminState = createAdminState({
    stores,
    resume,
    reads,
    // Only fields `protocol/remote/v1` declares for `resume`; the transport refuses it unless the
    // socket is online, in which case the caller falls back to a snapshot.
    sendResume: (hostId, resumeFrom) =>
      socket.send(
        buildResumeFrame({
          id: nextId("msg"),
          sentAt: options.isoNow(),
          hostId,
          resumeFrom
        })
      ),
    getHostId: () => hostTarget.getHostId(),
    canSend: () => socket.getSnapshot().status === "online",
    nowMs: () => Date.now(),
    onSnapshotError: retryBaselineSnapshot,
    onSnapshotAccepted: (hostId) => {
      resetBaselineSnapshotRetry();
      if (pendingPairedHostId === hostId) {
        pendingPairedHostId = null;
      }
    },
    onButlerUpdated: (event) => {
      butlerFlow?.onButlerUpdated(event);
    },
    onScheduledSendUpdated: (event) => {
      scheduledSendFlow?.onUpdated(event);
    },
    shouldSuppressRunUnread: (runId) =>
      butlerFlow
        ?.getState()
        .dispatches.some((task) => task.dispatchId === runId && task.reportToInbox !== "never") === true
  });

  /**
   * The App supplies the environment/credential gate; the transport adds the two facts only it
   * knows (an online socket and an explicitly selected host). Every write is re-gated per call.
   */
  function canWriteNow(): boolean {
    if (options.canWrite === undefined || options.canWrite() !== true) {
      return false;
    }
    return socket.getSnapshot().status === "online" && hostTarget.getHostId() !== null;
  }

  const writes: WriteRpcApi = createWriteRpcApi({
    client: rpcClient,
    getHostId: () => hostTarget.getHostId(),
    // No entropy source in a test/default composition means no write is ever framed.
    entropy: options.entropy ?? { randomBytes: async () => null },
    canWrite: canWriteNow,
    isoNow: options.isoNow
  });
  const usage = createUsageFlow({
    reads,
    getHostId: () => hostTarget.getHostId(),
    isOnline: () => socket.getSnapshot().status === "online"
  });
  const digest = createDigestFlow({
    reads,
    getHostId: () => hostTarget.getHostId(),
    isOnline: () => socket.getSnapshot().status === "online"
  });
  const brief = createBriefFlow({
    reads,
    writes,
    getHostId: () => hostTarget.getHostId(),
    hostStore: stores.host,
    isOnline: () => socket.getSnapshot().status === "online",
    scheduler: options.scheduler,
    cache: options.briefCache
  });
  const butler = createButlerFlow({
    reads,
    writes,
    getHostId: () => hostTarget.getHostId(),
    hostStore: stores.host,
    isOnline: () => socket.getSnapshot().status === "online",
    scheduler: options.scheduler,
    cache: options.butlerCache
  });
  butlerFlow = butler;
  const yearReviews = options.yearReviews ?? createYearReviewHistory();
  const scheduledSend = createScheduledSendFlow({
    reads,
    writes,
    getHostId: () => hostTarget.getHostId(),
    hostStore: stores.host,
    isOnline: () => socket.getSnapshot().status === "online"
  });
  scheduledSendFlow = scheduledSend;
  const queuedRemoteReadIds = new Set<RemoteId>();
  const pendingRemoteReadIds = new Set<RemoteId>();
  const inFlightRemoteReadIds = new Set<RemoteId>();
  const lastSyncedReadAtMs = new Map<RemoteId, number>();
  // Reserve RPC slots for conversation loads, sends, and other Home actions during a batch.
  const maxInFlightRemoteReads = Math.max(1, Math.min(8, (options.maxPending ?? DEFAULT_MAX_PENDING) - 1));
  const READ_SYNC_DEDUPE_MS = 2_000;
  let remoteReadRevision = 0;
  let remoteReadSyncAvailable: boolean | null = null;

  function clearRemoteReadSyncState(): void {
    remoteReadRevision += 1;
    remoteReadSyncAvailable = null;
    queuedRemoteReadIds.clear();
    pendingRemoteReadIds.clear();
    inFlightRemoteReadIds.clear();
    lastSyncedReadAtMs.clear();
  }

  function disableRemoteReadSync(): void {
    remoteReadSyncAvailable = false;
    queuedRemoteReadIds.clear();
    pendingRemoteReadIds.clear();
  }

  function queuePendingRemoteRead(conversationId: RemoteId): void {
    pendingRemoteReadIds.delete(conversationId);
    pendingRemoteReadIds.add(conversationId);
    while (pendingRemoteReadIds.size > MAX_CONVERSATION_ITEMS) {
      const oldest = pendingRemoteReadIds.values().next().value;
      if (oldest === undefined) break;
      pendingRemoteReadIds.delete(oldest);
    }
  }

  function enqueueRemoteRead(conversationId: RemoteId, force: boolean): void {
    if (
      disposed || remoteReadSyncAvailable === false || hostTarget.getHostId() === null ||
      options.canWrite?.() !== true || !isValidRemoteId(conversationId)
    ) {
      return;
    }
    if (!canWriteNow()) {
      queuePendingRemoteRead(conversationId);
      return;
    }
    const lastSynced = lastSyncedReadAtMs.get(conversationId);
    if (!force && (
      inFlightRemoteReadIds.has(conversationId) ||
      (lastSynced !== undefined && Date.now() - lastSynced < READ_SYNC_DEDUPE_MS)
    )) {
      return;
    }
    queuedRemoteReadIds.add(conversationId);
  }

  function sendRemoteRead(conversationId: RemoteId): void {
    pendingRemoteReadIds.delete(conversationId);
    inFlightRemoteReadIds.add(conversationId);
    const startEpoch = sessionEpoch;
    const revision = remoteReadRevision;
    void writes
      .markConversationRead({ conversationId })
      .then((outcome) => {
        if (startEpoch !== sessionEpoch || revision !== remoteReadRevision || remoteReadSyncAvailable === false) {
          return;
        }
        if (outcome.ok) {
          remoteReadSyncAvailable = true;
          lastSyncedReadAtMs.set(conversationId, Date.now());
          stores.conversations.markRead(conversationId, outcome.ack.readAt);
          return;
        }
        if (outcome.error.code === "method_not_allowed" && outcome.receipt !== null) {
          disableRemoteReadSync();
          return;
        }
        if (
          outcome.error.code === "host_offline" ||
          outcome.error.code === "rpc_timeout" ||
          outcome.error.unknownOutcome === true
        ) {
          if (options.canWrite?.() === true) {
            queuePendingRemoteRead(conversationId);
          }
        }
      })
      .finally(() => {
        if (revision !== remoteReadRevision) return;
        inFlightRemoteReadIds.delete(conversationId);
        flushQueuedRemoteReads();
      });
  }

  function flushQueuedRemoteReads(): void {
    if (disposed || !canWriteNow()) return;
    for (const id of queuedRemoteReadIds) {
      if (inFlightRemoteReadIds.size >= maxInFlightRemoteReads) return;
      if (inFlightRemoteReadIds.has(id)) continue;
      queuedRemoteReadIds.delete(id);
      sendRemoteRead(id);
    }
  }

  function flushPendingRemoteReads(): void {
    if (disposed || !canWriteNow()) return;
    for (const id of pendingRemoteReadIds) {
      queuedRemoteReadIds.add(id);
    }
    pendingRemoteReadIds.clear();
    flushQueuedRemoteReads();
  }

  const creations = createConversationCreateFlow(writes, stores.conversations);
  const attachments: AttachmentClient = options.attachments ?? createNoopAttachmentClient();

  const sends: SendFlow = createSendFlow({
    writes,
    attachments,
    getHostId: () => hostTarget.getHostId(),
    getLatestRunId: (conversationId) => stores.runs.latestRunForConversation(conversationId)?.runId ?? null,
    // The readback is the same path the chat page already uses; no new protocol call.
    loadMessages: (conversationId) => state.loadMessages(conversationId, true)
  });

  const actions: ActionFlow = createActionFlow({
    writes,
    getHostId: () => hostTarget.getHostId(),
    stores,
    // The existing snapshot path: confirmation reads host truth before any same-key replay.
    refreshSnapshot: () => state.requestSnapshot("确认操作结果")
  });

  return {
    setToken(raw) {
      const result = tokenSession.setToken(raw);
      // `forbidden` is sticky for the rejected token; replacing it lets the operator reconnect.
      if (result.accepted && socket.getSnapshot().status === "forbidden") {
        socket.close("已更新本地 DEV 令牌");
      }
      return result;
    },

    clearToken() {
      tokenSession.clear();
    },

    hasToken() {
      return tokenSession.hasToken();
    },

    hasCredential() {
      return credential.getAccessToken() !== null;
    },

    setHostId(hostId) {
      if (options.lockHostId === true && hostId !== hostTarget.getHostId()) {
        // The local desktop target is fixed by config, not by the operator. The old DEV panel
        // must not be able to repoint this session after returning to the connect page.
        return hostTarget.getState();
      }
      const previous = hostTarget.getHostId();
      const target = hostTarget.setHostId(hostId);
      // Every later frame is bound to this identity, so admission uses the same source of truth.
      socket.setExpectedHostId(target.hostId);
      if (previous === target.hostId) {
        // Re-selecting the same host must not wipe the caches it just filled.
        return target;
      }
      resetBaselineSnapshotRetry();
      pendingPairedHostId = null;
      // Caches are host-scoped: the previous host's entities must not survive the switch.
      state.onHostChanged(previous, target.hostId);
      if (previous !== null) {
        // A send bound to the old host can no longer be confirmed; settle it as unknown so a late
        // answer is dropped and the operator is told instead of seeing a stuck "sending" state.
        rpcClient.rejectAllForHost(previous, DISCONNECTED_FAILURE);
      }
      sends.onHostChanged(previous, target.hostId);
      actions.onHostChanged(previous, target.hostId);
      creations.reset();
      usage.reset();
      digest.reset();
      if (previous !== target.hostId) {
        brief.onHostChanged(target.hostId);
        butler.onHostChanged(target.hostId);
        scheduledSend.onHostChanged(target.hostId);
      }
      attachments.clear();
      clearRemoteReadSyncState();
      // Establish the new host's baseline now, while the transport is still usable.
      if (target.hostId !== null) {
        state.onAuthenticated();
      }
      return target;
    },

    getHostId() {
      return hostTarget.getHostId();
    },

    connect(reason) {
      // A suspended (swapped-out) session must never dial again: a late WeChat login or refresh
      // callback would otherwise create a second, cloud-bound socket beside the local one.
      if (suspended || disposed) {
        return;
      }
      socket.connect(reason);
      if (waitingForBaselineSnapshot()) {
        resetBaselineSnapshotRetry();
        void state.requestSnapshot(reason);
      }
    },

    close(reason) {
      // Persist before the connection goes away: a cursor saved at a snapshot boundary is what
      // makes the next session's recovery cheap (and it is never used without entities anyway).
      resetBaselineSnapshotRetry();
      pendingPairedHostId = null;
      state.flush();
      socket.close(reason);
    },

    signOut(reason) {
      sessionEpoch += 1;
      resetBaselineSnapshotRetry();
      pendingPairedHostId = null;
      socket.close(reason);
      // Both layers: the credential owner drops a persisted WeChat session, and the transport's
      // own DEV session is cleared as well, so no combination can survive an explicit sign-out.
      credential.clear();
      tokenSession.clear();
      hostTarget.setHostId(null);
      socket.setExpectedHostId(null);
      rpcClient.rejectAll(DISCONNECTED_FAILURE);
      sends.onSessionEnded();
      actions.onSessionEnded();
      creations.reset();
      usage.reset();
      digest.reset();
      brief.clearAll();
      butler.clearAll();
      yearReviews.clearAll();
      scheduledSend.clearAll();
      attachments.clear();
      clearRemoteReadSyncState();
      // Sign-out is isolation: no cache, no cursor and no credential may survive it.
      state.clearAll();
    },

    notifyForeground() {
      socket.notifyForeground();
      if (baselineSnapshotTimer === null && waitingForBaselineSnapshot()) {
        baselineSnapshotAttempts = 0;
        void state.requestSnapshot(options.lockHostId === true ? "恢复本机开发版快照" : "恢复主机快照");
      }
    },

    notifyBackground() {
      // WeChat may reclaim the app here; the cursor is persisted while it is still accurate.
      state.flush();
      clearBaselineSnapshotRetry();
      socket.notifyBackground();
    },

    notifyNetworkChange(isConnected) {
      socket.notifyNetworkChange(isConnected);
    },

    resumeAfterCredentialRefresh() {
      if (disposed || suspended) {
        return false;
      }
      const snap = socket.getSnapshot();
      if (snap.suspended || snap.status !== "signedOut" || snap.signedOutForMissingCredential !== true) {
        return false;
      }
      // A successful rotation must not turn into a dial with a still-unusable credential, and a
      // socket that is already alive never gets reopened from this path.
      if (credential.getAccessToken() === null) {
        return false;
      }
      socket.connect("凭证刷新后恢复前台连接");
      return true;
    },

    getSnapshot() {
      return socket.getSnapshot();
    },

    subscribe(listener) {
      return socket.subscribe(listener);
    },

    onEvent(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },

    onSnapshot(listener) {
      snapshotListeners.add(listener);
      return () => {
        snapshotListeners.delete(listener);
      };
    },

    pendingCount() {
      return rpcClient.pendingCount();
    },

    dispose() {
      disposed = true;
      clearBaselineSnapshotRetry();
      pendingPairedHostId = null;
      sessionEpoch += 1;
      state.flush();
      socket.close("dispose");
      rpcClient.dispose();
      sends.onSessionEnded();
      actions.onSessionEnded();
      creations.reset();
      usage.reset();
      digest.reset();
      brief.dispose();
      butler.dispose();
      scheduledSend.clearAll();
      attachments.clear();
      clearRemoteReadSyncState();
      eventListeners.clear();
      snapshotListeners.clear();
    },

    suspend() {
      sessionEpoch += 1;
      clearBaselineSnapshotRetry();
      pendingPairedHostId = null;
      // Reversible detach, not sign-out: closing the socket already settles in-flight RPCs and
      // marks sends `unknown` (key and draft preserved). Do NOT call `sends.onSessionEnded()` —
      // that is sign-out cleanup and would destroy the state we promised to restore.
      // No `state.flush()`, `credential.clear()`, `tokenSession.clear()` or host drop either.
      suspended = true;
      socket.close("切换到本机开发版");
    },

    resumeTransport() {
      suspended = false;
    },

    reads,
    writes,
    creations,
    sends,
    actions,
    usage,
    digest,
    brief,
    butler,
    yearReviews,
    scheduledSend,
    attachments,
    canWrite: canWriteNow,
    markConversationRead(conversationId, readOptions) {
      stores.conversations.markRead(conversationId);
      enqueueRemoteRead(conversationId, readOptions?.force === true);
      flushQueuedRemoteReads();
    },
    markConversationsRead(conversationIds) {
      stores.conversations.markManyRead(conversationIds);
      for (const id of conversationIds) {
        enqueueRemoteRead(id, true);
      }
      flushQueuedRemoteReads();
    },
    noteHostJustPaired(hostId) {
      if (!disposed && !suspended && hostTarget.getHostId() === hostId && !resume.state(hostId).materialized) {
        pendingPairedHostId = hostId;
      }
    },
    isAwaitingPairedHost(hostId) {
      const target = hostId === undefined ? hostTarget.getHostId() : hostId;
      return !disposed && !suspended && target !== null && pendingPairedHostId === target && !resume.state(target).materialized;
    },
    state,
    resume,
    stores
  };
}
