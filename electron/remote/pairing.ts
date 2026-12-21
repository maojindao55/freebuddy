import { createHash, randomBytes } from "node:crypto";
import {
  MAX_FRAME_BYTES,
  buildPairingQrPayload,
  buildWeChatPairingQrPayload,
  isOfficialCloudRelayEndpoint,
  parsePairingCancelResponse,
  parsePairingStartResponse,
  parseHttpBody,
  type HostOwnerProfileRequest,
  type RemoteErrorCode,
  type PairingCancelRequest,
  type PairingStartRequest,
} from "@freebuddy/protocol/remote";
import {
  signPairingCancel,
  signPairingStart,
  type HostCredentialRecord,
  type SafeStoragePort
} from "./credentials.js";

export const PAIRING_START_PATH = "/v1/pairings/start";
export const PAIRING_CANCEL_PATH = "/v1/pairings/cancel";
export const HOST_OWNER_PROFILE_PATH = "/v1/hosts/owner-profile";
export const PAIRING_HTTP_TIMEOUT_MS = 15_000;

export class RemotePairingError extends Error {
  constructor(
    message: string,
    readonly code?: RemoteErrorCode,
    readonly httpStatus?: number,
    readonly operation?: "start" | "cancel" | "owner_profile"
  ) {
    super(message);
    this.name = "RemotePairingError";
  }
}

export interface PairingQrMaterial {
  pairingId: string;
  displayCode: string;
  expiresAt: string;
  qrPayload: string;
}

/**
 * Non-secret local data retained only while this desktop can cancel the
 * unclaimed pairing it created. `secretHash` is a one-way commitment, never
 * the pairing secret or QR payload.
 */
export interface UnclaimedPairing {
  pairingId: string;
  secretHash: string;
  expiresAt: string;
}

/**
 * A pending local pairing includes the exact Relay that owns it. It is kept
 * in memory only; restarting the desktop never fabricates cancellation state.
 */
export interface LocalUnclaimedPairing {
  relayEndpoint: string;
  pairing: UnclaimedPairing;
}

export interface PairingRefreshResult {
  material: PairingQrMaterial;
  pending: LocalUnclaimedPairing;
}

export type PairingResolution = "cancelled" | "not_found" | "claimed";

/** Serializes state-changing local pairing actions without holding secrets. */
export class PairingOperationGuard {
  private active: "start" | "cancel" | undefined;

  get busy(): boolean { return this.active !== undefined; }

  enter(operation: "start" | "cancel"): () => void {
    if (this.active) throw new RemotePairingError(`Pairing ${this.active} is already in progress`);
    this.active = operation;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = undefined;
    };
  }
}

/** A stale QR must not be shown as claimable; its handle can still be used for Relay cleanup. */
export function visiblePendingPairingId(
  pending: LocalUnclaimedPairing | undefined,
  now = Date.now()
): string | null {
  if (!pending || Date.parse(pending.pairing.expiresAt) <= now) return null;
  return pending.pairing.pairingId;
}

export interface PairingStartSessionOptions {
  /** Test-only injection. Production uses node:crypto randomBytes. */
  randomBytes?: (size: number) => Buffer;
}

/**
 * Holds the untransmitted pairing secret only until the Relay returns a valid
 * pairing ID. The secret is never persisted, returned in the HTTP body, or
 * included in errors.
 */
export class PairingStartSession {
  private secret: string | undefined;
  private started = false;
  private pending: UnclaimedPairing | undefined;

  constructor(
    readonly request: PairingStartRequest,
    secret: string
  ) {
    this.secret = secret;
  }

  get active(): boolean {
    return this.secret !== undefined && !this.started;
  }

  begin(): void {
    if (!this.secret || this.started) throw new RemotePairingError("Pairing session is no longer active");
    this.started = true;
  }

