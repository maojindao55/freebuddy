/**
 * Thin WeChat API adapter.
 *
 * Pages and services never touch `wx` directly: they depend on `WechatApi`, so the same code
 * runs unchanged in Node unit tests with an injected fake. W1 only needs login, storage and
 * the network basics; transport, resume and RPC (W2+) will extend this same seam.
 *
 * The adapter is intentionally dumb: it normalises callbacks into promises, wraps failures
 * with redacted messages, and does not interpret payloads, status codes or business errors.
 */

import {
  MAX_ATTACHMENT_BYTES,
  MAX_PROFILE_AVATAR_BYTES,
  MAX_PROFILE_AVATAR_DATA_URL_CHARS
} from "../protocol/index";
import { safeMessage } from "../utils/redact";

export type HttpMethod = "GET" | "POST";

export interface LoginTicket {
  /** Short-lived `wx.login` code. Never persisted; consumed server-side by the Relay. */
  readonly code: string;
}

export interface ScanCodeResult {
  /** Raw scanned text. W4 admits it only through `parsePairingQrPayload`. */
  readonly result: string;
}

export interface RequestOptions {
  readonly url: string;
  readonly method: HttpMethod;
  readonly header?: Readonly<Record<string, string>>;
  readonly data?: unknown;
  readonly timeout?: number;
}

export interface RequestResult<T> {
  readonly header?: Readonly<Record<string, string>>;
  readonly statusCode: number;
  readonly data: T;
}

export interface PickedLocalFile {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly mimeType?: string;
}

export interface UploadFileOptions {
  readonly url: string;
  readonly filePath: string;
  readonly name: string;
  readonly header?: Readonly<Record<string, string>>;
  readonly timeout?: number;
}

export interface UploadFileResult {
  readonly statusCode: number;
  readonly data: string;
}

export interface DownloadFileOptions {
  readonly url: string;
  readonly header?: Readonly<Record<string, string>>;
  readonly timeout?: number;
}

export interface DownloadFileResult {
  readonly statusCode: number;
  readonly tempFilePath: string;
}

export interface SocketMessageEvent {
  readonly data: unknown;
}

export interface SocketCloseEvent {
  readonly code: number;
  readonly reason: string;
}

export interface SocketErrorEvent {
  readonly errMsg: string;
}

export interface SocketTaskLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onOpen(listener: () => void): void;
  onMessage(listener: (event: SocketMessageEvent) => void): void;
  onError(listener: (event: SocketErrorEvent) => void): void;
  onClose(listener: (event: SocketCloseEvent) => void): void;
}

/** Object-form argument the real `wx` `SocketTask.send` requires. */
export interface WechatSocketTaskSendOptions {
  readonly data: string | ArrayBuffer;
  readonly success?: () => void;
  readonly fail?: (error: SocketErrorEvent) => void;
  readonly complete?: () => void;
}

export interface WechatSocketTaskCloseOptions {
  readonly code?: number;
  readonly reason?: string;
  readonly success?: () => void;
  readonly fail?: (error: SocketErrorEvent) => void;
  readonly complete?: () => void;
}

/**
 * The raw `SocketTask` returned by `wx.connectSocket`.
 *
 * Real WeChat is object-form: `send({ data })` and `close({ code, reason })`. This is deliberately
 * declared separately from `SocketTaskLike` (primitive-form `send(string)` / `close(code, reason)`):
 * treating the raw task as if it already spoke the business interface is what let the DEV
 * `admin.auth` frame fail to leave the device while every Node fake — which implemented
 * `SocketTaskLike` — kept passing. The adapter below is the single place that bridges the two.
 */
export interface WechatSocketTask {
  send(options: WechatSocketTaskSendOptions): void;
  /** The real `wx` signature requires the options object (it is not optional). */
  close(options: WechatSocketTaskCloseOptions): void;
  onOpen(listener: () => void): void;
  onMessage(listener: (event: SocketMessageEvent) => void): void;
  onError(listener: (event: SocketErrorEvent) => void): void;
  onClose(listener: (event: SocketCloseEvent) => void): void;
}

