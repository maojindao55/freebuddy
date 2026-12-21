import { OFFICIAL_PAIRING_QR_ORIGIN, OFFICIAL_PAIRING_QR_PREFIX, parseOwnerProfileResponse, type OwnerProfile } from "@freebuddy/protocol/remote";
import type { SafeStoragePort } from "./remote/credentials.js";

export const ACCOUNT_SESSION_KEY = "account.session.v1";
export const ACCOUNT_DEV_SESSION_KEY = "account.dev.session.v1";

export function isPrivateAccountSettingKey(key: string): boolean {
  return key === ACCOUNT_SESSION_KEY || key === ACCOUNT_DEV_SESSION_KEY;
}

export type DevAccountPersonaId = "admin" | "member";

export interface DevAccountPersona {
  id: DevAccountPersonaId;
  name: string;
  role: "admin" | "member";
}

export const DEV_ACCOUNT_PERSONAS: readonly DevAccountPersona[] = Object.freeze([
  Object.freeze({ id: "admin", name: "林溪", role: "admin" }),
  Object.freeze({ id: "member", name: "阿远", role: "member" })
]);

export interface DevAccountConfiguration {
  readonly origin: string;
  readonly confirmSecret: string;
}

const capturedDevAccountConfigurations = new WeakSet<object>();
const DEV_CONFIRM_SECRET = /^[A-Za-z0-9_-]{32,128}$/;

/** Capture a strictly loopback-only dev account configuration before login-shell
 * env merging, and always strip the raw env vars so child processes never inherit them. */
export function captureDevAccountConfiguration(input: {
  isPackaged: boolean;
  isDev: boolean;
  environment: Record<string, string | undefined>;
}): DevAccountConfiguration | undefined {
  const origin = input.environment.FB_ACCOUNT_DEV_ORIGIN;
  const confirmSecret = input.environment.FB_ACCOUNT_DEV_CONFIRM_SECRET;
  delete input.environment.FB_ACCOUNT_DEV_ORIGIN;
  delete input.environment.FB_ACCOUNT_DEV_CONFIRM_SECRET;
  if (input.isPackaged || !input.isDev || typeof origin !== "string" || typeof confirmSecret !== "string") {
    return undefined;
  }
  if (!DEV_CONFIRM_SECRET.test(confirmSecret)) return undefined;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !/^\d+$/.test(url.port)) {
    return undefined;
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    return undefined;
  }
  const configuration: DevAccountConfiguration = Object.freeze({ origin: url.origin, confirmSecret });
  capturedDevAccountConfigurations.add(configuration);
  return configuration;
}

const IM_ACTIONS = new Set([
  "momentFeed", "momentPublish", "momentComments", "momentComment", "momentLike", "momentPeek",
  "momentDelete", "momentReport", "momentAlerts", "momentRead", "momentImage",
  "join", "sync", "profile", "activity", "activityFeed", "block",
  "reports", "resolve", "evidence", "mute"
]);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UID = /^[A-F0-9]{12}$/;
const MAX_IMAGE_CACHE_ENTRIES = 64;
const MAX_IMAGE_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_RESPONSE_BYTES = 1024 * 1024;

interface CachedImage {
  etag: string;
  dataUrl: string;
  bytes: number;
}

interface AccountPorts {
  storage: SafeStoragePort;
  read(): string | null;
  write(value: string): void;
  fetch: typeof fetch;
  dev?: DevAccountConfiguration;
}

interface Account {
  uid: string;
  profile: OwnerProfile | null;
}

interface PendingLogin {
  token: string;
  scan: string;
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
  private readonly dev?: DevAccountConfiguration;
  private pending?: PendingLogin;
  private generation = 0;
  private readonly imageCache = new Map<string, CachedImage>();
  private imageCacheBytes = 0;

  constructor(private readonly ports: AccountPorts) {
    if (ports.dev && capturedDevAccountConfigurations.has(ports.dev)) {
      this.dev = ports.dev;
    }
  }

  private clearImageCache() {
    this.imageCache.clear();
    this.imageCacheBytes = 0;
  }

  private evictImageCache(key: string) {
    const existing = this.imageCache.get(key);
    if (!existing) return;
    this.imageCache.delete(key);
    this.imageCacheBytes -= existing.bytes;
  }

