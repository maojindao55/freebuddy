import os from "node:os";
import { getSetting, setSetting } from "../cli/settings.js";
import { electronModule } from "../shared/electronModule.js";
import { APP_VERSION } from "../app-meta.js";
import {
  createHostCredentials,
  decryptPrivateKey,
  SettingsCredentialStore,
  signHostOwnerProfileRequest,
  type HostCredentialRecord,
  type HostCredentialStore,
  type SafeStoragePort
} from "./credentials.js";
import {
  cancelPairing,
  createFetchHostOwnerProfilePoster,
  createFetchPairingCancelPoster,
  createFetchPairingStartPoster,
  createPairingStartSession,
  hostOwnerProfileUrl,
  PairingOperationGuard,
  RemotePairingError,
  refreshPairing,
  type HostOwnerProfilePoster,
  type LocalUnclaimedPairing,
  type PairingCancelPoster,
  type PairingQrMaterial,
  type PairingStartPoster,
  type PairingResolution,
  visiblePendingPairingId
} from "./pairing.js";
import { ReadOnlyRemoteService } from "./readOnlyService.js";
import type { HostStatusSource } from "./snapshotService.js";
import { remoteTurnCoordinator } from "./turnCoordinator.js";
import {
  validateRelayEndpoint,
  type RelayClientState,
  type RelayClientStatus,
  type RelayRecoveryAction
} from "./relayClient.js";
import { PAIRING_TTL_MS, parseOwnerProfileResponse, type OwnerProfile, type RemoteErrorCode } from "@freebuddy/protocol/remote";
import { createPowerSaveBlocker, SleepBlockerHolder, type SleepBlockerPort } from "./sleepBlocker.js";

const ENDPOINT_SETTING = "cloudRemote.endpoint.v1";
const DISPLAY_NAME_SETTING = "cloudRemote.displayName.v1";
const ENABLED_SETTING = "cloudRemote.enabled.v1";
/** Absent means enabled; only an explicit "0" opts out. */
const PREVENT_SLEEP_SETTING = "cloudRemote.preventSleep.v1";
const OWNER_UID_SETTING = "cloudRemote.ownerUid.v1";
const OWNER_PROFILE_SETTING = "cloudRemote.ownerProfile.v1";
const OWNER_PROFILE_REFRESH_INTERVAL_MS = 15_000;
const PAIRING_CONNECT_INTERVAL_MS = 4_000;
const PAIRING_ATTEMPT_TIMEOUT_MS = 8_000;
const DEFAULT_DESKTOP_DISPLAY_NAME = "FreeBuddy desktop";
const credentialStore = new SettingsCredentialStore();

/** Resolves a clean default desktop display name from the OS hostname. */
export function resolveDefaultDisplayName(rawHostname?: string): string {
  const cleaned = (rawHostname ?? "")
    .trim()
    .replace(/\.local$/i, "")
    .trim();
  if (cleaned.length >= 1 && cleaned.length <= 120) return cleaned;
  if (cleaned.length > 120) return cleaned.slice(0, 120).trim() || DEFAULT_DESKTOP_DISPLAY_NAME;
  return DEFAULT_DESKTOP_DISPLAY_NAME;
}

/**
 * Fail-closed states where RelayClient stops reconnecting. `service.enabled` stays
 * true there until the local user disconnects, so the sleep blocker must not follow it.
 */
const TERMINAL_STATES: ReadonlySet<RelayClientState> = new Set<RelayClientState>([
  "unpaired",
  "revoked",
  "protocol_incompatible",
  "auth_failed"
]);

type ClearableCredentialStore = HostCredentialStore & { clear(): void };
type RemoteServicePort = Pick<ReadOnlyRemoteService, "enabled" | "enablePaired" | "disable" | "reconnectNow">;
type CloudRecoveryAction = RelayRecoveryAction | "connect_paired";

interface PairingWait {
  endpoint: string;
  credentials: HostCredentialRecord;
  expiresAt: number;
  service?: RemoteServicePort;
  clearRetry?: () => void;
  clearExpiry?: () => void;
  clearAttempt?: () => void;
}