export interface NetworkStatus {
  readonly isConnected: boolean;
  readonly networkType: string;
}

export interface ClientInfo {
  readonly SDKVersion: string;
  readonly version?: string;
  readonly language?: string;
  readonly theme?: "light" | "dark";
}

export type MiniProgramEnvVersion = "develop" | "trial" | "release";

/** Result of `wx.getRandomValues` (base library >= 2.15.0). Only the bytes are used. */
export interface RandomValuesResult {
  readonly randomValues: ArrayBuffer;
}

export interface WechatApi {
  /** Identifier of the implementation; useful in diagnostics and test assertions. */
  readonly kind: string;
  login(): Promise<LoginTicket>;
  /** Opens the WeChat scanner. The returned text is untrusted input, not a credential. */
  scanCode(): Promise<ScanCodeResult>;
  getStorageSync(key: string): unknown;
  setStorageSync(key: string, value: unknown): void;
  removeStorageSync(key: string): void;
  request<T>(options: RequestOptions): Promise<RequestResult<T>>;
  connectSocket(options: { readonly url: string; readonly protocols?: readonly string[] }): SocketTaskLike;
  onNetworkStatusChange(listener: (status: NetworkStatus) => void): () => void;
  onThemeChange?(listener: (theme: "light" | "dark") => void): () => void;
  getClientInfo(): ClientInfo;
  getEnvVersion(): MiniProgramEnvVersion;
  /** The running mini program's version, distinct from the WeChat client and base library. */
  getMiniProgramVersion?(): string;
  /**
   * Cryptographically secure entropy from the WeChat SDK. Absent on old base libraries or in
   * tests that deliberately model "no secure entropy": the write seam then refuses to send.
   */
  getRandomValues?(options: { readonly length: number }):
    | Promise<RandomValuesResult>
    | RandomValuesResult
    | undefined;
  /** Compresses and reads a chosen avatar temp file into a bounded JPEG/PNG/WebP data URL. */
  readAvatarDataUrl?(tempFilePath: string): Promise<string>;
  chooseImageAttachments?(maxCount: number): Promise<readonly PickedLocalFile[]>;
  chooseMessageFiles?(maxCount: number): Promise<readonly PickedLocalFile[]>;
  uploadFile?(options: UploadFileOptions): Promise<UploadFileResult>;
  downloadFile?(options: DownloadFileOptions): Promise<DownloadFileResult>;
  previewImage?(options: { readonly current: string; readonly urls: readonly string[] }): Promise<void>;
  openDocument?(options: { readonly filePath: string; readonly fileType?: string; readonly showMenu?: boolean }): Promise<void>;
  shareFileMessage?(options: { readonly filePath: string; readonly fileName?: string }): Promise<void>;
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  );
}