  private putImageCache(key: string, entry: CachedImage) {
    this.evictImageCache(key);
    if (entry.bytes > MAX_IMAGE_CACHE_BYTES) return;
    this.imageCache.set(key, entry);
    this.imageCacheBytes += entry.bytes;
    while (this.imageCache.size > MAX_IMAGE_CACHE_ENTRIES || this.imageCacheBytes > MAX_IMAGE_CACHE_BYTES) {
      const oldestKey = this.imageCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.evictImageCache(oldestKey);
    }
  }

  private async fetchMedia(
    action: "momentImage" | "evidence",
    payload: unknown,
    token: string,
    generation: number
  ): Promise<unknown | null> {
    if (!payload || typeof payload !== "object" || !("id" in payload)) return { error: "invalid" };
    const id = (payload as { id?: unknown }).id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return { error: "invalid" };
    const kind = action === "evidence" ? "evidence" : "moment";
    const cacheKey = `${generation}:${kind}:${id}`;
    const cached = this.imageCache.get(cacheKey);
    const headers: Record<string, string> = { Authorization: "Bearer " + token };
    if (cached?.etag) headers["If-None-Match"] = cached.etag;
    const response = await this.ports.fetch(`${this.origin}/v1/im/media/${kind}/${id}`, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15000)
    });
    if (generation !== this.generation) return { error: "unauthorized" };
    if (response.status === 304 && cached) {
      this.putImageCache(cacheKey, cached);
      return { image: cached.dataUrl };
    }
    if (response.status === 200) {
      const contentType = (response.headers?.get("content-type") || "").toLowerCase();
      if (!contentType.startsWith("image/jpeg")) return { error: "unavailable" };
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_IMAGE_RESPONSE_BYTES) return { error: "unavailable" };
      if (generation !== this.generation) return { error: "unauthorized" };
      const dataUrl = "data:image/jpeg;base64," + bytes.toString("base64");
      const etag = response.headers?.get("etag");
      if (etag) this.putImageCache(cacheKey, { etag, dataUrl, bytes: bytes.length });
      return { image: dataUrl };
    }
    if (response.status === 401) {
      this.evictImageCache(cacheKey);
      return { error: "unauthorized" };
    }
    if (response.status === 429) return { error: "rate" };
    const contentType = (response.headers?.get("content-type") || "").toLowerCase();
    const isJson = contentType.includes("application/json");
    if ((response.status === 404 || response.status === 405) && !isJson) {
      return null;
    }
    if (response.status === 400 || response.status === 403 || response.status === 404) {
      this.evictImageCache(cacheKey);
      if (isJson) {
        const result = await response.json().catch(() => null);
        if (result && typeof result === "object" && "error" in result) return result;
      }
      return { error: response.status === 403 ? "denied" : response.status === 404 ? "missing" : "invalid" };
    }
    return { error: "unavailable" };
  }

  private get origin(): string {
    return this.dev?.origin ?? OFFICIAL_PAIRING_QR_ORIGIN;
  }

  private request(action: "start" | "me" | "logout", token?: string) {
    return this.ports.fetch(this.origin + "/v1/account/" + action, {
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
      if (action === "momentImage" || action === "evidence") {
        const mediaResult = await this.fetchMedia(action, payload, token, generation);
        if (mediaResult !== null) return mediaResult;
      }
      const body = JSON.stringify(payload);
      if (!body || Buffer.byteLength(body) > (action === "momentPublish" ? 1500000 : 32768)) return { error: "invalid" };
      const response = await this.ports.fetch(this.origin + "/v1/im/" + action, {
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
    this.pending = { token, scan, expiresAt: deadline };
    const qrPrefix = this.dev ? this.dev.origin + "/pair/v1" : OFFICIAL_PAIRING_QR_PREFIX;
    return {
      qrPayload: qrPrefix + "?login=" + scan,
      check: scan.slice(0, 6),
      expiresAt: deadline,
      ...(this.dev ? { devPersonas: [...DEV_ACCOUNT_PERSONAS] } : {})
    };
  }

  async devConfirm(persona: unknown = "admin"): Promise<boolean> {
    if (!this.dev) throw new Error("Local dev sign-in is unavailable");
    if (persona !== "admin" && persona !== "member") throw new Error("Invalid dev persona");
    const pending = this.pending;
    if (!pending || pending.expiresAt <= Date.now()) return false;
    const response = await this.ports.fetch(this.dev.origin + "/__dev/account/confirm", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Dev-Confirm-Secret": this.dev.confirmSecret
      },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ scan: pending.scan, persona })
    });
    return this.pending === pending && response.status === 204;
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
    this.clearImageCache();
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
    this.clearImageCache();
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