  complete(
    response: unknown,
    now = Date.now(),
    options?: { relayEndpoint?: string }
  ): PairingQrMaterial {
    const secret = this.secret;
    if (!secret || !this.started) {
      this.cancel();
      throw new RemotePairingError("Pairing session is no longer active");
    }
    try {
      const parsed = parsePairingStartResponse(response);
      if (!parsed.ok) throw new RemotePairingError("Relay returned an invalid pairing response");
      if (Date.parse(parsed.value.expiresAt) <= now) {
        throw new RemotePairingError("Relay returned an expired pairing response");
      }
      const qrPayload = options?.relayEndpoint && isOfficialCloudRelayEndpoint(options.relayEndpoint)
        ? buildWeChatPairingQrPayload(parsed.value.pairingId, secret)
        : buildPairingQrPayload(parsed.value.pairingId, secret);
      const result: PairingQrMaterial = {
        pairingId: parsed.value.pairingId,
        displayCode: parsed.value.displayCode,
        expiresAt: parsed.value.expiresAt,
        qrPayload
      };
      // Retain only the commitment needed for a later authenticated cancel.
      // The raw secret is no longer held by the desktop pairing session.
      this.pending = {
        pairingId: result.pairingId,
        secretHash: this.request.secretHash,
        expiresAt: result.expiresAt
      };
      this.secret = undefined;
      this.started = false;
      return result;
    } catch (error) {
      // A malformed or expired response must never leave the same secret
      // available for a second attempt through this lower-level API.
      this.cancel();
      throw error;
    }
  }

  cancel(): void {
    // The string cannot be reliably zeroed in JavaScript. Dropping the only
    // reference prevents it from being persisted or reused by this component.
    this.secret = undefined;
    this.started = false;
    this.pending = undefined;
  }

  /** Transfers the non-secret cancel handle exactly once after a valid start. */
  takeUnclaimedPairing(): UnclaimedPairing {
    if (!this.pending) throw new RemotePairingError("No unclaimed pairing is available");
    const pending = this.pending;
    this.pending = undefined;
    return pending;
  }
}

export function pairingSecretHash(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("base64url");
}

export function createPairingStartSession(
  storage: SafeStoragePort,
  credentials: HostCredentialRecord,
  displayName: string,
  options: PairingStartSessionOptions = {}
): PairingStartSession {
  const generate = options.randomBytes ?? randomBytes;
  const secret = generate(32).toString("base64url");
  const request = signPairingStart(storage, credentials, {
    displayName,
    secretHash: pairingSecretHash(secret)
  });
  return new PairingStartSession(request, secret);
}

/** Convert the configured production host WSS endpoint to the frozen v1 HTTP route. */
function pairingHttpUrl(relayEndpoint: string, path: string): URL {
  let relay: URL;
  try {
    relay = new URL(relayEndpoint);
  } catch {
    throw new RemotePairingError("Relay endpoint is invalid");
  }
  if (relay.protocol !== "wss:" || !relay.hostname || relay.username || relay.password) {
    throw new RemotePairingError("Pairing requires a production wss relay endpoint");
  }
  relay.protocol = "https:";
  relay.pathname = path;
  relay.search = "";
  relay.hash = "";
  return relay;
}

export function pairingStartUrl(relayEndpoint: string): URL {
  return pairingHttpUrl(relayEndpoint, PAIRING_START_PATH);
}

export function pairingCancelUrl(relayEndpoint: string): URL {
  return pairingHttpUrl(relayEndpoint, PAIRING_CANCEL_PATH);
}

export function hostOwnerProfileUrl(relayEndpoint: string): URL {
  return pairingHttpUrl(relayEndpoint, HOST_OWNER_PROFILE_PATH);
}

export type PairingStartPoster = (url: URL, body: PairingStartRequest) => Promise<unknown>;
export type HostOwnerProfilePoster = (
  url: URL, body: HostOwnerProfileRequest, onUid?: (uid: string) => void
) => Promise<unknown>;

/** Posts only the v1 PairingStartRequest; callers must not add auth or secret fields. */
export async function startPairing(
  relayEndpoint: string,
  session: PairingStartSession,
  post: PairingStartPoster,
  now: () => number = Date.now
): Promise<PairingQrMaterial> {
  session.begin();
  try {
    const response = await post(pairingStartUrl(relayEndpoint), session.request);
    return session.complete(response, now(), { relayEndpoint });
  } catch (error) {
    // A transport failure is ambiguous: Relay may have accepted the request.
    // Never retry or reuse this secret; begin a new pairing session instead.
    session.cancel();
    throw error;
  }
}

