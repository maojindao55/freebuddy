import { APP_VERSION } from "../app-meta.js";
import { electronModule } from "../shared/electronModule.js";
import { createHostCredentials, SettingsCredentialStore, type HostCredentialRecord, type HostCredentialStore } from "./credentials.js";
import { ReadOnlyRemoteService, type DevelopmentReadOnlyRelayOptions } from "./readOnlyService.js";
import { validateRelayEndpoint } from "./relayClient.js";
import { createTurnWriteDispatcher } from "./turnWriteDispatcher.js";
import { remoteTurnCoordinator } from "./turnCoordinator.js";
import { applyOwnerBackfill } from "../cli/ownerBackfill.js";
import { ensureOwnerUser, getOwnerUser, listUsers, type RemoteUser } from "../cli/users.js";

export { SettingsCredentialStore };
export const DEV_DESKTOP_REMOTE_HOST_ID = "host_dev_desktop";
export const DEV_DESKTOP_REMOTE_ENDPOINT = "ws://127.0.0.1:29082/v1/ws/host";
export const DEV_REMOTE_CAPABILITY_APP_VERSION = "0.11.15";

function parseSemverTriplet(version: string): [number, number, number] | null {
  const trimmed = version.trim().replace(/^v/, "");
  const core = trimmed.split("+", 1)[0] ?? "";
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const parsed = Number(part);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
    numbers.push(parsed);
  }
  return [numbers[0], numbers[1], numbers[2]];
}

