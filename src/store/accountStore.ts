import { isOfficialCloudRelayEndpoint } from "@freebuddy/protocol/remote";
import { create } from "zustand";

// Keep the desktop session distinct from the display-only identity supplied by
// a paired phone. Neither changes the local owner or conversation permissions.
interface AccountState {
  session: DesktopAccountInfo | null;
  phone: CloudRemoteStatus | null;
  unavailable: boolean;
  refresh(): Promise<void>;
  setPhone(status: CloudRemoteStatus | null): void;
  signedIn(account: DesktopAccountInfo): void;
  signInFromPairedHost(): Promise<boolean>;
  logout(): Promise<boolean>;
}

let revision = 0;

export const useAccountStore = create<AccountState>((set, get) => ({
  session: null,
  phone: null,
  unavailable: false,
  async refresh() {
    const api = window.freebuddy?.account;
    if (!api) return;
    const request = ++revision;
    try {
      const session = await api.current();
      if (request === revision) set({ session, unavailable: false });
    } catch {
      if (request === revision) set({ unavailable: true });
    }
  },
  setPhone(phone) {
    const prev = get().phone;
    const hasSession = Boolean(get().session);
    set({ phone });
    if (
      !hasSession &&
      phone?.hostId &&
      phone.state === "online" &&
      isOfficialCloudRelayEndpoint(phone.endpoint) &&
      (prev?.state !== "online" || prev.hostId !== phone.hostId)
    ) {
      void get().refresh();
    }
  },
  signedIn(session) {
    revision++;
    set({ session, unavailable: false });
  },
  async signInFromPairedHost() {
    const api = window.freebuddy?.account?.signInFromPairedHost;
    if (!api) return false;
    const request = ++revision;
    try {
      const session = await api();
      if (!session) return false;
      if (request === revision) set({ session, unavailable: false });
      return true;
    } catch {
      return false;
    }
  },
  async logout() {
    revision++;
    const api = window.freebuddy?.account;
    if (!api) return false;
    const revoked = await api.logout();
    revision++;
    set({ session: null, unavailable: false });
    return revoked;
  }
}));

export function pairedIdentity(phone: CloudRemoteStatus | null) {
  if (!phone?.hostId || ["revoked", "unpaired", "pairing", "auth_failed"].includes(phone.state)) return null;
  if (!phone.ownerProfile && !phone.ownerUid && phone.state !== "online") return null;
  return {
    uid: isOfficialCloudRelayEndpoint(phone.endpoint) ? phone.ownerUid : undefined,
    profile: phone.ownerProfile
  };
}