export type PairingCancelPoster = (url: URL, body: PairingCancelRequest) => Promise<unknown>;

/**
 * Cancels only an in-memory, unclaimed pairing. The caller owns the handle
 * and must discard it only after this function resolves, so a transport or
 * Relay failure can never be presented as a successful cancellation.
 */
export async function cancelPairing(
  relayEndpoint: string,
  storage: SafeStoragePort,
  credentials: HostCredentialRecord,
  pairing: UnclaimedPairing,
  post: PairingCancelPoster
): Promise<"cancelled" | "not_found"> {
  const request = signPairingCancel(storage, credentials, pairing);
  let response: unknown;
  try {
    response = await post(pairingCancelUrl(relayEndpoint), request);
  } catch (error) {
    // v1 defines an expired or absent pairing as not_found. It is already
    // unusable, so this terminal result may be cleaned up locally.
    if (error instanceof RemotePairingError && error.code === "not_found") return "not_found";
    throw error;
  }
  const parsed = parsePairingCancelResponse(response);
  if (!parsed.ok || parsed.value.pairingId !== pairing.pairingId) {
    throw new RemotePairingError("Relay returned an invalid pairing cancellation response");
  }
  return "cancelled";
}

/**
 * Replaces a local unclaimed pairing without ever overlapping it. A new
 * secret is generated only after the old Relay cancellation has succeeded;
 * on cancellation failure, the caller's original pending handle remains
 * untouched. `onPreviousResolved` reports cancellation, logical expiry or a
 * claim conflict so the owner can clear only handles that Relay has resolved.
 */
export async function refreshPairing(
  relayEndpoint: string,
  previous: LocalUnclaimedPairing | undefined,
  storage: SafeStoragePort,
  credentials: HostCredentialRecord,
  createSession: () => PairingStartSession,
  postStart: PairingStartPoster,
  postCancel: PairingCancelPoster,
  now: () => number = Date.now,
  onPreviousResolved?: (resolution: PairingResolution) => void
): Promise<PairingRefreshResult> {
  if (previous) {
    try {
      const resolution = await cancelPairing(previous.relayEndpoint, storage, credentials, previous.pairing, postCancel);
      onPreviousResolved?.(resolution);
    } catch (error) {
      if (error instanceof RemotePairingError && error.code === "conflict") {
        // v1 uses conflict only when the one-time pairing has already been
        // claimed. Drop the stale QR handle, but do not claim cancellation.
        onPreviousResolved?.("claimed");
        throw new RemotePairingError("Pairing was already claimed; connect this desktop", "conflict", error.httpStatus, "cancel");
      }
      throw error;
    }
  }
  const session = createSession();
  const material = await startPairing(relayEndpoint, session, postStart, now);
  return {
    material,
    pending: {
      relayEndpoint,
      pairing: session.takeUnclaimedPairing()
    }
  };
}

export type FetchLike = (input: URL | string, init: RequestInit) => Promise<Response>;

/**
 * Default HTTPS transport for a locally enabled pairing flow. It has no
 * authorization header and exposes neither the pairing secret nor response
 * text in errors. UI/main-process wiring supplies the actual fetch call.
 */