export interface CloudRemoteControlDependencies {
  storage: SafeStoragePort;
  credentialStore: ClearableCredentialStore;
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  defaultDisplayName: () => string;
  now(): number;
  schedule(callback: () => void, delayMs: number): () => void;
  postStart: PairingStartPoster;
  postCancel: PairingCancelPoster;
  postOwnerProfile: HostOwnerProfilePoster;
  createService(input: { hostId: string; status: () => HostStatusSource }): RemoteServicePort;
  sleepBlocker: SleepBlockerPort;
}

export type CloudRemoteOwnerProfile = OwnerProfile;

export interface CloudRemoteStatus {
  enabled: boolean;
  endpoint: string;
  displayName: string;
  hostId: string | null;
  pendingPairingId: string | null;
  state: RelayClientState;
  detail?: string;
  errorCode?: RemoteErrorCode;
  recovery: CloudRecoveryAction;
  /** Local preference only; the assertion itself is held while the paired connection is active. */
  preventSleep: boolean;
  /**
   * True while this app holds a `prevent-app-suspension` assertion. Electron only reports
   * that the request was registered, never that the OS honored it: Linux desktops without
   * the D-Bus session services Chromium expects may still idle-sleep. UI copy must say
   * "requested", not "effective".
   */
  sleepBlockerActive: boolean;
  /** Cached authorized WeChat owner profile fetched from Relay (nickname + approved avatar). */
  ownerUid?: string;
  ownerProfile: CloudRemoteOwnerProfile | null;
}

/**
 * This reports a local key deletion only. The Relay binding may still exist;
 * admin-Bearer host revocation is intentionally a mini-program-only action.
 */
export interface LocalCredentialClearResult {
  localCredentialsCleared: true;
  relayBinding: "unknown";
  status: CloudRemoteStatus;
}

/** Local desktop owner control. Cloud access is independent from the LAN WebUI. */
export class CloudRemoteControl {
  private readonly dependencies: CloudRemoteControlDependencies;
  private service: RemoteServicePort | undefined;
  private state: RelayClientState = "disabled";
  private detail: string | undefined;
  private errorCode: RemoteErrorCode | undefined;
  private recovery: CloudRecoveryAction = "none";
  private pendingPairing: LocalUnclaimedPairing | undefined;
  private pairingWait: PairingWait | undefined;
  private pairingIntent: symbol | undefined;
  private readonly pairingOperations = new PairingOperationGuard();
  private readonly sleepBlocker: SleepBlockerHolder;
  /** Last preference obtained from a successful settings read or write; undefined until the first one. */
  private preventSleepPreference: boolean | undefined;
  private ownerProfileCache: CloudRemoteOwnerProfile | null | undefined;
  private ownerProfileFetchToken: symbol | undefined;
  private ownerProfileLastFetchAt = 0;

  constructor(dependencies: Partial<CloudRemoteControlDependencies> = {}) {
    this.dependencies = {
      storage: dependencies.storage ?? getSafeStorage(),
      credentialStore,
      getSetting,
      setSetting,
      defaultDisplayName: () => resolveDefaultDisplayName(os.hostname()),
      now: Date.now,
      schedule(callback, delayMs) {
        const timer = setTimeout(callback, delayMs);
        timer.unref();
        return () => clearTimeout(timer);
      },
      postStart: createFetchPairingStartPoster(),
      postCancel: createFetchPairingCancelPoster(),
      postOwnerProfile: createFetchHostOwnerProfilePoster(),
      createService: input => new ReadOnlyRemoteService(input),
      sleepBlocker: createPowerSaveBlocker(),
      ...dependencies
    };
    this.sleepBlocker = new SleepBlockerHolder(this.dependencies.sleepBlocker);
  }

  status(): CloudRemoteStatus {
    const credentials = this.dependencies.credentialStore.load();
    const pendingPairingId = visiblePendingPairingId(this.pendingPairing, this.dependencies.now());
    const expiredPairing = this.state === "pairing" && this.pendingPairing !== undefined &&
      pendingPairingId === null && !this.pairingOperations.busy;
    const unpaired = expiredPairing || (!credentials && this.state === "disabled");
    const preventSleep = this.preventSleepEnabled();
    if (!unpaired && this.service?.enabled === true && this.state === "online") {
      this.refreshOwnerProfile(false);
    }
    return {
      enabled: this.service?.enabled === true,
      endpoint: this.dependencies.getSetting(ENDPOINT_SETTING) ?? "",
      displayName: this.readEffectiveDisplayName(),
      hostId: credentials?.hostId ?? null,
      pendingPairingId,
      state: unpaired ? "unpaired" : this.state,
      ...(!expiredPairing && this.detail ? { detail: this.detail } : {}),
      ...(!expiredPairing && this.errorCode ? { errorCode: this.errorCode } : {}),
      recovery: unpaired ? "start_pairing" : this.recovery,
      preventSleep,
      sleepBlockerActive: this.sleepBlocker.active,
      ownerUid: credentials && !unpaired ? this.dependencies.getSetting(OWNER_UID_SETTING) || undefined : undefined,
      ownerProfile: credentials && !unpaired ? this.readCachedOwnerProfile() : null
    };
  }

