import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import {
  MAX_FRAME_BYTES,
  REMOTE_PROTOCOL_VERSION,
  isRemoteErrorCode,
  parseRemoteFrame,
  type ChallengeFrame,
  type HostAuthFrame,
  type RemoteErrorCode,
  type RemoteFrame
} from "@freebuddy/protocol/remote";

/**
 * Local-only connection state. These values are never serialized on the
 * remote protocol; error frames remain the protocol authority.
 */
export type RelayClientState =
  | "disabled"
  | "unpaired"
  | "pairing"
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "online"
  | "backoff"
  | "stopped"
  | "revoked"
  | "protocol_incompatible"
  | "auth_failed";

/** A renderer-safe instruction for the local settings surface; it contains no secrets. */
export type RelayRecoveryAction = "none" | "start_pairing" | "complete_pairing" | "re_pair" | "upgrade_client" | "retry_backoff";

export interface RelayClientStatus {
  state: RelayClientState;
  detail?: string;
  attempt: number;
  errorCode?: RemoteErrorCode;
  recovery: RelayRecoveryAction;
}
export interface RelayClientOptions {
  endpoint: string;
  enabled?: boolean;
  development?: { enabled: true; hostToken: string; hostId: string };
  /** Host ID loaded from the local safeStorage credential record. Required outside DEV mode. */
  trustedHostId?: string;
  onStatus?: (status: RelayClientStatus) => void;
  webSocketFactory?: (url: string, options: WebSocket.ClientOptions) => WebSocket;
  random?: () => number;
  now?: () => number;
  heartbeatTimeoutMs?: number;
  authTimeoutMs?: number;
  onChallenge?: (challenge: ChallengeFrame["payload"]) => HostAuthFrame;
  /** D4 consumes only already-authenticated protocol frames. */
  onFrame?: (frame: RemoteFrame) => void;
}

const MAX_QUEUE = 64;
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const DEFAULT_AUTH_TIMEOUT_MS = 60_000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TIMESTAMP_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function isId(value: unknown): value is string { return typeof value === "string" && ID_RE.test(value); }
function isTimestamp(value: unknown): value is string { return typeof value === "string" && TIMESTAMP_RE.test(value); }
function isBoundedInteger(value: unknown, min: number, max: number): boolean { return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max; }

/** D3 consumes only relay-to-host frames. This closes the gaps intentionally left by parseRemoteFrame's shallow parser. */
function validateInboundFrame(frame: RemoteFrame): boolean {
  if (!isRecord(frame.payload)) return false;
  const payload: Record<string, unknown> = frame.payload;
  if (frame.type === "challenge") {
    return frame.hostId === undefined && hasOnlyKeys(payload, ["connectionId", "challenge", "issuedAt", "expiresAt"])
      && isId(payload.connectionId) && typeof payload.challenge === "string" && /^[A-Za-z0-9_-]{43,86}$/.test(payload.challenge)
      && isTimestamp(payload.issuedAt) && isTimestamp(payload.expiresAt);
  }
  if (frame.type === "auth.ok") {
    const limits = payload.limits;
    return (frame.hostId === undefined || frame.hostId === payload.hostId) && hasOnlyKeys(payload, ["connectionId", "role", "hostId", "serverTime", "limits"])
      && isId(payload.connectionId) && payload.role === "host" && isId(payload.hostId) && isTimestamp(payload.serverTime)
      && isRecord(limits) && hasOnlyKeys(limits, ["maxFrameBytes", "maxChunkBytes", "maxConcurrentRpcs", "rpcReadTimeoutMs", "rpcWriteTimeoutMs", "heartbeatIntervalMs", "challengeTtlMs"])
      && limits.maxFrameBytes === MAX_FRAME_BYTES && limits.maxChunkBytes === 32_768
      && isBoundedInteger(limits.maxConcurrentRpcs, 1, 64) && isBoundedInteger(limits.rpcReadTimeoutMs, 1_000, 60_000)
      && isBoundedInteger(limits.rpcWriteTimeoutMs, 1_000, 120_000) && isBoundedInteger(limits.heartbeatIntervalMs, 5_000, 120_000)
      && isBoundedInteger(limits.challengeTtlMs, 1_000, 300_000);
  }
  if (frame.type === "error") {
    return hasOnlyKeys(payload, ["code", "message", "retryable", "details"])
      && isRemoteErrorCode(payload.code) && typeof payload.message === "string" && payload.message.length >= 1 && payload.message.length <= 512
      && typeof payload.retryable === "boolean";
  }
  if (frame.type === "ping") return hasOnlyKeys(payload, ["nonce"]) && (payload.nonce === undefined || (typeof payload.nonce === "string" && payload.nonce.length >= 1 && payload.nonce.length <= 64));
  if (frame.type === "pong") return hasOnlyKeys(payload, ["nonce", "serverTime"]) && isTimestamp(payload.serverTime) && (payload.nonce === undefined || (typeof payload.nonce === "string" && payload.nonce.length >= 1 && payload.nonce.length <= 64));
  if (frame.type === "server.draining") return hasOnlyKeys(payload, ["reason", "reconnectAfterMs"])
    && (payload.reason === "shutdown" || payload.reason === "restart" || payload.reason === "version") && isBoundedInteger(payload.reconnectAfterMs, 0, 600_000);
  // RPC params and resume cursors are contract-validated by AdminDispatcher.
  // Keep transport validation structural: it must never become a second schema.
  if (frame.type === "rpc.request") return typeof frame.hostId === "string" && hasOnlyKeys(payload, ["method", "params"])
    && typeof payload.method === "string" && isRecord(payload.params);
  if (frame.type === "resume") return typeof frame.hostId === "string" && hasOnlyKeys(payload, ["resumeFrom"])
    && isBoundedInteger(payload.resumeFrom, 0, Number.MAX_SAFE_INTEGER);
  return false;
}