function createFetchPairingPoster<T extends PairingStartRequest | PairingCancelRequest | HostOwnerProfileRequest>(
  fetchImpl: FetchLike,
  operation: "start" | "cancel" | "owner_profile",
  timeoutMs: number
): (url: URL, body: T, onUid?: (uid: string) => void) => Promise<unknown> {
  return async (url, body, onUid) => {
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded, "utf8") > MAX_FRAME_BYTES) {
      throw new RemotePairingError("Pairing request exceeds protocol size limit");
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RemotePairingError("Pairing request timeout is invalid", undefined, undefined, operation);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await raceWithAbort(
        controller.signal,
        fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encoded,
          redirect: "error",
          signal: controller.signal
        }),
        operation
      );
      const contentLength = response.headers.get("content-length");
      if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_FRAME_BYTES)) {
        cancelResponseBody(response);
        throw new RemotePairingError("Pairing response exceeds protocol size limit", undefined, undefined, operation);
      }
      const text = await readPairingResponse(response, controller.signal, operation);
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(text) as unknown;
      } catch {
        if (!response.ok) throw new RemotePairingError(`Relay rejected pairing ${operation} (HTTP ${response.status})`, undefined, response.status, operation);
        throw new RemotePairingError(`Relay returned a non-JSON pairing ${operation} response`, undefined, undefined, operation);
      }
      if (!response.ok) {
        const parsedError = parseHttpBody("HttpError", parsedBody);
        throw new RemotePairingError(
          `Relay rejected pairing ${operation} (HTTP ${response.status})`,
          parsedError.ok ? parsedError.value.code : undefined,
          response.status,
          operation
        );
      }
      if (operation === "owner_profile") {
        const uid = response.headers.get("x-freebuddy-uid");
        if (uid && /^[A-F0-9]{12}$/.test(uid)) onUid?.(uid);
      }
      return parsedBody;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new RemotePairingError(`Relay pairing ${operation} timed out`, undefined, undefined, operation);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  };
}

/** Uses only the proof-bearing v1 body; no Bearer credential is added. */
export function createFetchPairingStartPoster(fetchImpl: FetchLike = fetch, timeoutMs = PAIRING_HTTP_TIMEOUT_MS): PairingStartPoster {
  return createFetchPairingPoster<PairingStartRequest>(fetchImpl, "start", timeoutMs);
}

/** Uses only the proof-bearing v1 body; host revocation belongs to the admin client. */
export function createFetchPairingCancelPoster(fetchImpl: FetchLike = fetch, timeoutMs = PAIRING_HTTP_TIMEOUT_MS): PairingCancelPoster {
  return createFetchPairingPoster<PairingCancelRequest>(fetchImpl, "cancel", timeoutMs);
}

/** Uses only the host-Ed25519-signed request body to read the authorized owner's profile. */
export function createFetchHostOwnerProfilePoster(fetchImpl: FetchLike = fetch, timeoutMs = PAIRING_HTTP_TIMEOUT_MS): HostOwnerProfilePoster {
  return createFetchPairingPoster<HostOwnerProfileRequest>(fetchImpl, "owner_profile", timeoutMs);
}

async function readPairingResponse(response: Response, signal: AbortSignal, operation: "start" | "cancel" | "owner_profile"): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await raceWithAbort(signal, response.text(), operation);
    if (Buffer.byteLength(text, "utf8") > MAX_FRAME_BYTES) {
      throw new RemotePairingError("Pairing response exceeds protocol size limit", undefined, undefined, operation);
    }
    return text;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const cancelReader = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancelReader, { once: true });
  try {
    while (true) {
      const result = await raceWithAbort(signal, reader.read(), operation);
      if (result.done) break;
      size += result.value.byteLength;
      if (size > MAX_FRAME_BYTES) {
        cancelReader();
        throw new RemotePairingError("Pairing response exceeds protocol size limit", undefined, undefined, operation);
      }
      chunks.push(Buffer.from(result.value));
    }
    return Buffer.concat(chunks, size).toString("utf8");
  } finally {
    signal.removeEventListener("abort", cancelReader);
    try { reader.releaseLock(); } catch { /* A timed-out pending read may still be settling. */ }
  }
}

function raceWithAbort<T>(signal: AbortSignal, operationPromise: Promise<T>, operation: "start" | "cancel" | "owner_profile"): Promise<T> {
  if (signal.aborted) return Promise.reject(new RemotePairingError(`Relay pairing ${operation} timed out`, undefined, undefined, operation));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new RemotePairingError(`Relay pairing ${operation} timed out`, undefined, undefined, operation));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operationPromise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
}

function cancelResponseBody(response: Response): void {
  if (!response.body || response.body.locked) return;
  try { void response.body.cancel().catch(() => {}); } catch { /* Preserve the original response validation failure. */ }
}