  /** Persists the local preference and applies it to the live connection immediately. */
  setPreventSleep(enabled: boolean): CloudRemoteStatus {
    if (typeof enabled !== "boolean") throw new Error("Invalid prevent-sleep preference");
    this.dependencies.setSetting(PREVENT_SLEEP_SETTING, enabled ? "1" : "0");
    this.preventSleepPreference = enabled;
    this.syncSleepBlocker();
    return this.status();
  }

  async startPairing(endpoint: string, displayName: string): Promise<PairingQrMaterial | null> {
    if (this.service?.enabled) throw new Error("Disconnect cloud remote before starting a new pairing");
    if (typeof endpoint !== "string" || endpoint.length > 2048 || typeof displayName !== "string") {
      throw new Error("Invalid cloud pairing input");
    }
    const url = validateRelayEndpoint(endpoint);
    if (url.pathname !== "/v1/ws/host" || url.search || url.hash) {
      throw new Error("Cloud relay endpoint must be the host WebSocket route");
    }
    const trimmedDisplayName = displayName.trim();
    const release = this.pairingOperations.enter("start");
    this.stopPairingWait();
    const intent = Symbol();
    this.pairingIntent = intent;
    const hadPendingPairing = this.pendingPairing !== undefined;
    try {
      const credentials = createHostCredentials(this.dependencies.storage, this.dependencies.credentialStore);
      this.setLocalStatus("pairing", undefined, undefined, "complete_pairing");
      const result = await refreshPairing(
        endpoint,
        this.pendingPairing,
        this.dependencies.storage,
        credentials,
        () => createPairingStartSession(this.dependencies.storage, credentials, trimmedDisplayName),
        this.dependencies.postStart,
        this.dependencies.postCancel,
        this.dependencies.now,
        (resolution: PairingResolution) => {
          if (this.pairingIntent !== intent) return;
          this.pendingPairing = undefined;
          if (resolution === "claimed" && !this.service?.enabled) {
            this.setLocalStatus("disconnected", undefined, undefined, "connect_paired");
          }
        }
      );
      if (this.pairingIntent !== intent) return null;
      this.clearCachedOwnerProfile();
      this.pendingPairing = result.pending;
      this.dependencies.setSetting(ENDPOINT_SETTING, endpoint);
      this.dependencies.setSetting(DISPLAY_NAME_SETTING, trimmedDisplayName);
      this.waitForPairing(endpoint, credentials, Date.parse(result.pending.pairing.expiresAt));
      return result.material;
    } catch (error) {
      if (this.pairingIntent !== intent) return null;
      if (isPairingConflict(error)) {
        if (error.operation === "start" && this.dependencies.getSetting(ENDPOINT_SETTING) === endpoint) {
          this.setLocalStatus("disconnected", undefined, "conflict", "connect_paired");
          return null;
        }
        if (error.operation === "cancel" && this.recovery === "connect_paired") {
          return null;
        }
        if (error.operation !== "cancel") {
          this.setLocalStatus(
            "auth_failed",
            "Relay could not start pairing because of a host binding conflict",
            "conflict",
            "re_pair"
          );
        }
      } else if (hadPendingPairing && this.pendingPairing) {
        this.setLocalStatus("disconnected", "previous pairing was not cancelled");
      } else {
        this.setLocalStatus("unpaired", "pairing did not complete", undefined, "start_pairing");
      }
      throw error;
    } finally {
      if (this.pairingIntent === intent) this.pairingIntent = undefined;
      release();
    }
  }

