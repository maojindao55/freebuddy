import { OFFICIAL_PAIRING_QR_ORIGIN, OFFICIAL_PAIRING_QR_PREFIX, parseOwnerProfileResponse, type OwnerProfile } from "@freebuddy/protocol/remote";
import type { SafeStoragePort } from "./remote/credentials.js";

export const ACCOUNT_SESSION_KEY = "account.session.v1";

const IM_ACTIONS = new Set([
  "join", "sync", "send", "read", "image", "profile", "activity", "activityFeed", "block", "report", "reports", "resolve", "evidence", "mute"
]);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UID = /^[A-F0-9]{12}$/;

interface AccountPorts {
  storage: SafeStoragePort;
  read(): string | null;
  write(value: string): void;
  fetch: typeof fetch;
}

interface Account {
  uid: string;
  profile: OwnerProfile | null;
}

interface PendingLogin {
  token: string;
  expiresAt: number;
}

function parseAccount(value: unknown): Account {
  if (!value || typeof value !== "object" || !("uid" in value) || !("profile" in value)) {
    throw new Error("Invalid account response");
  }
  const { uid, profile } = value;
  const parsed = parseOwnerProfileResponse({ profile });
  if (typeof uid !== "string" || !UID.test(uid) || !parsed.ok) throw new Error("Invalid account response");
  return { uid, profile: parsed.value.profile };
}

/** Only the main process holds the desktop credential. The QR carries a separate
 * one-use approval value, with no access to the account or remote functions. */
export class DesktopAccount {
  private pending?: PendingLogin;
  private generation = 0;

  constructor(private readonly ports: AccountPorts) {}

  private request(action: "start" | "me" | "logout", token?: string) {
    return this.ports.fetch(OFFICIAL_PAIRING_QR_ORIGIN + "/v1/account/" + action, {
      method: action === "me" ? "GET" : "POST",
      headers: token ? { Authorization: "Bearer " + token } : {},
      redirect: "error",
      signal: AbortSignal.timeout(8000)
    });
  }

  private readToken(): string | null {
    const raw = this.ports.read();
    if (!raw) return null;
    if (!this.ports.storage.isEncryptionAvailable()) throw new Error("OS credential encryption is unavailable");
    const token = this.ports.storage.decryptString(Buffer.from(raw, "base64"));
    if (!TOKEN.test(token)) throw new Error("Invalid account credential");
    return token;
  }

  async im(action: unknown, payload: unknown): Promise<unknown> {
    if (typeof action !== "string" || !IM_ACTIONS.has(action)) return { error: "invalid" };
    const generation = this.generation;
    try {
      const token = this.readToken();
      if (!token) return { error: "unauthorized" };
      const body = JSON.stringify(payload);
      if (!body || Buffer.byteLength(body) > (action === "send" ? 1500000 : 32768)) return { error: "invalid" };
      const response = await this.ports.fetch(OFFICIAL_PAIRING_QR_ORIGIN + "/v1/im/" + action, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        body
      });
      if (response.status === 401) return { error: "unauthorized" };
      if (response.status === 429) return { error: "rate" };
      if (response.status !== 200 && response.status !== 400) return { error: "unavailable" };
      const result = await response.json();
      if (generation !== this.generation) return { error: "unauthorized" };
      return result;
    } catch {
      return { error: "unavailable" };
    }
  }

  async current(): Promise<Account | null> {
    const token = this.readToken();
    if (!token) return null;
    const generation = this.generation;
    const response = await this.request("me", token);
    if (generation !== this.generation) return null;
    if (response.status === 401) {
      this.ports.write("");
      return null;
    }
    if (response.status !== 200) throw new Error("Account unavailable");
    const account = parseAccount(await response.json());
    return generation === this.generation ? account : null;
  }

  async start() {
    if (this.ports.read()) throw new Error("Sign out before starting a new session");
    if (!this.ports.storage.isEncryptionAvailable()) throw new Error("OS credential encryption is unavailable");
    this.cancel();
    const generation = this.generation;
    const response = await this.request("start");
    if (response.status !== 200) throw new Error("Sign-in unavailable");
    const payload = await response.json().catch(() => null);
    if (!payload || typeof payload !== "object") throw new Error("Invalid sign-in request");
    const { token, scan, expiresAt } = payload as Record<string, unknown>;
    const deadline = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
    if (typeof token !== "string" || !TOKEN.test(token) || typeof scan !== "string" ||
        !TOKEN.test(scan) || scan === token || !Number.isFinite(deadline) || deadline <= Date.now()) {
      throw new Error("Invalid sign-in request");
    }
    if (generation !== this.generation) {
      void this.revoke(token);
      return null;
    }
    this.pending = { token, expiresAt: deadline };
    return { qrPayload: OFFICIAL_PAIRING_QR_PREFIX + "?login=" + scan, check: scan.slice(0, 6), expiresAt: deadline };
  }

  async poll(): Promise<Account | "expired" | "pending"> {
    const pending = this.pending;
    if (!pending) return "expired";
    if (pending.expiresAt <= Date.now()) {
      this.cancel();
      return "expired";
    }
    const response = await this.request("me", pending.token);
    if (this.pending !== pending) return "expired";
    if (response.status === 202) return "pending";
    if (response.status === 401) {
      this.pending = undefined;
      return "expired";
    }
    if (response.status !== 200) throw new Error("Sign-in unavailable");
    const account = parseAccount(await response.json());
    if (this.pending !== pending) return "expired";
    if (!this.ports.storage.isEncryptionAvailable()) throw new Error("OS credential encryption is unavailable");
    const encrypted = this.ports.storage.encryptString(pending.token);
    this.ports.write(encrypted.toString("base64"));
    this.pending = undefined;
    this.generation++;
    return account;
  }

  private async revoke(token: string) {
    try {
      return (await this.request("logout", token)).status === 204;
    } catch {
      return false;
    }
  }

  cancel() {
    this.generation++;
    const pending = this.pending;
    this.pending = undefined;
    if (pending) void this.revoke(pending.token);
  }

  async logout() {
    this.cancel();
    let token: string | null = null;
    try {
      token = this.readToken();
    } catch {
      // The keychain may have changed. Allow removal of the local record.
      return false;
    } finally {
      this.ports.write("");
    }
    return !token || this.revoke(token);
  }
}
