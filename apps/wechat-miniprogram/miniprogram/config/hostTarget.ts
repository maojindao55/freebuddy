/**
 * Explicit host target configuration.
 *
 * `protocol/remote/v1` requires `hostId` on every `rpc.request` and on `rpc.response`,
 * `event`, `snapshot` and `resume`. The Relay offers **no** API to enumerate the hosts bound to
 * an administrator (there is no `/v1/hosts`), so the client cannot discover a host id and must not
 * invent a discovery endpoint.
 *
 * Until such an interface exists the operator types the host id explicitly for a DEV token, while
 * a WeChat login obtains it from the W4 one-time pairing claim (`PairingClaimResponse.hostId`).
 * Only non-secret `hostId` identifiers for an active WeChat administrator session may be
 * persisted (`HOST_TARGET_STORAGE_KEY`) so a mini program restart does not lose the paired host;
 * DEV sessions keep the target in memory only.
 */

import type { WechatApi } from "../platform/wechatApi";
import { parseHostRevokeRequest } from "../protocol/index";
import type { RemoteId } from "../protocol/remote.generated";

export type HostTargetSource = "none" | "explicit";

export interface HostTargetState {
  readonly hostId: RemoteId | null;
  readonly source: HostTargetSource;
}

export const HOST_TARGET_STORAGE_KEY = "freebuddy.remote.hostTarget.v1";

/** Server-side interfaces this client would need but that do not exist yet. */
export const MISSING_SERVER_INTERFACES: readonly string[] = [
  "GET /v1/hosts — Relay 未实现主机列表/发现接口，主机标识无法由服务端下发",
  "GET /v1/pairings — 只有一次性 claim，没有已配对主机列表接口"
];

export const HOST_TARGET_LIMITATION =
  "rpc.request 必须携带 hostId，但服务端没有主机发现接口：DEV 直连由操作员显式配置，" +
  "微信登录由 W4 配对 claim 的 hostId 写入，不臆造接口。";

export interface HostTargetStorage {
  read(): RemoteId | null;
  write(hostId: RemoteId): void;
  clear(): void;
}

export interface HostTargetRegistryOptions {
  readonly storage?: HostTargetStorage;
  /** Only persist/restore when the active auth mode permits it (WeChat admin sessions). */
  readonly shouldPersist?: () => boolean;
}

export interface HostTargetRegistry {
  setHostId(hostId: RemoteId | null): HostTargetState;
  getHostId(): RemoteId | null;
  getState(): HostTargetState;
  reset(): void;
}

/** Validates a persisted or incoming hostId using the frozen protocol `RemoteId` rule. */
export function sanitizeHostId(value: unknown): RemoteId | null {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = parseHostRevokeRequest({ hostId: value });
  return parsed.ok ? parsed.value.hostId : null;
}

export type HostTargetStorageApi = Pick<
  WechatApi,
  "getStorageSync" | "setStorageSync" | "removeStorageSync"
>;

export function createWechatHostTargetStorage(
  api: HostTargetStorageApi,
  key: string = HOST_TARGET_STORAGE_KEY
): HostTargetStorage {
  return {
    read() {
      try {
        return sanitizeHostId(api.getStorageSync(key));
      } catch {
        return null;
      }
    },
    write(hostId) {
      const clean = sanitizeHostId(hostId);
      if (clean === null) {
        return;
      }
      try {
        api.setStorageSync(key, clean);
      } catch {
        // Best-effort persistence: in-memory target selection still succeeds.
      }
    },
    clear() {
      try {
        api.removeStorageSync(key);
      } catch {
        // Best-effort cleanup.
      }
    }
  };
}

export function createHostTargetRegistry(
  options: HostTargetRegistryOptions = {}
): HostTargetRegistry {
  const storage = options.storage;
  const shouldPersist = options.shouldPersist ?? (() => true);
  const initialHostId = storage && shouldPersist() ? storage.read() : null;
  let state: HostTargetState =
    initialHostId !== null
      ? { hostId: initialHostId, source: "explicit" }
      : { hostId: null, source: "none" };

  return {
    setHostId(hostId) {
      if (typeof hostId !== "string" || hostId.length === 0) {
        state = { hostId: null, source: "none" };
        storage?.clear();
        return state;
      }
      state = { hostId, source: "explicit" };
      if (storage && shouldPersist()) {
        storage.write(hostId);
      }
      return state;
    },
    getHostId() {
      return state.hostId;
    },
    getState() {
      return state;
    },
    reset() {
      state = { hostId: null, source: "none" };
      storage?.clear();
    }
  };
}

/** Process-wide registry used by the App session. Tests build isolated registries. */
let registry: HostTargetRegistry | null = null;

export function getHostTargetRegistry(): HostTargetRegistry {
  if (!registry) {
    registry = createHostTargetRegistry();
  }
  return registry;
}

export function resetHostTargetRegistry(): void {
  registry = null;
}