function invokeWxRandomValues(
  fn: (options: {
    readonly length: number;
    readonly success?: (result: unknown) => void;
    readonly fail?: (error: unknown) => void;
  }) => unknown,
  length: number
): Promise<RandomValuesResult> {
  return new Promise<RandomValuesResult>((resolve, reject) => {
    let settled = false;
    const succeed = (value: unknown): void => {
      if (settled) return;
      if (value !== null && typeof value === "object" && "randomValues" in value) {
        const bytes = (value as RandomValuesResult).randomValues;
        if (isArrayBufferLike(bytes) && bytes.byteLength === length) {
          settled = true;
          resolve({ randomValues: bytes });
          return;
        }
      }
      settled = true;
      reject(new Error("wx.getRandomValues returned no ArrayBuffer"));
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(toError(error));
    };

    let ret: unknown;
    try {
      ret = fn({ length, success: succeed, fail });
    } catch (error) {
      fail(error);
      return;
    }

    if (ret !== null && ret !== undefined && typeof (ret as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(ret).then(
        (value) => {
          if (!settled) succeed(value);
        },
        (error) => {
          if (!settled) fail(error);
        }
      );
    }
  });
}

/**
 * Production CSPRNG adapter: tries `wx.getRandomValues` (callback or Promise),
 * then `wx.getUserCryptoManager().getRandomValues`, then Web Crypto `crypto.getRandomValues`
 * (e.g. DevTools simulator). Never falls back to `Math.random`.
 */
export function getWechatRandomValues(
  wxLike: {
    getRandomValues?: (options: {
      readonly length: number;
      readonly success?: (result: unknown) => void;
      readonly fail?: (error: unknown) => void;
    }) => unknown;
    getUserCryptoManager?: () => {
      getRandomValues?: (options: {
        readonly length: number;
        readonly success?: (result: unknown) => void;
        readonly fail?: (error: unknown) => void;
      }) => unknown;
    };
  }
): ((options: { readonly length: number }) => Promise<RandomValuesResult>) | undefined {
  const hasWxRandom = typeof wxLike.getRandomValues === "function";
  const hasCryptoManager = typeof wxLike.getUserCryptoManager === "function";
  const webCrypto = (globalThis as { crypto?: { getRandomValues?: (view: Uint8Array) => Uint8Array } }).crypto;
  const hasWebCrypto = typeof webCrypto?.getRandomValues === "function";
  if (!hasWxRandom && !hasCryptoManager && !hasWebCrypto) {
    return undefined;
  }

  return async (options) => {
    if (typeof wxLike.getRandomValues === "function") {
      try {
        return await invokeWxRandomValues(wxLike.getRandomValues.bind(wxLike), options.length);
      } catch {
        // Fall through to UserCryptoManager / WebCrypto when DevTools simulator omits wx.getRandomValues.
      }
    }
    if (typeof wxLike.getUserCryptoManager === "function") {
      try {
        const manager = wxLike.getUserCryptoManager();
        if (manager && typeof manager.getRandomValues === "function") {
          return await invokeWxRandomValues(manager.getRandomValues.bind(manager), options.length);
        }
      } catch {
        // Fall through to WebCrypto if available.
      }
    }
    if (webCrypto && typeof webCrypto.getRandomValues === "function") {
      const bytes = new Uint8Array(options.length);
      webCrypto.getRandomValues(bytes);
      return { randomValues: bytes.buffer };
    }
    throw new Error("wx.getRandomValues returned no ArrayBuffer");
  };
}

/** Structural subset of the global `wx` object this adapter actually calls. */
export interface WechatLike {
  login(option: {
    success?: (result: { code: string }) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  scanCode(option: {
    scanType?: readonly string[];
    success?: (result: { result: string }) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  getStorageSync(key: string): unknown;
  setStorageSync(key: string, value: unknown): void;
  removeStorageSync(key: string): void;
  request(option: {
    url: string;
    method?: HttpMethod;
    header?: Record<string, string>;
    data?: unknown;
    timeout?: number;
    success?: (result: RequestResult<unknown>) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  connectSocket(option: { url: string; protocols?: readonly string[] }): WechatSocketTask;
  onNetworkStatusChange(listener: (status: NetworkStatus) => void): void;
  offNetworkStatusChange(listener: (status: NetworkStatus) => void): void;
  onThemeChange?(listener: (result: { theme?: string }) => void): void;
  offThemeChange?(listener: (result: { theme?: string }) => void): void;
  getAppBaseInfo(): ClientInfo;
  getAccountInfoSync(): { miniProgram?: { envVersion?: string; version?: string } };
  /** Optional on old base libraries; typed from the WeChat SDK. */
  getRandomValues?(option: { length: number }): unknown;
  compressImage?(option: {
    src: string;
    quality?: number;
    compressedWidth?: number;
    compressedHeight?: number;
    success?: (result: { tempFilePath: string }) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  getFileSystemManager?(): {
    getFileInfo?(option: {
      filePath: string;
      success?: (result: { size: number }) => void;
      fail?: (error: { errMsg: string }) => void;
    }): void;
    readFile(option: {
      filePath: string;
      encoding?: string;
      success?: (result: { data: string | ArrayBuffer }) => void;
      fail?: (error: { errMsg: string }) => void;
    }): void;
  };
  chooseMedia?(option: {
    count?: number;
    mediaType?: readonly ("image" | "video" | "mix")[];
    sourceType?: readonly ("album" | "camera")[];
    sizeType?: readonly ("original" | "compressed")[];
    success?: (result: {
      tempFiles: ReadonlyArray<{
        tempFilePath: string;
        size: number;
        fileType?: string;
      }>;
    }) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  chooseMessageFile?(option: {
    count: number;
    type?: "all" | "video" | "image" | "file";
    success?: (result: {
      tempFiles: ReadonlyArray<{
        path: string;
        name: string;
        size: number;
        type?: string;
      }>;
    }) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  uploadFile?(option: {
    url: string;
    filePath: string;
    name: string;
    header?: Record<string, string>;
    timeout?: number;
    success?: (result: { statusCode: number; data: string }) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  downloadFile?(option: {
    url: string;
    header?: Record<string, string>;
    timeout?: number;
    success?: (result: { statusCode: number; tempFilePath: string }) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  previewImage?(option: {
    current: string;
    urls: string[];
    success?: () => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  openDocument?(option: {
    filePath: string;
    fileType?: string;
    showMenu?: boolean;
    success?: () => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  shareFileMessage?(option: {
    filePath: string;
    fileName?: string;
    success?: () => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
}

function base64ByteLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

function detectAvatarMime(base64: string): "image/jpeg" | "image/png" | "image/webp" {
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("UklGR")) return "image/webp";
  return "image/jpeg";
}

function toError(cause: unknown): Error {
  return new Error(safeMessage(cause));
}

function isCancelError(cause: unknown): boolean {
  if (typeof cause === "string") return cause.toLowerCase().includes("cancel");
  if (cause && typeof cause === "object" && "errMsg" in cause) {
    return String((cause as { errMsg?: unknown }).errMsg ?? "")
      .toLowerCase()
      .includes("cancel");
  }
  return false;
}

function fileNameFromPath(filePath: string, fallback: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.split("/").pop()?.trim() ?? "";
  return base || fallback;
}

const IMAGE_EXT_MIMES: Readonly<Record<string, string>> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp"
};

function extOfName(name: string): string {
  const normalized = name.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function replaceImageExtWithPathExt(name: string, targetPath: string): string {
  const pathExt = extOfName(targetPath);
  const nextExt = pathExt && pathExt in IMAGE_EXT_MIMES ? pathExt : "jpg";
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    return `${name.slice(0, dot + 1)}${nextExt}`;
  }
  return `${name || "image"}.${nextExt}`;
}

function isCompressibleImage(file: PickedLocalFile): boolean {
  const ext = extOfName(file.name) || extOfName(file.path);
  if (ext === "gif" || ext === "svg") return false;
  if (ext in IMAGE_EXT_MIMES) return true;
  const mime = (file.mimeType ?? "").toLowerCase();
  return mime.startsWith("image/") && mime !== "image/gif" && mime !== "image/svg+xml";
}

function readLocalFileSize(host: WechatLike, filePath: string): Promise<number | null> {
  const fs = typeof host.getFileSystemManager === "function" ? host.getFileSystemManager() : undefined;
  if (!fs) return Promise.resolve(null);
  if (typeof fs.getFileInfo === "function") {
    return new Promise<number | null>((resolve) => {
      fs.getFileInfo!({
        filePath,
        success: (res) => resolve(typeof res?.size === "number" && res.size >= 0 ? res.size : null),
        fail: () => resolve(null)
      });
    });
  }
  if (typeof fs.readFile === "function") {
    return new Promise<number | null>((resolve) => {
      fs.readFile!({
        filePath,
        success: (res) => resolve(isArrayBufferLike(res?.data) ? res.data.byteLength : null),
        fail: () => resolve(null)
      });
    });
  }
  return Promise.resolve(null);
}

function runCompressImage(
  host: WechatLike,
  src: string,
  quality: number,
  maxDimension: number
): Promise<string | null> {
  if (typeof host.compressImage !== "function") return Promise.resolve(null);
  return new Promise<string | null>((resolve) => {
    host.compressImage!({
      src,
      quality,
      compressedWidth: maxDimension,
      compressedHeight: maxDimension,
      success: (res) => resolve(typeof res?.tempFilePath === "string" && res.tempFilePath ? res.tempFilePath : null),
      fail: () => resolve(null)
    });
  });
}

async function compressPickedImageIfNeeded(host: WechatLike, file: PickedLocalFile): Promise<PickedLocalFile> {
  if (file.size <= MAX_ATTACHMENT_BYTES || !isCompressibleImage(file) || typeof host.compressImage !== "function") {
    return file;
  }
  let best: PickedLocalFile = file;
  for (const pass of [
    { quality: 80, maxDimension: 2048 },
    { quality: 55, maxDimension: 1600 }
  ]) {
    const compressedPath = await runCompressImage(host, file.path, pass.quality, pass.maxDimension);
    if (!compressedPath) continue;
    const compressedSize = await readLocalFileSize(host, compressedPath);
    if (compressedSize === null || compressedSize >= best.size) continue;
    const nextName = replaceImageExtWithPathExt(file.name, compressedPath);
    const nextExt = extOfName(nextName);
    best = {
      path: compressedPath,
      name: nextName,
      size: compressedSize,
      mimeType: IMAGE_EXT_MIMES[nextExt] ?? "image/jpeg"
    };
    if (best.size <= MAX_ATTACHMENT_BYTES) {
      return best;
    }
  }
  return best;
}

async function normalizePickedImage(
  host: WechatLike,
  filePath: string,
  rawName: string,
  size: number,
  fallbackBase: string
): Promise<PickedLocalFile> {
  const trimmedName = rawName.trim();
  const nameExt = extOfName(trimmedName);
  const pathExt = extOfName(filePath);
  const ext = nameExt in IMAGE_EXT_MIMES ? nameExt : pathExt in IMAGE_EXT_MIMES ? pathExt : "jpg";
  const ensuredName = trimmedName
    ? (trimmedName.includes(".") ? trimmedName : `${trimmedName}.${ext}`)
    : `${fallbackBase}.${ext}`;
  return compressPickedImageIfNeeded(host, {
    path: filePath,
    name: ensuredName,
    size: typeof size === "number" ? size : 0,
    mimeType: IMAGE_EXT_MIMES[ext] ?? "image/jpeg"
  });
}

/** Fixed prefix so a failure message can never carry the (token-bearing) frame itself. */
const SEND_FAILURE_PREFIX = "socket send failed";

/**
 * Normalises the real object-form `wx` `SocketTask` into the business `SocketTaskLike`.
 *
 * Both failure channels are preserved:
 * - a *raw* socket error (network drop, handshake failure) is forwarded to the business `onError`
 *   that `relaySocket.ts` registered — without this the state machine would never learn about the
 *   error and never reconnect;
 * - a *send* failure, which real `wx` reports asynchronously through `send`'s `fail` callback, is
 *   surfaced through the same `onError` listener because `SocketTaskLike.send` returns `void`.
 *
 * Either channel reports at most once per connection. Every message is a fixed prefix plus
 * `safeMessage(cause)` — never the frame — so the access token inside the outbound `admin.auth`
 * payload cannot leak through the failure path.
 */
export function adaptWechatSocketTask(task: WechatSocketTask): SocketTaskLike {
  let errorListener: ((event: SocketErrorEvent) => void) | null = null;
  let errorReported = false;

  const reportError = (message: string): void => {
    if (errorReported || errorListener === null) {
      return;
    }
    errorReported = true;
    errorListener({ errMsg: message });
  };

  // The business listener is registered later (relaySocket wires it after createSocket returns),
  // so the raw error is forwarded through the stored reference rather than directly.
  task.onError((event) => {
    reportError(`socket error: ${safeMessage(event)}`);
  });

  return {
    send(data) {
      try {
        task.send({
          data,
          fail: (cause) => reportError(`${SEND_FAILURE_PREFIX}: ${safeMessage(cause)}`)
        });
      } catch (error) {
        // A synchronous parameter error must reach the caller's try/catch, still redacted.
        throw toError(error);
      }
    },

    close(code, reason) {
      try {
        task.close({
          code: code ?? 1000,
          reason: reason ?? "client_close",
          fail: () => {
            // The transport has already detached this task.
          }
        });
      } catch {
        // Mirror the previous contract: a socket that refuses to close must not take down the caller.
      }
    },

    onOpen(listener) {
      task.onOpen(listener);
    },

    onMessage(listener) {
      task.onMessage(listener);
    },

    onError(listener) {
      errorListener = listener;
    },

    onClose(listener) {
      task.onClose(listener);
    }
  };
}

export function createWechatApi(host: WechatLike): WechatApi {
  return {
    kind: "wx",

    login() {
      return new Promise<LoginTicket>((resolve, reject) => {
        host.login({
          success: (result) => resolve({ code: result.code }),
          fail: (error) => reject(toError(error))
        });
      });
    },

    scanCode() {
      return new Promise<ScanCodeResult>((resolve, reject) => {
        host.scanCode({
          // Only a QR code can carry a pairing payload; a barcode or a photo is not a credential.
          scanType: ["qrCode"],
          success: (result) => {
            if (typeof result?.result !== "string") {
              reject(new Error("scanCode returned no text"));
              return;
            }
            resolve({ result: result.result });
          },
          fail: (error) => reject(toError(error))
        });
      });
    },

    getStorageSync(key) {
      try {
        return host.getStorageSync(key);
      } catch (error) {
        throw toError(error);
      }
    },

    setStorageSync(key, value) {
      try {
        host.setStorageSync(key, value);
      } catch (error) {
        throw toError(error);
      }
    },

    removeStorageSync(key) {
      try {
        host.removeStorageSync(key);
      } catch (error) {
        throw toError(error);
      }
    },

    request<T>(options: RequestOptions): Promise<RequestResult<T>> {
      return new Promise<RequestResult<T>>((resolve, reject) => {
        host.request({
          url: options.url,
          method: options.method,
          header: options.header ? { ...options.header } : undefined,
          data: options.data,
          timeout: options.timeout,
          success: (result) => resolve({
            statusCode: result.statusCode,
            data: result.data as T,
            ...(result.header ? { header: result.header } : {})
          }),
          fail: (error) => reject(toError(error))
        });
      });
    },

    connectSocket(options) {
      return adaptWechatSocketTask(host.connectSocket({ url: options.url, protocols: options.protocols }));
    },

    onNetworkStatusChange(listener) {
      const wrapped = (status: NetworkStatus): void => {
        listener({ isConnected: status.isConnected, networkType: status.networkType });
      };
      host.onNetworkStatusChange(wrapped);
      return () => host.offNetworkStatusChange(wrapped);
    },

    onThemeChange:
      typeof host.onThemeChange === "function"
        ? (listener) => {
            const wrapped = (result: { theme?: string }): void => {
              listener(result?.theme === "dark" ? "dark" : "light");
            };
            host.onThemeChange?.(wrapped);
            return () => host.offThemeChange?.(wrapped);
          }
        : undefined,

    getClientInfo() {
      return host.getAppBaseInfo();
    },

    getEnvVersion() {
      const envVersion = host.getAccountInfoSync()?.miniProgram?.envVersion;
      return envVersion === "develop" || envVersion === "trial" ? envVersion : "release";
    },

    getMiniProgramVersion() {
      const version = host.getAccountInfoSync()?.miniProgram?.version;
      return typeof version === "string" ? version.trim() : "";
    },

    getRandomValues: getWechatRandomValues(host),

    readAvatarDataUrl:
      typeof host.getFileSystemManager === "function"
        ? async (tempFilePath: string): Promise<string> => {
            if (typeof tempFilePath !== "string" || tempFilePath.trim().length === 0) {
              throw new Error("未选择有效的头像文件");
            }
            const compressOnce = (src: string, quality: number, size: number): Promise<string> => {
              if (typeof host.compressImage !== "function") {
                return Promise.resolve(src);
              }
              return new Promise<string>((resolve) => {
                host.compressImage!({
                  src,
                  quality,
                  compressedWidth: size,
                  compressedHeight: size,
                  success: (res) => resolve(typeof res?.tempFilePath === "string" && res.tempFilePath ? res.tempFilePath : src),
                  fail: () => resolve(src)
                });
              });
            };
            const readBase64 = (filePath: string): Promise<string> =>
              new Promise<string>((resolve, reject) => {
                host.getFileSystemManager!().readFile({
                  filePath,
                  encoding: "base64",
                  success: (res) => {
                    if (typeof res?.data !== "string" || res.data.length === 0) {
                      reject(new Error("无法读取头像图片数据"));
                      return;
                    }
                    resolve(res.data.replace(/\s+/g, ""));
                  },
                  fail: (err) => reject(toError(err))
                });
              });

            const firstPath = await compressOnce(tempFilePath, 72, 160);
            let b64 = await readBase64(firstPath);
            if (base64ByteLength(b64) > MAX_PROFILE_AVATAR_BYTES) {
              const secondPath = await compressOnce(tempFilePath, 40, 128);
              b64 = await readBase64(secondPath);
            }
            if (
              base64ByteLength(b64) > MAX_PROFILE_AVATAR_BYTES ||
              b64.length + 24 > MAX_PROFILE_AVATAR_DATA_URL_CHARS
            ) {
              throw new Error("头像图片过大，请选择较小的图片");
            }
            if (!/^[A-Za-z0-9+/=]+$/.test(b64)) {
              throw new Error("头像图片格式无效");
            }
            return `data:${detectAvatarMime(b64)};base64,${b64}`;
          }
        : undefined,

    chooseImageAttachments:
      typeof host.chooseMedia === "function" || typeof host.chooseMessageFile === "function"
        ? async (maxCount: number): Promise<readonly PickedLocalFile[]> => {
            const count = Math.max(1, Math.min(10, Math.floor(maxCount)));
            if (typeof host.chooseMedia === "function") {
              const rawFiles = await new Promise<ReadonlyArray<{ tempFilePath: string; size: number }>>((resolve, reject) => {
                host.chooseMedia!({
                  count,
                  mediaType: ["image"],
                  sourceType: ["album", "camera"],
                  sizeType: ["compressed"],
                  success: (res) => resolve(res?.tempFiles ?? []),
                  fail: (err) => (isCancelError(err) ? resolve([]) : reject(toError(err)))
                });
              });
              const out: PickedLocalFile[] = [];
              for (let idx = 0; idx < rawFiles.length; idx += 1) {
                const item = rawFiles[idx]!;
                out.push(
                  await normalizePickedImage(
                    host,
                    item.tempFilePath,
                    fileNameFromPath(item.tempFilePath, ""),
                    item.size,
                    `image-${idx + 1}`
                  )
                );
              }
              return out;
            }
            const rawFiles = await new Promise<ReadonlyArray<{ path: string; name: string; size: number }>>((resolve, reject) => {
              host.chooseMessageFile!({
                count,
                type: "image",
                success: (res) => resolve(res?.tempFiles ?? []),
                fail: (err) => (isCancelError(err) ? resolve([]) : reject(toError(err)))
              });
            });
            const out: PickedLocalFile[] = [];
            for (let idx = 0; idx < rawFiles.length; idx += 1) {
              const item = rawFiles[idx]!;
              out.push(
                await normalizePickedImage(
                  host,
                  item.path,
                  item.name || fileNameFromPath(item.path, ""),
                  item.size,
                  `image-${idx + 1}`
                )
              );
            }
            return out;
          }
        : undefined,

    chooseMessageFiles:
      typeof host.chooseMessageFile === "function"
        ? async (maxCount: number): Promise<readonly PickedLocalFile[]> => {
            const count = Math.max(1, Math.min(10, Math.floor(maxCount)));
            const rawFiles = await new Promise<ReadonlyArray<{
              path: string;
              name: string;
              size: number;
              type?: string;
            }>>((resolve, reject) => {
              host.chooseMessageFile!({
                count,
                type: "all",
                success: (res) => resolve(res?.tempFiles ?? []),
                fail: (err) => (isCancelError(err) ? resolve([]) : reject(toError(err)))
              });
            });
            const out: PickedLocalFile[] = [];
            for (let idx = 0; idx < rawFiles.length; idx += 1) {
              const item = rawFiles[idx]!;
              const size = typeof item.size === "number" ? item.size : 0;
              if (item.type === "video") {
                out.push({
                  path: item.path,
                  name: item.name || fileNameFromPath(item.path, `video-${idx + 1}.mp4`),
                  size,
                  mimeType: "video/mp4"
                });
                continue;
              }
              const rawName = (item.name || fileNameFromPath(item.path, "")).trim();
              const nameExt = extOfName(rawName);
              const pathExt = extOfName(item.path);
              if (item.type === "image" || nameExt in IMAGE_EXT_MIMES || pathExt in IMAGE_EXT_MIMES) {
                out.push(
                  await normalizePickedImage(host, item.path, rawName, size, `image-${idx + 1}`)
                );
                continue;
              }
              out.push({
                path: item.path,
                name: rawName || `file-${idx + 1}`,
                size
              });
            }
            return out;
          }
        : undefined,

    uploadFile:
      typeof host.uploadFile === "function"
        ? (options: UploadFileOptions): Promise<UploadFileResult> =>
            new Promise<UploadFileResult>((resolve, reject) => {
              host.uploadFile!({
                url: options.url,
                filePath: options.filePath,
                name: options.name,
                header: options.header ? { ...options.header } : undefined,
                timeout: options.timeout,
                success: (res) =>
                  resolve({
                    statusCode: res.statusCode,
                    data: typeof res.data === "string" ? res.data : JSON.stringify(res.data ?? "")
                  }),
                fail: (err) => reject(toError(err))
              });
            })
        : undefined,

    downloadFile:
      typeof host.downloadFile === "function"
        ? (options: DownloadFileOptions): Promise<DownloadFileResult> =>
            new Promise<DownloadFileResult>((resolve, reject) => {
              host.downloadFile!({
                url: options.url,
                header: options.header ? { ...options.header } : undefined,
                timeout: options.timeout,
                success: (res) =>
                  resolve({
                    statusCode: res.statusCode,
                    tempFilePath: res.tempFilePath
                  }),
                fail: (err) => reject(toError(err))
              });
            })
        : undefined,

    previewImage:
      typeof host.previewImage === "function"
        ? (options): Promise<void> =>
            new Promise<void>((resolve, reject) => {
              host.previewImage!({
                current: options.current,
                urls: [...options.urls],
                success: () => resolve(),
                fail: (err) => (isCancelError(err) ? resolve() : reject(toError(err)))
              });
            })
        : undefined,

    openDocument:
      typeof host.openDocument === "function"
        ? (options): Promise<void> =>
            new Promise<void>((resolve, reject) => {
              host.openDocument!({
                filePath: options.filePath,
                ...(options.fileType ? { fileType: options.fileType } : {}),
                showMenu: options.showMenu ?? true,
                success: () => resolve(),
                fail: (err) => (isCancelError(err) ? resolve() : reject(toError(err)))
              });
            })
        : undefined,

    shareFileMessage:
      typeof host.shareFileMessage === "function"
        ? (options): Promise<void> =>
            new Promise<void>((resolve, reject) => {
              host.shareFileMessage!({
                filePath: options.filePath,
                ...(options.fileName ? { fileName: options.fileName } : {}),
                success: () => resolve(),
                fail: (err) => (isCancelError(err) ? resolve() : reject(toError(err)))
              });
            })
        : undefined
  };
}