  /** Cancels the active unclaimed pairing using host-key proof, never a Bearer token. */
  async cancelPendingPairing(): Promise<CloudRemoteStatus> {
    const release = this.pairingOperations.enter("cancel");
    this.stopPairingWait();
    const intent = Symbol();
    this.pairingIntent = intent;
    let cancelAttempted = false;
    try {
      const pending = this.pendingPairing;
      if (!pending) throw new Error("No local unclaimed pairing is available");
      const credentials = this.dependencies.credentialStore.load();
      if (!credentials) throw new Error("Local host credentials are unavailable");
      cancelAttempted = true;
      await cancelPairing(
        pending.relayEndpoint,
        this.dependencies.storage,
        credentials,
        pending.pairing,
        this.dependencies.postCancel
      );
      this.pendingPairing = undefined;
      if (this.pairingIntent === intent && !this.service?.enabled) {
        this.setLocalStatus("unpaired", undefined, undefined, "start_pairing");
      }
      return this.status();
    } catch (error) {
      if (isPairingConflict(error)) {
        this.pendingPairing = undefined;
        if (this.pairingIntent !== intent) return this.status();
        if (!this.service?.enabled) {
          this.setLocalStatus("disconnected", "pairing was already claimed; connect this desktop");
        }
        throw new Error("Pairing was already claimed; connect this desktop");
      }
      if (this.pairingIntent !== intent) return this.status();
      // Preserve the handle: Relay may not have accepted the cancellation.
      if (cancelAttempted && !this.service?.enabled) {
        this.setLocalStatus("disconnected", "pairing was not cancelled");
      }
      throw error;
    } finally {
      if (this.pairingIntent === intent) this.pairingIntent = undefined;
      release();
    }
  }

  connect(options?: { displayName?: string }): CloudRemoteStatus {
    if (this.pairingOperations.busy) throw new Error("Wait for the pairing operation to finish before connecting");
    if (this.pairingWait) throw new Error("Wait for WeChat pairing confirmation or cancel pairing");
    let trimmedDisplayName: string | undefined;
    if (options?.displayName !== undefined) {
      if (typeof options.displayName !== "string") {
        throw new Error("Invalid desktop display name");
      }
      trimmedDisplayName = options.displayName.trim();
      if (trimmedDisplayName.length < 1 || trimmedDisplayName.length > 120) {
        throw new Error("Invalid desktop display name");
      }
    }
    if (this.service?.enabled) return this.status();
    const endpoint = this.dependencies.getSetting(ENDPOINT_SETTING);
    const credentials = this.dependencies.credentialStore.load();
    if (!endpoint || !credentials) throw new Error("Start pairing on this desktop first");
    const url = validateRelayEndpoint(endpoint);
    if (url.pathname !== "/v1/ws/host" || url.search || url.hash) {
      throw new Error("Cloud relay endpoint must be the host WebSocket route");
    }
    if (!this.dependencies.storage.isEncryptionAvailable()) throw new Error("OS credential encryption is unavailable");
    decryptPrivateKey(this.dependencies.storage, credentials);
    if (trimmedDisplayName !== undefined) {
      this.dependencies.setSetting(DISPLAY_NAME_SETTING, trimmedDisplayName);
    }
    const { service, enable } = this.createPairedConnection(credentials);
    this.service = service;
    let confirmed = false;
    try {
      enable(endpoint, next => {
        if (this.service !== service) return;
        if (next.state === "online" && !confirmed) {
          if (!this.saveEnablement()) {
            this.stopConnection();
            return;
          }
          confirmed = true;
          this.pendingPairing = undefined;
        }
        this.setLocalStatus(next.state, next.detail, next.errorCode, next.recovery);
        if (next.state === "online") {
          this.refreshOwnerProfile(true);
        }
      });
    } catch (error) {
      this.stopConnection();
      throw error;
    }
    return this.status();
  }

  private createPairedConnection(credentials: HostCredentialRecord) {
    let online = false;
    const service = this.dependencies.createService({
      hostId: credentials.hostId,
      status: () => {
        const displayName = this.readEffectiveDisplayName();
        return {
          hostId: credentials.hostId,
          ...(displayName ? { displayName } : {}),
          online,
          appVersion: APP_VERSION,
          protocolVersion: 1,
          remoteEnabled: true,
          activeRunCount: (() => { try { return remoteTurnCoordinator.activeRuns().length; } catch { return 0; } })(),
          pendingDecisionCount: (() => { try { return remoteTurnCoordinator.pendingDecisions().length; } catch { return 0; } })(),
          activeTerminalCount: 0
        };
      }
    });
    return {
      service,
      enable: (endpoint: string, onStatus: (status: RelayClientStatus) => void) => {
        service.enablePaired(credentials, this.dependencies.storage, {
          endpoint,
          onStatus: next => {
            online = next.state === "online";
            onStatus(next);
          }
        });
      }
    };
  }

