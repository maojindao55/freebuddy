import type { AttachmentTransferParams, AttachmentTransferResult } from "@freebuddy/protocol/remote";
import { RelayClient, validateRelayEndpoint, type RelayClientOptions } from "./relayClient.js";
import { createReadonlyRemoteHost } from "./readonlyHost.js";
import { remoteAttachmentService, type RemoteAttachmentService } from "./attachmentService.js";
import { createHostChallengeResponder, type HostCredentialRecord, type SafeStoragePort } from "./credentials.js";
import type { HostStatusSource, SnapshotRuntimeState } from "./snapshotService.js";
import type { DevConversationSendHandler } from "./devConversationSend.js";
import { createTurnWriteDispatcher, type TurnWriteDispatcher } from "./turnWriteDispatcher.js";
import { remoteTurnCoordinator } from "./turnCoordinator.js";

export type PairedReadOnlyRelayOptions = Omit<
  RelayClientOptions,
  "enabled" | "development" | "trustedHostId" | "onChallenge" | "onFrame"
>;

export type DevelopmentReadOnlyRelayOptions = Omit<
  RelayClientOptions,
  "enabled" | "onFrame" | "trustedHostId" | "onChallenge"
> & { development: { enabled: true; hostToken: string; hostId: string } };

/** Main-process-only, explicit local enablement point. It starts disabled. */
export class ReadOnlyRemoteService {
  private relay: RelayClient | undefined;
  private detachEvents: (() => void) | undefined;
  constructor(private readonly input: {
    hostId: string;
    status: () => HostStatusSource;
    allowEmptyDatabaseReadOnly?: boolean;
    /** Explicit receipt of the local-only, non-packaged D4/D6 startup gate. */
    isPackaged?: boolean;
    allowDevConversationSend?: boolean;
    runtimeState?: SnapshotRuntimeState;
    attachmentService?: RemoteAttachmentService;
  }) {}
  get enabled(): boolean { return !!this.relay; }
  enable(options: Omit<RelayClientOptions, "enabled" | "onFrame">): void {
    this.start(options);
  }
  /** DEV-only constructor for the single v1 conversation.send slice. */
  enableDevelopment(options: DevelopmentReadOnlyRelayOptions, send: DevConversationSendHandler): void {
    this.validateDevelopmentOptions(options);
    this.start(options, { devConversationSend: send });
  }
  /** DEV-only constructor wired to the full M5 turn write dispatcher. */
  enableDevelopmentWrites(options: DevelopmentReadOnlyRelayOptions, writeDispatcher: TurnWriteDispatcher): void {
    this.validateDevelopmentOptions(options);
    this.start(options, { writeDispatcher });
  }
  private validateDevelopmentOptions(options: DevelopmentReadOnlyRelayOptions): void {
    if (this.input.isPackaged !== false || this.input.allowDevConversationSend !== true ||
        options.development?.enabled !== true || options.development.hostId !== this.input.hostId) {
      throw new Error("Development remote authentication is unavailable");
    }
    validateRelayEndpoint(options.endpoint, true);
  }
  /**
   * Production-only connection constructor. It binds the WSS challenge to the
   * safeStorage-protected local key and never accepts a DEV bearer-token path.
   */
  enablePaired(
    credentials: HostCredentialRecord,
    storage: SafeStoragePort,
    options: PairedReadOnlyRelayOptions,
    writeDispatcher?: TurnWriteDispatcher | null
  ): void {
    if (credentials.hostId !== this.input.hostId) {
      throw new Error("Remote credential host identity does not match the read-only host");
    }
    const unsafe = options as Record<string, unknown>;
    if ("development" in unsafe || "trustedHostId" in unsafe || "onChallenge" in unsafe || "onFrame" in unsafe) {
      throw new Error("Paired remote service does not accept caller-controlled authentication options");
    }
    const resolvedWriteDispatcher = writeDispatcher === undefined
      ? createTurnWriteDispatcher({
          hostId: credentials.hostId,
          authenticatedAdminId: `paired-admin:${credentials.hostId}`,
          coordinator: remoteTurnCoordinator
        })
      : writeDispatcher ?? undefined;
    const runtimeState = this.input.runtimeState ?? {
      activeRuns: () => remoteTurnCoordinator.activeRuns(),
      pendingDecisions: () => remoteTurnCoordinator.pendingDecisions()
    };
    this.start({
      ...options,
      trustedHostId: credentials.hostId,
      onChallenge: createHostChallengeResponder(storage, credentials)
    }, { writeDispatcher: resolvedWriteDispatcher, runtimeState, announceHostStatusOnOnline: true });
  }
  disable(): void { this.detachEvents?.(); this.detachEvents = undefined; this.relay?.stop(); this.relay = undefined; }
  /** Replaces a socket that did not survive a system suspend instead of waiting for the heartbeat. */
  reconnectNow(): void { this.relay?.reconnectNow(); }

  private start(
    options: Omit<RelayClientOptions, "enabled" | "onFrame">,
    handlers?: {
      devConversationSend?: DevConversationSendHandler;
      writeDispatcher?: TurnWriteDispatcher;
      runtimeState?: SnapshotRuntimeState;
      announceHostStatusOnOnline?: boolean;
      attachmentTransfer?: (params: AttachmentTransferParams) => Promise<AttachmentTransferResult>;
    }
  ): void {
    if (this.relay) return;
    const attachmentService = this.input.attachmentService ?? remoteAttachmentService;
    const host = createReadonlyRemoteHost({
      hostId: this.input.hostId,
      status: this.input.status,
      allowEmptyDatabaseReadOnly: this.input.allowEmptyDatabaseReadOnly,
      devConversationSend: handlers?.devConversationSend,
      writeDispatcher: handlers?.writeDispatcher,
      runtimeState: handlers?.runtimeState ?? this.input.runtimeState,
      attachmentService,
      attachmentTransfer: handlers?.attachmentTransfer ?? (params =>
        attachmentService.executeAttachmentTransfer({
          relayEndpoint: options.endpoint,
          development: Boolean(options.development?.enabled),
          params,
          rehydrate: () => host.snapshots.rehydrateAttachments()
        }))
    });
    let relay: RelayClient;
    relay = new RelayClient({
      ...options,
      enabled: true,
      onStatus: next => {
        options.onStatus?.(next);
        if (handlers?.announceHostStatusOnOnline && next.state === "online") {
          try {
            const statusData = host.snapshots.hostStatus() as unknown as Record<string, unknown>;
            for (const frame of host.ring.publish({ name: "host.status.changed", data: statusData })) {
              relay.send(frame);
            }
          } catch {
            /* best-effort host status sync on connect */
          }
        }
      },
      onFrame: frame => host.onFrame(frame, relay)
    });
    this.relay = relay;
    this.detachEvents = host.attachEvents(relay);
    relay.start();
  }
}
