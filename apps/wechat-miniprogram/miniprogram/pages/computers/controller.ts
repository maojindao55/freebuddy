import type { ResolvedEnvironment } from "../../config/runtimeConfig";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { WechatApi } from "../../platform/wechatApi";
import type { OwnedHostsResponse } from "../../protocol/index";
import type { AdminConnection } from "../../services/adminConnection";
import type { AuthSession } from "../../services/authSession";
import type { DevConnectController } from "../../services/devConnect";
import { createHostControl, type HostControlView } from "../../services/hostControl";
import type { HostRevokeClient } from "../../services/hostRevokeClient";
import type { PairingOutcome } from "../../services/pairingClient";

export interface ComputersPageData extends HostControlView {
  readonly computerCount: number;
  readonly manageComputersMode: boolean;
}

export interface ComputersControllerOptions {
  readonly connection: AdminConnection;
  readonly dev: DevConnectController;
  readonly auth: AuthSession;
  readonly runtime: PageRuntime;
  readonly environmentName: string;
  readonly api: Pick<WechatApi, "request">;
  readonly environment: ResolvedEnvironment;
  /** Test seam; production always builds the client from the environment table. */
  readonly revokeClient?: HostRevokeClient;
  readonly listComputers?: () => Promise<PairingOutcome<OwnedHostsResponse>>;
  readonly setData: (data: ComputersPageData) => void;
}

export interface ComputersController {
  start(): void;
  stop(): void;
  render(): void;
  refresh(): void;
  reconnect(): void;
  reloadComputers(): void;
  toggleManageComputers(): void;
  openPairing(): void;
  selectComputer(hostId: unknown): boolean;
  deleteComputer(hostId: unknown): Promise<void>;
}

export function createComputersController(options: ComputersControllerOptions): ComputersController {
  let latestHostView: HostControlView | null = null;
  let started = false;
  let manageComputersMode = false;

  function emit(): void {
    if (!started || !latestHostView) return;
    const hostView = latestHostView;
    const canManageComputers = hostView.computers.length > 0 || hostView.canRevokeHost;
    if (manageComputersMode && !canManageComputers) {
      manageComputersMode = false;
    }
    options.setData({
      ...hostView,
      computerCount: hostView.computers.length,
      manageComputersMode
    });
  }

  const hostControl = createHostControl({
    connection: options.connection,
    dev: options.dev,
    auth: options.auth,
    runtime: options.runtime,
    environmentName: options.environmentName,
    api: options.api,
    environment: options.environment,
    ...(options.revokeClient ? { revokeClient: options.revokeClient } : {}),
    ...(options.listComputers ? { listComputers: options.listComputers } : {}),
    onChange() {
      latestHostView = hostControl.buildView();
      emit();
    }
  });

  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      manageComputersMode = false;
      hostControl.start();
    },

    stop() {
      started = false;
      manageComputersMode = false;
      hostControl.stop();
    },

    render() {
      if (!started) {
        return;
      }
      latestHostView = hostControl.buildView();
      emit();
    },

    refresh: () => hostControl.refresh(),

    reconnect: () => hostControl.reconnect(),

    reloadComputers: () => hostControl.reloadComputers(),

    toggleManageComputers() {
      const hostView = latestHostView ?? hostControl.buildView();
      const canManage = hostView.computers.length > 0 || hostView.canRevokeHost;
      const next = canManage ? !manageComputersMode : false;
      if (next === manageComputersMode) return;
      manageComputersMode = next;
      emit();
    },

    openPairing: () => hostControl.openPairing(),

    selectComputer(hostId) {
      if (manageComputersMode) return false;
      return hostControl.selectComputer(hostId);
    },

    async deleteComputer(hostId) {
      if (typeof hostId === "string" && hostId.length > 0) {
        await hostControl.revokeHost(hostId);
      }
    }
  };
}