  private waitForPairing(endpoint: string, credentials: HostCredentialRecord, expiresAt: number): void {
    const now = this.dependencies.now();
    const wait: PairingWait = { endpoint, credentials, expiresAt: Math.min(expiresAt, now + PAIRING_TTL_MS) };
    this.pairingWait = wait;
    wait.clearExpiry = this.dependencies.schedule(() => {
      if (this.pairingWait !== wait) return;
      this.stopPairingWait();
      if (visiblePendingPairingId(this.pendingPairing, this.dependencies.now())) {
        this.setLocalStatus("disconnected");
      }
    }, Math.max(0, wait.expiresAt - now));
    this.schedulePairingAttempt(wait);
  }

  private schedulePairingAttempt(wait: PairingWait): void {
    if (this.dependencies.now() + PAIRING_CONNECT_INTERVAL_MS >= wait.expiresAt) return;
    wait.clearRetry = this.dependencies.schedule(() => {
      wait.clearRetry = undefined;
      if (this.pairingWait !== wait || this.dependencies.now() >= wait.expiresAt) return;
      try {
        const { service, enable } = this.createPairedConnection(wait.credentials);
        wait.service = service;
        const attemptExpiresAt = this.dependencies.now() + PAIRING_ATTEMPT_TIMEOUT_MS;
        // Bound both the WSS upgrade and authentication, including a socket
        // that never emits a status. The regular client has a longer timeout.
        wait.clearAttempt = this.dependencies.schedule(
          () => this.retryPairingAttempt(wait, service),
          PAIRING_ATTEMPT_TIMEOUT_MS
        );
        enable(wait.endpoint, next => this.handlePairingStatus(wait, service, attemptExpiresAt, next));
      } catch {
        if (this.pairingWait === wait) {
          this.stopPairingWait();
          this.setLocalStatus("auth_failed", "Could not open a signed pairing connection", undefined, "re_pair");
        }
      }
    }, PAIRING_CONNECT_INTERVAL_MS);
  }

  private handlePairingStatus(
    wait: PairingWait,
    service: RemoteServicePort,
    attemptExpiresAt: number,
    next: RelayClientStatus
  ): void {
    if (this.service === service) {
      this.setLocalStatus(next.state, next.detail, next.errorCode, next.recovery);
      return;
    }
    if (this.pairingWait !== wait || wait.service !== service) return;
    const now = this.dependencies.now();
    if (now >= wait.expiresAt) {
      this.stopPairingWait();
      return;
    }
    if (now >= attemptExpiresAt) {
      this.retryPairingAttempt(wait, service);
      return;
    }

    if (next.state === "online") {
      if (!this.saveEnablement()) {
        this.stopPairingWait();
        return;
      }
      this.pendingPairing = undefined;
      this.service = service;
      wait.service = undefined;
      this.stopPairingWait();
      this.setLocalStatus(next.state, next.detail, next.errorCode, next.recovery);
      this.refreshOwnerProfile(true);
    } else if (next.state === "backoff" || (next.state === "unpaired" && next.errorCode === "unauthorized")) {
      this.retryPairingAttempt(wait, service);
    } else if (next.state === "revoked" || next.state === "protocol_incompatible" || next.state === "auth_failed" || next.state === "unpaired") {
      this.stopPairingWait();
      this.setLocalStatus(next.state, next.detail, next.errorCode, next.recovery);
    }
  }

  private retryPairingAttempt(wait: PairingWait, service: RemoteServicePort): void {
    if (this.pairingWait !== wait || wait.service !== service) return;
    wait.clearAttempt?.();
    wait.clearAttempt = undefined;
    wait.service = undefined;
    service.disable();
    this.schedulePairingAttempt(wait);
  }