export function calculateReconnectDelay(attempt: number, random = Math.random): number {
  const cap = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** Math.min(Math.max(attempt - 1, 0), 6));
  return Math.floor(cap / 2 + random() * cap / 2);
}

export function validateRelayEndpoint(endpoint: string, development = false): URL {
  const url = new URL(endpoint);
  if (url.username || url.password) throw new Error("Relay endpoint must not include URL userinfo");
  const literalLoopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1";
  if (development) {
    if (url.protocol === "ws:" && literalLoopback) return url;
    throw new Error("development relay endpoint must use ws with an explicit literal-loopback address");
  }
  if (url.protocol === "wss:") return url;
  throw new Error("Relay endpoint must use wss; ws is allowed only for explicit literal-loopback development")
}

export class RelayClient {
  private socket: WebSocket | undefined;
  private state: RelayClientState = "disabled";
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private heartbeatDeadline: NodeJS.Timeout | undefined;
  private authTimer: NodeJS.Timeout | undefined;
  private queue: string[] = [];
  private stopped = false;
  private authenticated = false;
  private challengeConnectionId: string | undefined;
  /** Remains true across a reconnect in the same local service lifetime. */
  private wasAuthenticated = false;
  private detail: string | undefined;
  private errorCode: RemoteErrorCode | undefined;
  private recovery: RelayRecoveryAction = "none";
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly options: RelayClientOptions) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }
  getStatus(): RelayClientStatus {
    return {
      state: this.state,
      attempt: this.attempt,
      ...(this.detail ? { detail: this.detail } : {}),
      ...(this.errorCode ? { errorCode: this.errorCode } : {}),
      recovery: this.recovery
    };
  }
  start(): void {
    if (!this.options.enabled) return this.transition("disabled");
    this.stopped = false;
    this.authenticated = false;
    this.wasAuthenticated = false;
    this.transition("disconnected");
    this.connect();
  }
  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.queue = [];
    this.challengeConnectionId = undefined;
    this.authenticated = false;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.transition("stopped");
  }
  /**
   * The machine just resumed from sleep. A socket that outlived the suspend usually
   * still reports OPEN while being dead, and a pending backoff timer may have been
   * frozen with the process, so drop both, reset the backoff attempt counter, and
   * reconnect immediately instead of waiting for a heartbeat deadline or stale long
   * backoff. Stopped and fail-closed clients never reconnect here.
   */
  reconnectNow(): void {
    if (this.stopped || this.state === "disabled" || this.isTerminalState()) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const socket = this.socket;
    // Detaching first makes the retired socket's own open/message/close handlers no-ops,
    // so its late close cannot schedule a second backoff on top of this reconnect.
    this.socket = undefined;
    this.authenticated = false;
    this.challengeConnectionId = undefined;
    this.attempt = 0;
    this.clearHeartbeatTimers();
    this.clearAuthTimeout();
    if (socket) {
      if (typeof socket.terminate === "function") socket.terminate();
      else socket.close();
    }
    this.connect();
  }
  send(frame: RemoteFrame): boolean {
    if (!this.authenticated || this.state !== "online") return false;
    const serialized = JSON.stringify(frame);
    if (Buffer.byteLength(serialized) > MAX_FRAME_BYTES) return false;
    if (this.queue.length >= MAX_QUEUE) return false;
    if (this.socket?.readyState === WebSocket.OPEN) { this.socket.send(serialized); return true; }
    this.queue.push(serialized); return true;
  }
  private connect(): void {
    if (this.stopped) return;
    const configuredDevelopment = this.options.development;
    const development = configuredDevelopment?.enabled === true ? configuredDevelopment : undefined;
    if (configuredDevelopment && (!development || !development.hostToken || !development.hostId)) {
      this.failClosed("auth_failed", "development relay requires an explicit host token and host ID");
      return;
    }
    // A development bearer token is only valid on the explicit loopback DEV
    // path. It must never be combined with a production credential signer or
    // trusted production host identity.
    if (development && (this.options.trustedHostId !== undefined || this.options.onChallenge !== undefined)) {
      this.failClosed("auth_failed", "development relay configuration cannot include production credentials");
      return;
    }
    let endpoint: URL;
    try { endpoint = validateRelayEndpoint(this.options.endpoint, !!development); }
    catch (error) { this.transition("auth_failed", error instanceof Error ? error.message : "invalid endpoint"); return; }
    if (!development && (!this.options.trustedHostId || !this.options.onChallenge)) {
      this.transition("unpaired", "production relay requires a paired local host credential", {
        recovery: "start_pairing"
      });
      return;
    }
    this.transition("connecting");
    this.challengeConnectionId = undefined;
    const headers: Record<string, string> = development
      ? {
          Authorization: `Bearer ${development.hostToken}`,
          "X-Host-Id": development.hostId,
          "X-FreeBuddy-Capabilities": "att1"
        }
      : { "X-FreeBuddy-Capabilities": "att1" };
    const factory = this.options.webSocketFactory ?? ((url, wsOptions) => new WebSocket(url, wsOptions));
    const socket = factory(endpoint.toString(), { headers, maxPayload: MAX_FRAME_BYTES, rejectUnauthorized: true, followRedirects: false });
    this.socket = socket;
    socket.once("open", () => {
      if (this.socket !== socket) return;
      this.transition("authenticating");
      if (this.socket === socket) this.startAuthTimeout();
    });
    socket.on("message", data => this.onMessage(socket, data));
    socket.once("error", () => undefined);
    socket.once("close", (_code, reason) => {
      if (this.socket === socket) this.onClose(reason.toString());
    });
  }
  private isCurrentOpenSocket(socket: WebSocket): boolean {
    return this.socket === socket && socket.readyState === WebSocket.OPEN;
  }
  private onMessage(socket: WebSocket, data: WebSocket.RawData): void {
    if (!this.isCurrentOpenSocket(socket)) return;
    const text = data.toString();
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) { this.rejectInbound("relay frame exceeds maximum size"); return; }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { this.rejectInbound("invalid relay frame"); return; }
    const parsed = parseRemoteFrame(raw);
    if (!parsed.ok) {
      if (parsed.error.code === "unsupported_version") {
        this.failClosed("protocol_incompatible", "unsupported relay protocol version", {
          errorCode: "unsupported_version",
          recovery: "upgrade_client"
        });
      } else if (
        this.authenticated &&
        parsed.error.code === "method_not_allowed" &&
        isRecord(raw) &&
        raw.type === "rpc.request" &&
        isId(raw.id) &&
        (raw.hostId === undefined || raw.hostId === this.expectedHostId())
      ) {
        const targetHostId = typeof raw.hostId === "string" ? raw.hostId : this.expectedHostId();
        if (targetHostId && isId(targetHostId)) {
          this.send({
            v: REMOTE_PROTOCOL_VERSION,
            type: "rpc.response",
            id: `msg_${randomBytes(12).toString("base64url")}`,
            hostId: targetHostId,
            sentAt: new Date(this.now()).toISOString(),
            payload: {
              requestId: raw.id,
              ok: false,
              error: {
                code: "method_not_allowed",
                message: "Method is not supported by this host",
                retryable: false
              }
            }
          });
        } else {
          this.rejectInbound("invalid relay frame");
        }
      } else {
        this.rejectInbound("invalid relay frame");
      }
      return;
    }
    const frame = parsed.value;
    if (!validateInboundFrame(frame)) { this.rejectInbound("invalid relay frame"); return; }
    if (frame.hostId !== undefined && frame.hostId !== this.expectedHostId()) { this.rejectInbound("relay host identity changed"); return; }
    if (!this.authenticated && !["challenge", "auth.ok", "error"].includes(frame.type)) { this.rejectInbound("relay sent traffic before authentication"); return; }
    if (frame.type === "error") {
      this.handleRelayError(frame.payload.code);
      return;
    }
    if (frame.type === "auth.ok") {
      if (this.authenticated) { this.rejectInbound("duplicate relay authentication result"); return; }
      if (this.state !== "authenticating") { this.rejectInbound("unexpected relay authentication result"); return; }
      // Local DEV Relay authenticates during HTTP upgrade. A paired production
      // host must instead prove possession of its safeStorage key first.
      if (!this.options.development?.enabled && frame.payload.connectionId !== this.challengeConnectionId) {
        this.rejectInbound("relay host authentication does not match the signed challenge"); return;
      }
      if (frame.payload.role !== "host" || frame.payload.hostId !== this.expectedHostId()) { this.rejectInbound("relay authenticated an unexpected host"); return; }
      this.authenticated = true; this.wasAuthenticated = true; this.clearAuthTimeout(); this.attempt = 0; this.transition("online");
      if (!this.isCurrentOpenSocket(socket)) return;
      this.flush(); this.startHeartbeat(frame.payload.limits.heartbeatIntervalMs); return;
    }
    if (frame.type === "challenge") {
      if (this.authenticated || this.challengeConnectionId || !this.options.onChallenge) { this.rejectInbound("unexpected relay challenge"); return; }
      try {
        const authentication = this.options.onChallenge(frame.payload);
        if (!this.isCurrentOpenSocket(socket)) return;
        this.sendAuthentication(socket, authentication);
        if (this.isCurrentOpenSocket(socket)) this.challengeConnectionId = frame.payload.connectionId;
      } catch {
        if (this.isCurrentOpenSocket(socket)) this.rejectInbound("host challenge signing failed");
      }
      return;
    }
    if (frame.type === "ping") this.send({ v: REMOTE_PROTOCOL_VERSION, type: "pong", id: `msg_${randomBytes(12).toString("base64url")}`, sentAt: new Date(this.now()).toISOString(), payload: { nonce: frame.payload.nonce, serverTime: new Date(this.now()).toISOString() } });
    if (frame.type === "pong") this.clearHeartbeatDeadline();
    if (frame.type === "server.draining") { this.socket?.close(); }
    if (frame.type === "rpc.request" || frame.type === "resume") {
      try { this.options.onFrame?.(frame); } catch { this.rejectInbound("remote frame handler failed"); }
    }
  }
  private onClose(reason: string): void {
    this.clearHeartbeatTimers(); this.clearAuthTimeout(); this.socket = undefined;
    this.challengeConnectionId = undefined;
    this.authenticated = false;
    if (this.stopped || this.isTerminalState()) return;
    this.scheduleBackoff(reason || "connection closed");
  }
  private scheduleBackoff(detail: string): void {
    this.attempt += 1; this.transition("backoff", detail, { recovery: "retry_backoff" });
    if (this.stopped) return;
    const delay = calculateReconnectDelay(this.attempt, this.random);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
  private startHeartbeat(interval: number): void {
    this.clearHeartbeatTimers();
    const safeInterval = Math.max(1_000, Math.min(interval || 30_000, 60_000));
    this.heartbeatTimer = setInterval(() => {
      this.send({ v: REMOTE_PROTOCOL_VERSION, type: "ping", id: `msg_${randomBytes(12).toString("base64url")}`, sentAt: new Date(this.now()).toISOString(), payload: { nonce: randomBytes(12).toString("base64url") } });
      this.clearHeartbeatDeadline();
      this.heartbeatDeadline = setTimeout(() => this.socket?.close(), this.options.heartbeatTimeoutMs ?? 10_000);
    }, safeInterval);
  }
  private expectedHostId(): string | undefined { return this.options.development?.enabled ? this.options.development.hostId : this.options.trustedHostId; }
  private sendAuthentication(socket: WebSocket, frame: HostAuthFrame): void {
    if (frame.hostId !== this.expectedHostId() && this.expectedHostId() !== undefined) throw new Error("host credential identity mismatch");
    const parsed = parseRemoteFrame(frame);
    if (!parsed.ok || frame.type !== "host.auth" || frame.payload.hostId !== frame.hostId) throw new Error("invalid host authentication frame");
    const serialized = JSON.stringify(frame);
    if (this.isCurrentOpenSocket(socket)) socket.send(serialized);
  }
  private flush(): void { while (this.queue.length && this.socket?.readyState === WebSocket.OPEN && this.authenticated) this.socket.send(this.queue.shift()!); }
  private startAuthTimeout(): void { this.clearAuthTimeout(); this.authTimer = setTimeout(() => this.rejectInbound("relay authentication timed out"), this.options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS); }
  private clearAuthTimeout(): void { if (this.authTimer) clearTimeout(this.authTimer); this.authTimer = undefined; }
  private handleRelayError(code: RemoteErrorCode): void {
    if (code === "unsupported_version") {
      this.failClosed("protocol_incompatible", "relay protocol version is incompatible", {
        errorCode: code,
        recovery: "upgrade_client"
      });
      return;
    }
    if (!this.options.development?.enabled && code === "forbidden") {
      // Relay uses forbidden for an explicitly revoked host. It is terminal
      // even before this process observes a successful authentication.
      this.failClosed("revoked", "paired host has been revoked; pair this host again", {
        errorCode: code,
        recovery: "re_pair"
      });
      return;
    }
    if (!this.options.development?.enabled && code === "unauthorized") {
      // v1 intentionally does not distinguish an unclaimed host from a
      // revoked/rotated credential. We can only show `revoked` after this
      // process has previously authenticated the same local credential.
      const previouslyPaired = this.wasAuthenticated;
      this.failClosed(previouslyPaired ? "revoked" : "unpaired", previouslyPaired
        ? "paired host credentials were rejected; pair this host again"
        : "host credentials were rejected; complete or start pairing again", {
        errorCode: code,
        recovery: previouslyPaired ? "re_pair" : "start_pairing"
      });
      return;
    }
    // Connection-level error frames are terminal. Retrying an ambiguous
    // authentication failure can leak a DEV token or turn a user action into
    // an uncontrolled reconnect loop.
    this.failClosed("auth_failed", `relay error: ${code}`, { errorCode: code });
  }
  private rejectInbound(detail: string): void { this.failClosed("auth_failed", detail); }
  private failClosed(
    state: Extract<RelayClientState, "unpaired" | "revoked" | "protocol_incompatible" | "auth_failed">,
    detail: string,
    status: { errorCode?: RemoteErrorCode; recovery?: RelayRecoveryAction } = {}
  ): void {
    this.authenticated = false;
    this.challengeConnectionId = undefined;
    this.clearAuthTimeout();
    this.clearHeartbeatTimers();
    this.queue = [];
    const socket = this.socket;
    this.socket = undefined;
    this.transition(state, detail, status);
    socket?.close();
  }
  private isTerminalState(): boolean {
    return this.state === "unpaired" || this.state === "revoked" || this.state === "protocol_incompatible" || this.state === "auth_failed";
  }
  private clearHeartbeatDeadline(): void { if (this.heartbeatDeadline) clearTimeout(this.heartbeatDeadline); this.heartbeatDeadline = undefined; }
  private clearHeartbeatTimers(): void { if (this.heartbeatTimer) clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined; this.clearHeartbeatDeadline(); }
  private clearTimers(): void { if (this.reconnectTimer) clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; this.clearHeartbeatTimers(); this.clearAuthTimeout(); }
  private transition(
    state: RelayClientState,
    detail?: string,
    status: { errorCode?: RemoteErrorCode; recovery?: RelayRecoveryAction } = {}
  ): void {
    this.state = state;
    this.detail = detail;
    this.errorCode = status.errorCode;
    this.recovery = status.recovery ?? "none";
    this.options.onStatus?.({
      state,
      detail,
      attempt: this.attempt,
      ...(this.errorCode ? { errorCode: this.errorCode } : {}),
      recovery: this.recovery
    });
  }
}
