import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject
} from "node:crypto";
import {
  HOST_AUTH_CANONICAL_PREFIX,
  REMOTE_PROTOCOL_VERSION,
  buildHostAuthCanonicalPayload,
  buildHostOwnerProfileCanonicalPayload,
  buildPairingCancelCanonicalPayload,
  buildPairingStartCanonicalPayload,
  parseHostOwnerProfileRequest,
  parsePairingCancelRequest,
  parsePairingStartRequest,
  type HostAuthFrame,
  type HostOwnerProfileRequest,
  type PairingCancelRequest,
  type PairingStartRequest
} from "@freebuddy/protocol/remote";
import { getSetting, setSetting } from "../cli/settings.js";

export interface SafeStoragePort {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export interface HostCredentialRecord {
  hostId: string;
  keyId: string;
  publicKey: string;
  encryptedPrivateKey: string;
}

export interface HostCredentialStore {
  load(): HostCredentialRecord | undefined;
  save(record: HostCredentialRecord): void;
}

export class RemoteCredentialsUnavailableError extends Error {
  constructor(message = "OS credential encryption is unavailable") {
    super(message);
    this.name = "RemoteCredentialsUnavailableError";
  }
}

const base64url = (value: Buffer) => value.toString("base64url");

function requireSafeStorage(storage: SafeStoragePort): void {
  if (!storage.isEncryptionAvailable()) throw new RemoteCredentialsUnavailableError();
}

function privateKeyFromPkcs8(value: string): KeyObject {
  return createPrivateKey({
    key: Buffer.from(value, "base64"),
    format: "der",
    type: "pkcs8"
  });
}

export function createHostCredentials(
  storage: SafeStoragePort,
  store: HostCredentialStore,
  options: { hostId?: string } = {}
): HostCredentialRecord {
  requireSafeStorage(storage);
  const existing = store.load();
  if (existing) {
    // Decrypt now: a stale keychain entry must stop remote enablement, not fail later.
    decryptPrivateKey(storage, existing);
    return existing;
  }
  const pair = generateKeyPairSync("ed25519");
  const publicKey = base64url(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  const privateKey = pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  // A local dev Relay may pre-provision its test host ID. The private key is
  // still freshly generated and safeStorage-protected; production never passes
  // this option and keeps a locally generated ID.
  const hostId = options.hostId ?? `host_${base64url(randomBytes(18))}`;
  if (!/^host_[A-Za-z0-9_-]{1,123}$/.test(hostId)) throw new RemoteCredentialsUnavailableError("Development host ID is invalid");
  const keyId = `key_${base64url(createHash("sha256").update(publicKey).digest().subarray(0, 12))}`;
  const record = {
    hostId,
    keyId,
    publicKey,
    encryptedPrivateKey: storage.encryptString(privateKey).toString("base64")
  };
  store.save(record);
  return record;
}

export function decryptPrivateKey(storage: SafeStoragePort, record: HostCredentialRecord): KeyObject {
  requireSafeStorage(storage);
  try {
    return privateKeyFromPkcs8(storage.decryptString(Buffer.from(record.encryptedPrivateKey, "base64")));
  } catch {
    throw new RemoteCredentialsUnavailableError("Stored host credential cannot be decrypted");
  }
}

export function signHostChallenge(
  storage: SafeStoragePort,
  record: HostCredentialRecord,
  challenge: { challenge: string; connectionId: string; issuedAt: string; expiresAt: string },
  now = Date.now()
): HostAuthFrame {
  if (Date.parse(challenge.expiresAt) <= now) throw new RemoteCredentialsUnavailableError("Relay challenge has expired");
  const canonical = buildHostAuthCanonicalPayload({
    hostId: record.hostId,
    challenge: challenge.challenge,
    connectionId: challenge.connectionId,
    issuedAt: challenge.issuedAt
  });
  const signature = base64url(sign(null, Buffer.from(canonical, "utf8"), decryptPrivateKey(storage, record)));
  return {
    v: REMOTE_PROTOCOL_VERSION,
    type: "host.auth",
    id: `msg_${base64url(randomBytes(18))}`,
    hostId: record.hostId,
    sentAt: new Date(now).toISOString(),
    payload: {
      hostId: record.hostId,
      keyId: record.keyId,
      publicKey: record.publicKey,
      signature,
      clientVersion: "0.9.10+att1",
      protocolVersion: REMOTE_PROTOCOL_VERSION
    }
  };
}

export function createHostChallengeResponder(
  storage: SafeStoragePort,
  record: HostCredentialRecord
): (challenge: { challenge: string; connectionId: string; issuedAt: string; expiresAt: string }) => HostAuthFrame {
  return challenge => signHostChallenge(storage, record, challenge);
}

/**
 * Builds the only host-originated HTTP pairing body permitted by protocol v1.
 * The pairing secret itself intentionally never enters this function or result.
 */
export function signPairingStart(
  storage: SafeStoragePort,
  record: HostCredentialRecord,
  input: { displayName: string; secretHash: string }
): PairingStartRequest {
  const canonical = buildPairingStartCanonicalPayload({
    hostId: record.hostId,
    keyId: record.keyId,
    publicKey: record.publicKey,
    secretHash: input.secretHash
  });
  const request: PairingStartRequest = {
    hostId: record.hostId,
    keyId: record.keyId,
    publicKey: record.publicKey,
    displayName: input.displayName,
    secretHash: input.secretHash,
    proof: base64url(sign(null, Buffer.from(canonical, "utf8"), decryptPrivateKey(storage, record)))
  };
  const parsed = parsePairingStartRequest(request);
  if (!parsed.ok) throw new RemoteCredentialsUnavailableError("Pairing material is invalid");
  return parsed.value;
}

/**
 * Builds the v1 proof required to cancel an unclaimed pairing. The pairing
 * secret is deliberately unavailable here: cancel binds its SHA-256
 * commitment to this host's key instead.
 */
export function signPairingCancel(
  storage: SafeStoragePort,
  record: HostCredentialRecord,
  input: { pairingId: string; secretHash: string }
): PairingCancelRequest {
  const canonical = buildPairingCancelCanonicalPayload({
    hostId: record.hostId,
    pairingId: input.pairingId,
    secretHash: input.secretHash
  });
  const request: PairingCancelRequest = {
    hostId: record.hostId,
    pairingId: input.pairingId,
    secretHash: input.secretHash,
    proof: base64url(sign(null, Buffer.from(canonical, "utf8"), decryptPrivateKey(storage, record)))
  };
  const parsed = parsePairingCancelRequest(request);
  if (!parsed.ok) throw new RemoteCredentialsUnavailableError("Pairing cancellation material is invalid");
  return parsed.value;
}

/** Builds a host-signed request to fetch the authorized owner's profile from Relay. */
export function signHostOwnerProfileRequest(
  storage: SafeStoragePort,
  record: HostCredentialRecord,
  options: { now?: number; nonce?: string } = {}
): HostOwnerProfileRequest {
  const now = options.now ?? Date.now();
  const timestamp = new Date(now).toISOString();
  const nonce = options.nonce ?? base64url(randomBytes(16));
  const canonical = buildHostOwnerProfileCanonicalPayload({
    hostId: record.hostId,
    keyId: record.keyId,
    timestamp,
    nonce
  });
  const request: HostOwnerProfileRequest = {
    hostId: record.hostId,
    keyId: record.keyId,
    timestamp,
    nonce,
    proof: base64url(sign(null, Buffer.from(canonical, "utf8"), decryptPrivateKey(storage, record)))
  };
  const parsed = parseHostOwnerProfileRequest(request);
  if (!parsed.ok) throw new RemoteCredentialsUnavailableError("Host profile request material is invalid");
  return parsed.value;
}

export const HOST_ACCOUNT_SESSION_CANONICAL_PREFIX = "freebuddy-remote-host-account-session-v1";

/** Builds a domain-separated host-signed request to exchange a paired host key for a scoped desktop account session. */
export function signHostAccountSessionRequest(
  storage: SafeStoragePort,
  record: HostCredentialRecord,
  options: { now?: number; nonce?: string } = {}
): HostOwnerProfileRequest {
  const now = options.now ?? Date.now();
  const timestamp = new Date(now).toISOString();
  const nonce = options.nonce ?? base64url(randomBytes(16));
  const canonical = `${HOST_ACCOUNT_SESSION_CANONICAL_PREFIX}\nhostId:${record.hostId}\nkeyId:${record.keyId}\ntimestamp:${timestamp}\nnonce:${nonce}\n`;
  const request: HostOwnerProfileRequest = {
    hostId: record.hostId,
    keyId: record.keyId,
    timestamp,
    nonce,
    proof: base64url(sign(null, Buffer.from(canonical, "utf8"), decryptPrivateKey(storage, record)))
  };
  const parsed = parseHostOwnerProfileRequest(request);
  if (!parsed.ok) throw new RemoteCredentialsUnavailableError("Host account session request material is invalid");
  return parsed.value;
}

// Keeps the protocol prefix referenced locally so accidental local canonicalization cannot drift silently.
export const hostAuthCanonicalPrefix = HOST_AUTH_CANONICAL_PREFIX;

const CREDENTIAL_SETTING = "remote.hostCredential.v1";

export class SettingsCredentialStore implements HostCredentialStore {
  load(): HostCredentialRecord | undefined {
    const stored = getSetting(CREDENTIAL_SETTING);
    if (!stored) return undefined;
    try {
      const value: unknown = JSON.parse(stored);
      if (!value || typeof value !== "object") return undefined;
      const record = value as HostCredentialRecord;
      return typeof record.hostId === "string" &&
        typeof record.keyId === "string" &&
        typeof record.publicKey === "string" &&
        typeof record.encryptedPrivateKey === "string"
        ? record
        : undefined;
    } catch {
      return undefined;
    }
  }
  save(record: HostCredentialRecord): void {
    setSetting(CREDENTIAL_SETTING, JSON.stringify(record));
  }
  /** Overwrites the encrypted key blob; this is local deletion, not Relay revoke. */
  clear(): void {
    setSetting(CREDENTIAL_SETTING, "");
  }
}