  private saveEnablement(): boolean {
    try {
      this.dependencies.setSetting(ENABLED_SETTING, "1");
      return true;
    } catch {
      this.setLocalStatus("auth_failed", "Could not save cloud remote enablement", undefined, "re_pair");
      return false;
    }
  }

  private stopPairingWait(): void {
    const wait = this.pairingWait;
    this.pairingWait = undefined;
    wait?.clearRetry?.();
    wait?.clearExpiry?.();
    wait?.clearAttempt?.();
    wait?.service?.disable();
  }

  private stopConnection(): void {
    const service = this.service;
    this.service = undefined;
    service?.disable();
    this.syncSleepBlocker();
  }

  disconnect(): CloudRemoteStatus {
    this.pairingIntent = undefined;
    this.stopPairingWait();
    this.stopConnection();
    this.setLocalStatus("disabled");
    this.dependencies.setSetting(ENABLED_SETTING, "0");
    return this.status();
  }

  /**
   * Drops only local access to the safeStorage-encrypted key. It closes the
   * local WSS session but does not assert or perform Relay host revocation.
   */
  clearLocalCredentials(): LocalCredentialClearResult {
    if (this.pairingOperations.busy) throw new Error("Wait for the pairing operation to finish before clearing local credentials");
    this.disconnect();
    this.pendingPairing = undefined;
    this.dependencies.credentialStore.clear();
    this.clearCachedOwnerProfile();
    this.setLocalStatus("disabled");
    return {
      localCredentialsCleared: true,
      relayBinding: "unknown",
      status: this.status()
    };
  }

  restore(): void {
    if (this.dependencies.getSetting(ENABLED_SETTING) !== "1") return;
    try {
      this.connect();
    } catch {
      this.disconnect();
    }
  }

  /**
   * A system resume invalidates sockets that outlived the suspend, and a backoff timer
   * may have been frozen with the process, so the paired connection reconnects at once
   * instead of waiting out a heartbeat deadline. Pairing attempts keep their own service
   * and are left alone: the local user is at the desk for those.
   */
  handleSystemResume(): void {
    if (this.service?.enabled !== true || TERMINAL_STATES.has(this.state)) return;
    this.service.reconnectNow();
  }

  shutdown(): void {
    this.pairingIntent = undefined;
    this.stopPairingWait();
    this.stopConnection();
    this.setLocalStatus("stopped");
  }

  /** Unguarded: `status()` must surface a broken store. Every successful read refreshes the remembered value. */
  private preventSleepEnabled(): boolean {
    const enabled = this.dependencies.getSetting(PREVENT_SLEEP_SETTING) !== "0";
    this.preventSleepPreference = enabled;
    return enabled;
  }

  /**
   * Holds one `prevent-app-suspension` assertion exactly while the paired connection
   * is enabled and has not failed closed, so the host stays reachable from the phone
   * once the user walks away. `connecting`, `authenticating` and `backoff` all count
   * as active: releasing during a network blip would let the machine sleep before the
   * Relay connection returns. Terminal states release it because nothing will reconnect
   * there without a local user action.
   *
   * Whether to release is decided from in-memory state only. The settings store is
   * consulted after the connection is known to be active, so a failing read can never
   * keep the desktop awake after a disconnect or a fail-closed state.
   */
  private syncSleepBlocker(): void {
    if (this.service?.enabled !== true || TERMINAL_STATES.has(this.state)) {
      this.sleepBlocker.releaseNow();
      return;
    }
    this.sleepBlocker.sync(this.readPreventSleepPreference());
  }

  /**
   * A failed read falls back to the last preference that was actually read or written,
   * so a transient store failure during a reconnect can neither drop the assertion nor
   * override an explicit opt-out. Only a process that has never obtained the preference
   * uses the default (enabled).
   */
  private readPreventSleepPreference(): boolean {
    try {
      return this.preventSleepEnabled();
    } catch {
      return this.preventSleepPreference ?? true;
    }
  }

  private readSavedDisplayName(): string {
    try {
      const value = this.dependencies.getSetting(DISPLAY_NAME_SETTING)?.trim() ?? "";
      return value.length >= 1 && value.length <= 120 ? value : "";
    } catch {
      return "";
    }
  }

  private readDefaultDisplayName(): string {
    try {
      return resolveDefaultDisplayName(this.dependencies.defaultDisplayName());
    } catch {
      return DEFAULT_DESKTOP_DISPLAY_NAME;
    }
  }