function compareSemverTriplets(left: [number, number, number], right: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

/**
 * Resolves the `HostStatus.appVersion` advertised by local development remote hosts.
 * Explicit `FB_APP_VERSION` overrides win (allowing downgrade tests); otherwise
 * development builds advertise at least `DEV_REMOTE_CAPABILITY_APP_VERSION` so
 * Relay method gates match the current source tree even before `package.json` bumps.
 */
export function resolveDevRemoteAppVersion(
  explicitOverride?: string,
  packageVersion: string = APP_VERSION
): string {
  const trimmedOverride = explicitOverride?.trim();
  if (trimmedOverride) return trimmedOverride;

  const pkgTriplet = parseSemverTriplet(packageVersion);
  const minTriplet = parseSemverTriplet(DEV_REMOTE_CAPABILITY_APP_VERSION);
  if (!pkgTriplet || !minTriplet) return DEV_REMOTE_CAPABILITY_APP_VERSION;
  return compareSemverTriplets(pkgTriplet, minTriplet) >= 0
    ? packageVersion.trim()
    : DEV_REMOTE_CAPABILITY_APP_VERSION;
}

/**
 * Explicit local-only D4 entry point. It is intentionally enabled only by
 * FB_REMOTE_READONLY_DEV=1, with a literal-loopback endpoint and an ephemeral
 * token supplied by the developer's process environment. D7 owns persistent
 * settings, pairing, and production enablement.
 */
export interface ReadOnlyRemoteDevelopmentOptions {
  isPackaged: boolean;
  configuration?: ReadOnlyRemoteDevelopmentConfiguration;
}

export function isDevDesktopRemoteEnabled(input: {
  isPackaged: boolean;
  isDev: boolean;
  desktopFlag: string | undefined;
  readOnlyFlag: string | undefined;
  hostToken: string | undefined;
}): boolean {
  return !input.isPackaged && input.isDev && input.desktopFlag === "1" &&
    input.readOnlyFlag !== "1" && Boolean(input.hostToken);
}

export function isCloudRemoteSettingsAvailable(devDesktopRemoteEnabled: boolean): boolean {
  return !devDesktopRemoteEnabled;
}

export function isCloudRemoteActionAllowed(input: {
  devDesktopRemoteEnabled: boolean;
  appShutdownStarted: boolean;
}): boolean {
  return isCloudRemoteSettingsAvailable(input.devDesktopRemoteEnabled) && !input.appShutdownStarted;
}

export interface DevDesktopRemoteConfiguration {
  readonly hostToken: string;
}
const capturedDevDesktopRemoteConfigurations = new WeakSet<object>();
export interface ReadOnlyRemoteDevelopmentConfiguration {
  readonly endpoint: string;
  readonly hostToken: string;
  readonly hostId: string;
  readonly allowDevConversationSend: boolean;
}
const capturedReadOnlyRemoteConfigurations = new WeakSet<object>();
const capturedDevAppVersions = new WeakMap<object, string | undefined>();

export interface RemoteDevelopmentStartupConfiguration {
  readonly devDesktopRequested: boolean;
  readonly readOnlyRequested: boolean;
  readonly devDesktop?: DevDesktopRemoteConfiguration;
  readonly readOnly?: ReadOnlyRemoteDevelopmentConfiguration;
}

/**
 * Returns the `HostStatus.appVersion` captured for a dev startup configuration,
 * immune to later `process.env.FB_APP_VERSION` overwrites in `main.ts`.
 */
export function getCapturedDevRemoteAppVersion(
  configuration: DevDesktopRemoteConfiguration | ReadOnlyRemoteDevelopmentConfiguration,
  packageVersion: string = APP_VERSION
): string {
  const explicitOverride = capturedDevAppVersions.has(configuration)
    ? capturedDevAppVersions.get(configuration)
    : process.env.FB_APP_VERSION;
  return resolveDevRemoteAppVersion(explicitOverride, packageVersion);
}

/** Capture one validated startup configuration before login-shell env merging. */
export function captureDevDesktopRemoteConfiguration(input: {
  isPackaged: boolean;
  isDev: boolean;
  desktopFlag: string | undefined;
  readOnlyFlag: string | undefined;
  hostToken: string | undefined;
}): DevDesktopRemoteConfiguration | undefined {
  if (!isDevDesktopRemoteEnabled(input) || !input.hostToken) return undefined;
  const configuration = Object.freeze({ hostToken: input.hostToken });
  capturedDevDesktopRemoteConfigurations.add(configuration);
  return configuration;
}

export function captureRemoteDevelopmentStartupConfiguration(input: {
  isPackaged: boolean;
  isDev: boolean;
  environment: Record<string, string | undefined>;
}): RemoteDevelopmentStartupConfiguration {
  const environment = input.environment;
  const devDesktopRequested = environment.FB_REMOTE_DEV_DESKTOP === "1";
  const readOnlyRequested = environment.FB_REMOTE_READONLY_DEV === "1";
  const explicitAppVersion = environment.FB_APP_VERSION?.trim() || undefined;
  const startupValues = {
    desktopFlag: environment.FB_REMOTE_DEV_DESKTOP,
    readOnlyFlag: environment.FB_REMOTE_READONLY_DEV,
    sendFlag: environment.FB_REMOTE_SEND_DEV,
    endpoint: environment.FB_REMOTE_DEV_ENDPOINT,
    hostToken: environment.FB_REMOTE_DEV_HOST_TOKEN,
    hostId: environment.FB_REMOTE_DEV_HOST_ID
  };
  const devDesktop = captureDevDesktopRemoteConfiguration({
    isPackaged: input.isPackaged,
    isDev: input.isDev,
    desktopFlag: startupValues.desktopFlag,
    readOnlyFlag: startupValues.readOnlyFlag,
    hostToken: startupValues.hostToken
  });
  if (devDesktop) capturedDevAppVersions.set(devDesktop, explicitAppVersion);
  const readOnly = devDesktopRequested
    ? undefined
    : captureReadOnlyRemoteConfiguration({
      isPackaged: input.isPackaged,
      readOnlyFlag: startupValues.readOnlyFlag,
      sendFlag: startupValues.sendFlag,
      endpoint: startupValues.endpoint,
      hostToken: startupValues.hostToken,
      hostId: startupValues.hostId
      });
  if (readOnly) capturedDevAppVersions.set(readOnly, explicitAppVersion);

  // This is a local DEV-only bearer token. No renderer or Agent child needs it.
  delete environment.FB_REMOTE_DEV_HOST_TOKEN;
  return Object.freeze({
    devDesktopRequested,
    readOnlyRequested,
    ...(devDesktop ? { devDesktop } : {}),
    ...(readOnly ? { readOnly } : {})
  });
}

export function shouldMergeLoginShellVariable(name: string): boolean {
  return name !== "FB_REMOTE_DEV_HOST_TOKEN" &&
    name !== "FB_ACCOUNT_DEV_ORIGIN" &&
    name !== "FB_ACCOUNT_DEV_CONFIRM_SECRET";
}

function captureReadOnlyRemoteConfiguration(input: {
  isPackaged: boolean;
  readOnlyFlag: string | undefined;
  sendFlag: string | undefined;
  endpoint: string | undefined;
  hostToken: string | undefined;
  hostId: string | undefined;
}): ReadOnlyRemoteDevelopmentConfiguration | undefined {
  if (input.isPackaged || input.readOnlyFlag !== "1" || !input.endpoint || !input.hostToken || !input.hostId) {
    return undefined;
  }
  try {
    validateRelayEndpoint(input.endpoint, true);
  } catch {
    return undefined;
  }
  const configuration = Object.freeze({
    endpoint: input.endpoint,
    hostToken: input.hostToken,
    hostId: input.hostId,
    allowDevConversationSend: isDevConversationSendEnabled({
      isPackaged: input.isPackaged,
      readOnlyFlag: input.readOnlyFlag,
      sendFlag: input.sendFlag,
      endpoint: input.endpoint
    })
  });
  capturedReadOnlyRemoteConfigurations.add(configuration);
  return configuration;
}

/**
 * The explicit local DEV desktop path may adopt legacy rows with no owner. It
 * never replaces an existing owner and will not invent one beside other users.
 * The generated password is intentionally discarded and never logged.
 */
export function prepareDevDesktopRemoteOwner(enabled: boolean): RemoteUser | undefined {
  if (!enabled) return undefined;
  let owner = getOwnerUser();
  if (!owner) {
    if (listUsers().length > 0) return undefined;
    owner = ensureOwnerUser().user;
  }
  if (!owner.isOwner) return undefined;
  applyOwnerBackfill(owner.id);
  return owner;
}

export function isDevConversationSendEnabled(input: {
  isPackaged: boolean;
  readOnlyFlag: string | undefined;
  sendFlag: string | undefined;
  endpoint: string | undefined;
}): boolean {
  if (input.isPackaged || input.readOnlyFlag !== "1" || input.sendFlag !== "1" || !input.endpoint) return false;
  try {
    validateRelayEndpoint(input.endpoint, true);
    return true;
  } catch { return false; }
}

export function startReadOnlyRemoteDevelopment(options: ReadOnlyRemoteDevelopmentOptions = { isPackaged: true }): ReadOnlyRemoteService | undefined {
  const configuration = options.configuration;
  if (options.isPackaged || !configuration || !capturedReadOnlyRemoteConfigurations.has(configuration)) return undefined;

  const storage = electronModule()?.safeStorage;
  if (!storage) return undefined;
  const credentials = createHostCredentials(storage, new SettingsCredentialStore(), { hostId: configuration.hostId });
  // The dev Relay binds host identity from this explicit local value. Do not
  // reuse production credentials across a mismatched dev relay identity.
  if (credentials.hostId !== configuration.hostId) return undefined;

  let relayState = false;
  const appVersion = getCapturedDevRemoteAppVersion(configuration);
  const service = new ReadOnlyRemoteService({
    hostId: credentials.hostId,
    allowEmptyDatabaseReadOnly: true,
    isPackaged: options.isPackaged,
    allowDevConversationSend: configuration.allowDevConversationSend,
    runtimeState: {
      activeRuns: () => remoteTurnCoordinator.activeRuns(),
      pendingDecisions: () => remoteTurnCoordinator.pendingDecisions()
    },
    status: () => ({
      hostId: credentials.hostId, online: relayState, appVersion,
      protocolVersion: 1, remoteEnabled: true,
      activeRunCount: remoteTurnCoordinator.activeRuns().length,
      pendingDecisionCount: remoteTurnCoordinator.pendingDecisions().length,
      activeTerminalCount: 0
    })
  });
  const relayOptions: DevelopmentReadOnlyRelayOptions = {
    endpoint: configuration.endpoint,
    development: { enabled: true, hostToken: configuration.hostToken, hostId: credentials.hostId },
    onStatus: status => { relayState = status.state === "online"; }
  };
  if (configuration.allowDevConversationSend) {
    const writeDispatcher = createTurnWriteDispatcher({
      hostId: credentials.hostId,
      authenticatedAdminId: "remote-dev-single-admin-v1",
      coordinator: remoteTurnCoordinator
    });
    service.enableDevelopmentWrites(relayOptions, writeDispatcher);
  } else {
    service.enable(relayOptions);
  }
  // RelayClient captured the one-use token for reconnects. Keep it out of CLI
  // child environments; the isolated host profile and Relay session remain.
  delete process.env.FB_REMOTE_DEV_HOST_TOKEN;
  return service;
}

/**
 * Start the temporary host-token path for `npm run dev -- --mini-program`.
 * It is pinned to the local DEV Relay and a stable test host ID, and does not
 * inspect or mutate paired-host credentials.
 */
export function startDevDesktopRemoteDevelopment(options: {
  configuration: DevDesktopRemoteConfiguration | undefined;
  isShuttingDown?: () => boolean;
}): ReadOnlyRemoteService | undefined {
  const configuration = options.configuration;
  if (!configuration || !capturedDevDesktopRemoteConfigurations.has(configuration) || options.isShuttingDown?.()) {
    return undefined;
  }

  let relayState = false;
  const appVersion = getCapturedDevRemoteAppVersion(configuration);
  const service = new ReadOnlyRemoteService({
    hostId: DEV_DESKTOP_REMOTE_HOST_ID,
    allowEmptyDatabaseReadOnly: false,
    isPackaged: false,
    allowDevConversationSend: true,
    runtimeState: {
      activeRuns: () => remoteTurnCoordinator.activeRuns(),
      pendingDecisions: () => remoteTurnCoordinator.pendingDecisions()
    },
    status: () => ({
      hostId: DEV_DESKTOP_REMOTE_HOST_ID,
      online: relayState,
      appVersion,
      protocolVersion: 1,
      remoteEnabled: true,
      activeRunCount: remoteTurnCoordinator.activeRuns().length,
      pendingDecisionCount: remoteTurnCoordinator.pendingDecisions().length,
      activeTerminalCount: 0
    })
  });
  const relayOptions: DevelopmentReadOnlyRelayOptions = {
    endpoint: DEV_DESKTOP_REMOTE_ENDPOINT,
    development: { enabled: true, hostToken: configuration.hostToken, hostId: DEV_DESKTOP_REMOTE_HOST_ID },
    onStatus: status => { relayState = status.state === "online"; }
  };
  const writeDispatcher = createTurnWriteDispatcher({
    hostId: DEV_DESKTOP_REMOTE_HOST_ID,
    authenticatedAdminId: "remote-dev-single-admin-v1",
    coordinator: remoteTurnCoordinator
  });
  service.enableDevelopmentWrites(relayOptions, writeDispatcher);

  // RelayClient captured the temporary token for reconnects. Keep Agent child
  // processes from inheriting it through the main-process environment.
  delete process.env.FB_REMOTE_DEV_HOST_TOKEN;
  return service;
}