  private readEffectiveDisplayName(): string {
    return this.readSavedDisplayName() || this.readDefaultDisplayName();
  }

  private readCachedOwnerProfile(): CloudRemoteOwnerProfile | null {
    try {
      const raw = this.dependencies.getSetting(OWNER_PROFILE_SETTING);
      if (!raw) {
        this.ownerProfileCache = null;
        return null;
      }
      const parsed = parseOwnerProfileResponse({ profile: JSON.parse(raw) as unknown });
      if (!parsed.ok) {
        this.ownerProfileCache = null;
        return null;
      }
      this.ownerProfileCache = parsed.value.profile;
      return this.ownerProfileCache;
    } catch {
      return this.ownerProfileCache ?? null;
    }
  }

  private writeCachedOwnerProfile(profile: CloudRemoteOwnerProfile | null, uid: string): void {
    this.ownerProfileCache = profile;
    try {
      this.dependencies.setSetting(OWNER_UID_SETTING, uid);
      this.dependencies.setSetting(OWNER_PROFILE_SETTING, profile ? JSON.stringify(profile) : "");
    } catch {
      /* best-effort local cache */
    }
  }

  private clearCachedOwnerProfile(): void {
    this.ownerProfileFetchToken = undefined;
    this.ownerProfileCache = null;
    this.ownerProfileLastFetchAt = 0;
    try {
      this.dependencies.setSetting(OWNER_UID_SETTING, "");
      this.dependencies.setSetting(OWNER_PROFILE_SETTING, "");
    } catch {
      /* best-effort local cache */
    }
  }

  private refreshOwnerProfile(force: boolean): void {
    if (this.service?.enabled !== true || this.state !== "online") return;
    if (this.ownerProfileFetchToken !== undefined) return;
    const now = this.dependencies.now();
    if (!force && this.ownerProfileLastFetchAt > 0 && now - this.ownerProfileLastFetchAt < OWNER_PROFILE_REFRESH_INTERVAL_MS) {
      return;
    }
    const credentials = this.dependencies.credentialStore.load();
    let endpoint: string | null = null;
    try {
      endpoint = this.dependencies.getSetting(ENDPOINT_SETTING);
    } catch {
      return;
    }
    if (!credentials || !endpoint) return;

    let url: URL;
    let body: ReturnType<typeof signHostOwnerProfileRequest>;
    try {
      url = hostOwnerProfileUrl(endpoint);
      body = signHostOwnerProfileRequest(this.dependencies.storage, credentials, { now });
    } catch {
      return;
    }

    this.ownerProfileLastFetchAt = now;
    const fetchToken = Symbol("ownerProfileFetch");
    this.ownerProfileFetchToken = fetchToken;
    void (async () => {
      try {
        let uid = "";
        const raw = await this.dependencies.postOwnerProfile(url, body, value => { uid = value; });
        if (this.ownerProfileFetchToken !== fetchToken) return;
        const parsed = parseOwnerProfileResponse(raw);
        if (!parsed.ok) return;
        const currentCreds = this.dependencies.credentialStore.load();
        if (!currentCreds || currentCreds.hostId !== credentials.hostId || this.state === "revoked" || this.state === "unpaired") {
          return;
        }
        this.writeCachedOwnerProfile(parsed.value.profile, uid);
      } catch {
        /* transient owner-profile fetch failures never disturb the active relay connection */
      } finally {
        if (this.ownerProfileFetchToken === fetchToken) {
          this.ownerProfileFetchToken = undefined;
        }
      }
    })();
  }

  private setLocalStatus(
    state: RelayClientState,
    detail?: string,
    errorCode?: RemoteErrorCode,
    recovery: CloudRecoveryAction = "none"
  ): void {
    this.state = state;
    this.detail = detail;
    this.errorCode = errorCode;
    this.recovery = recovery;
    if (state === "revoked" || state === "unpaired") {
      this.clearCachedOwnerProfile();
    }
    this.syncSleepBlocker();
  }
}

function isPairingConflict(error: unknown): error is RemotePairingError {
  return error instanceof RemotePairingError && error.code === "conflict";
}

function getSafeStorage(): SafeStoragePort {
  const storage = electronModule()?.safeStorage;
  if (!storage) throw new Error("Electron safeStorage is unavailable");
  return storage;
}
