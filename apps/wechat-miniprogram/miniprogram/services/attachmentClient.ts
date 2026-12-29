/**
 * App-owned HTTP attachment streaming & short-lived media ticket client.
 *
 * Uses Relay's zero-persistence HTTP streaming pipe (`/v1/attachments/upload`, `/v1/media/tickets`,
 * `/v1/media?ticket=...`) paired with `AdminCredential` bearer auth. All `wx.*` file/media APIs stay
 * behind `WechatApi`.
 */

import {
  DEFAULT_TRANSFER_TIMEOUT_MS,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type RemoteErrorCode,
  type RemoteId
} from "../protocol/remote.generated";
import type { PickedLocalFile, WechatApi } from "../platform/wechatApi";
import { pickMessageAttachment } from "../stores/entityFields";
import { safeMessage } from "../utils/redact";
import type { AdminCredential } from "./adminConnection";

export type AttachmentUploadOutcome =
  | { readonly ok: true; readonly attachment: MessageAttachment }
  | { readonly ok: false; readonly code: RemoteErrorCode; readonly message: string };

export type AttachmentFileDownloadOutcome =
  | { readonly ok: true; readonly tempFilePath: string }
  | { readonly ok: false; readonly message: string };

export type AttachmentActionOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface ImagePreviewState {
  readonly src: string;
  readonly failed: boolean;
  readonly deferred?: boolean;
  /** Keep the smaller source in the thread even when the native gallery can use a local original. */
  readonly originalSrc?: string;
  readonly originalStatus?: "available" | "loading";
}

export interface AttachmentClient {
  upload(input: { readonly hostId: RemoteId; readonly file: PickedLocalFile }): Promise<AttachmentUploadOutcome>;
  mediaUrl(hostId: RemoteId, attachmentId: RemoteId): string;
  imageSrc?(hostId: RemoteId, attachmentId: RemoteId): ImagePreviewState;
  ensureTickets(hostId: RemoteId, attachmentIds: readonly RemoteId[]): void;
  ensureImagePreviews?(hostId: RemoteId, attachmentIds: readonly RemoteId[]): void;
  retryImagePreview?(hostId: RemoteId, attachmentId: RemoteId): void;
  invalidateImagePreview?(hostId: RemoteId, attachmentId: RemoteId): void;
  downloadToTempFile(hostId: RemoteId, attachment: MessageAttachment): Promise<AttachmentFileDownloadOutcome>;
  openAttachment(hostId: RemoteId, attachment: MessageAttachment): Promise<AttachmentActionOutcome>;
  forwardAttachment(hostId: RemoteId, attachment: MessageAttachment): Promise<AttachmentActionOutcome>;
  subscribe(listener: () => void): () => void;
  clear(): void;
}

export interface AttachmentClientOptions {
  readonly api: WechatApi;
  readonly httpBaseUrl: string;
  readonly credential: AdminCredential;
  readonly now?: () => number;
}

const TICKET_BATCH_SIZE = 20;
const TICKET_EXPIRY_MARGIN_MS = 30_000;
const TICKET_FAIL_COOLDOWN_MS = 10_000;
const DEFAULT_TICKET_LIFETIME_MS = 240_000;
const MAX_BACKGROUND_THUMBS = 2;
const MAX_CACHED_IMAGE_PREVIEWS = 120;
// A stalled background preview must not occupy one of the two slots for a full file timeout.
const THUMB_TIMEOUT_MS = 12_000;
const IMAGE_RETRY_DELAYS_MS = [700, 1_800] as const;
const OPEN_DOCUMENT_TYPES = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx"]);

interface TicketEntry {
  readonly url: string;
  readonly expiresAtMs: number;
}

function extensionOfName(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? name;
  const idx = base.lastIndexOf(".");
  if (idx <= 0 || idx === base.length - 1) return "";
  return base.slice(idx + 1).toLowerCase();
}

function mapUploadError(statusCode: number, code: RemoteErrorCode | null): { code: RemoteErrorCode; message: string } {
  if (code === "method_not_allowed") {
    return { code: "method_not_allowed", message: "当前桌面端版本暂不支持附件收发，请升级桌面端" };
  }
  if (code === "host_offline") {
    return { code: "host_offline", message: "电脑当前离线，无法上传附件" };
  }
  if (code === "unauthorized" || code === "forbidden" || code === "request_expired" || statusCode === 401 || statusCode === 403) {
    return { code: code ?? "unauthorized", message: "登录凭证已失效，请重新连接后重试" };
  }
  if (statusCode === 413) {
    return { code: "invalid_request", message: "单个文件不能超过 5 MB" };
  }
  if (code === "invalid_request" || statusCode === 400) {
    return { code: "invalid_request", message: "不支持该文件类型或文件已损坏" };
  }
  if (code === "backpressure" || statusCode === 429) {
    return { code: "backpressure", message: "传输队列繁忙，请稍后重试" };
  }
  if (code === "rpc_timeout" || statusCode === 504) {
    return { code: "rpc_timeout", message: "上传超时，请重试" };
  }
  return { code: code ?? "internal_error", message: "上传失败，请重试" };
}

function parseJsonBody(raw: unknown): Record<string, unknown> | null {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function createNoopAttachmentClient(): AttachmentClient {
  return {
    upload: async () => ({ ok: false, code: "method_not_allowed", message: "当前会话未配置附件上传服务" }),
    mediaUrl: () => "",
    imageSrc: () => ({ src: "", failed: false }),
    ensureTickets: () => undefined,
    ensureImagePreviews: () => undefined,
    retryImagePreview: () => undefined,
    invalidateImagePreview: () => undefined,
    downloadToTempFile: async () => ({ ok: false, message: "当前会话未配置附件下载服务" }),
    openAttachment: async () => ({ ok: false, message: "当前会话未配置附件打开服务" }),
    forwardAttachment: async () => ({ ok: false, message: "当前会话未配置附件转发服务" }),
    subscribe: () => () => undefined,
    clear: () => undefined
  };
}

export function createAttachmentClient(options: AttachmentClientOptions): AttachmentClient {
  const { api, credential } = options;
  const now = options.now ?? (() => Date.now());
  const baseUrl = options.httpBaseUrl.replace(/\/+$/, "");

  const tickets = new Map<string, TicketEntry>();
  const tempFiles = new Map<string, string>();
  const originalDownloads = new Map<string, Promise<AttachmentFileDownloadOutcome>>();
  const thumbTempFiles = new Map<string, string>();
  // The chat asks for the same newest-first list after every completed download.
  // Keep the last automatic window so evictions don't start the same transfers again.
  let autoPreviewKeys = new Set<string>();
  const thumbFailed = new Set<string>();
  const thumbDecodeErrors = new Map<string, number>();
  const thumbInFlight = new Set<string>();
  const thumbQueue: Array<{ hostId: RemoteId; attachmentId: RemoteId; key: string; attempt: number }> = [];
  const thumbQueuedKeys = new Set<string>();
  const thumbRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Set<string>();
  const failedUntil = new Map<string, number>();
  const listeners = new Set<() => void>();
  let activeThumbDownloads = 0;
  let tappedThumbKey: string | null = null;
  let generation = 0;

  function cacheKey(hostId: RemoteId, attachmentId: RemoteId): string {
    return `${hostId}\0${attachmentId}`;
  }

  function rememberFile(cache: Map<string, string>, key: string, tempFilePath: string): void {
    cache.delete(key);
    cache.set(key, tempFilePath);
    while (cache.size > MAX_CACHED_IMAGE_PREVIEWS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function cancelThumbRetryTimer(key: string): void {
    const timer = thumbRetryTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      thumbRetryTimers.delete(key);
    }
  }

  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function validTicketUrl(hostId: RemoteId, attachmentId: RemoteId): string {
    const entry = tickets.get(cacheKey(hostId, attachmentId));
    if (!entry) return "";
    if (now() >= entry.expiresAtMs - TICKET_EXPIRY_MARGIN_MS) {
      tickets.delete(cacheKey(hostId, attachmentId));
      return "";
    }
    return entry.url;
  }

  function thumbDownloadUrl(ticketUrl: string): string {
    return `${ticketUrl}${ticketUrl.includes("?") ? "&" : "?"}variant=thumb`;
  }

  function enqueueThumb(hostId: RemoteId, attachmentId: RemoteId, attempt: number, front = false): void {
    if (typeof api.downloadFile !== "function") return;
    const key = cacheKey(hostId, attachmentId);
    if (thumbTempFiles.has(key) || thumbInFlight.has(key) || tempFiles.has(key)) return;
    if (thumbQueuedKeys.has(key)) {
      if (front) {
        const index = thumbQueue.findIndex(job => job.key === key);
        if (index > 0) thumbQueue.unshift(...thumbQueue.splice(index, 1));
      }
      return;
    }
    thumbQueuedKeys.add(key);
    const entry = { hostId, attachmentId, key, attempt };
    if (front) {
      thumbQueue.unshift(entry);
    } else {
      thumbQueue.push(entry);
    }
  }

  function scheduleThumbRetry(hostId: RemoteId, attachmentId: RemoteId, key: string, nextAttempt: number, startGen: number): void {
    cancelThumbRetryTimer(key);
    const delayMs = IMAGE_RETRY_DELAYS_MS[Math.min(nextAttempt - 1, IMAGE_RETRY_DELAYS_MS.length - 1)] ?? 1_800;
    const timer = setTimeout(() => {
      thumbRetryTimers.delete(key);
      if (startGen !== generation) return;
      enqueueThumb(hostId, attachmentId, nextAttempt, false);
      client.ensureTickets(hostId, [attachmentId]);
      pumpImageQueue();
    }, delayMs);
    thumbRetryTimers.set(key, timer);
  }

  async function runThumbDownload(
    job: { hostId: RemoteId; attachmentId: RemoteId; key: string; attempt: number },
    ticketUrl: string,
    startGen: number
  ): Promise<void> {
    const { hostId, attachmentId, key, attempt } = job;
    activeThumbDownloads += 1;
    thumbInFlight.add(key);
    try {
      let res = await api.downloadFile!({
        url: thumbDownloadUrl(ticketUrl),
        timeout: THUMB_TIMEOUT_MS
      });
      if (res.statusCode === 401 && startGen === generation) {
        tickets.delete(key);
        await requestTicketsBatch(hostId, [attachmentId], startGen);
        const refreshed = validTicketUrl(hostId, attachmentId);
        if (refreshed && startGen === generation) {
          res = await api.downloadFile!({
            url: thumbDownloadUrl(refreshed),
            timeout: THUMB_TIMEOUT_MS
          });
        }
      }
      if (startGen !== generation) return;
      if (res.statusCode === 200 && res.tempFilePath) {
        thumbFailed.delete(key);
        rememberFile(thumbTempFiles, key, res.tempFilePath);
        notify();
        return;
      }
      const retryable = res.statusCode === 429 || res.statusCode === 502 || res.statusCode === 503 || res.statusCode === 504 || res.statusCode === 0;
      if (retryable && attempt < IMAGE_RETRY_DELAYS_MS.length) {
        scheduleThumbRetry(hostId, attachmentId, key, attempt + 1, startGen);
        return;
      }
      thumbFailed.add(key);
      notify();
    } catch {
      if (startGen !== generation) return;
      if (attempt < IMAGE_RETRY_DELAYS_MS.length) {
        scheduleThumbRetry(hostId, attachmentId, key, attempt + 1, startGen);
      } else {
        thumbFailed.add(key);
        notify();
      }
    } finally {
      if (startGen === generation) {
        thumbInFlight.delete(key);
        activeThumbDownloads -= 1;
        pumpImageQueue();
      }
    }
  }

  function pumpImageQueue(): void {
    if (typeof api.downloadFile !== "function") return;
    const startGen = generation;
    let index = 0;
    while (index < thumbQueue.length) {
      const job = thumbQueue[index];
      // Allow one foreground transfer when both background slots are occupied. Repeated
      // taps on an active job still share the same download.
      if (activeThumbDownloads >= MAX_BACKGROUND_THUMBS &&
          (activeThumbDownloads > MAX_BACKGROUND_THUMBS || tappedThumbKey !== job.key)) break;
      if (thumbTempFiles.has(job.key) || thumbInFlight.has(job.key) || tempFiles.has(job.key)) {
        thumbQueue.splice(index, 1);
        thumbQueuedKeys.delete(job.key);
        continue;
      }
      const url = validTicketUrl(job.hostId, job.attachmentId);
      if (!url) {
        if (inFlight.has(job.key)) {
          index += 1;
          continue;
        }
        // Ticket minting already failed or wasn't triggered yet.
        const cooldown = failedUntil.get(job.key);
        if (cooldown !== undefined && now() < cooldown) {
          thumbQueue.splice(index, 1);
          thumbQueuedKeys.delete(job.key);
          thumbFailed.add(job.key);
          notify();
          continue;
        }
        client.ensureTickets(job.hostId, [job.attachmentId]);
        index += 1;
        continue;
      }
      thumbQueue.splice(index, 1);
      thumbQueuedKeys.delete(job.key);
      if (tappedThumbKey === job.key) tappedThumbKey = null;
      void runThumbDownload(job, url, startGen);
    }
  }

  async function requestTicketsBatch(hostId: RemoteId, attachmentIds: readonly RemoteId[], startGen: number): Promise<void> {
    const keys = attachmentIds.map((attId) => cacheKey(hostId, attId));
    for (const key of keys) {
      inFlight.add(key);
    }

    const markFailed = () => {
      const cooldown = now() + TICKET_FAIL_COOLDOWN_MS;
      let anyThumbFailed = false;
      for (const key of keys) {
        if (!tickets.has(key)) {
          failedUntil.set(key, cooldown);
          if (thumbQueuedKeys.has(key)) {
            thumbFailed.add(key);
            anyThumbFailed = true;
          }
        }
      }
      if (anyThumbFailed) {
        for (let i = thumbQueue.length - 1; i >= 0; i -= 1) {
          if (thumbFailed.has(thumbQueue[i].key)) {
            thumbQueuedKeys.delete(thumbQueue[i].key);
            thumbQueue.splice(i, 1);
          }
        }
        notify();
      }
    };

    try {
      const sendRequest = async (token: string) =>
        api.request<{ tickets?: Record<string, string>; expiresAt?: string }>({
          url: `${baseUrl}/v1/media/tickets`,
          method: "POST",
          header: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json"
          },
          data: { hostId, attachmentIds: [...attachmentIds] },
          timeout: 15_000
        });

      let token = credential.getAccessToken();
      if (!token) {
        markFailed();
        return;
      }

      let res = await sendRequest(token);
      if (res.statusCode === 401) {
        const refreshed = await credential.handleAuthRejected("unauthorized");
        const nextToken = credential.getAccessToken();
        if (refreshed && nextToken && startGen === generation) {
          token = nextToken;
          res = await sendRequest(token);
        }
      }

      if (startGen !== generation) return;
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const body = parseJsonBody(res.data);
        const ticketMap = body?.tickets;
        const parsedExpiry = typeof body?.expiresAt === "string" ? Date.parse(body.expiresAt) : Number.NaN;
        const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : now() + DEFAULT_TICKET_LIFETIME_MS;
        let updated = false;
        if (ticketMap !== null && typeof ticketMap === "object" && !Array.isArray(ticketMap)) {
          for (const attId of attachmentIds) {
            const ticket = (ticketMap as Record<string, unknown>)[attId];
            if (typeof ticket === "string" && ticket.length > 0) {
              const key = cacheKey(hostId, attId);
              failedUntil.delete(key);
              tickets.set(key, {
                url: `${baseUrl}/v1/media?ticket=${encodeURIComponent(ticket)}`,
                expiresAtMs
              });
              updated = true;
            }
          }
        }
        if (updated) {
          notify();
        } else {
          markFailed();
        }
      } else {
        markFailed();
      }
    } catch {
      if (startGen === generation) markFailed();
    } finally {
      if (startGen === generation) {
        for (const key of keys) inFlight.delete(key);
        pumpImageQueue();
      }
    }
  }

  async function downloadFile(hostId: RemoteId, attachment: MessageAttachment): Promise<AttachmentFileDownloadOutcome> {
    if (typeof api.downloadFile !== "function") {
      return { ok: false, message: "当前微信基础库不支持下载文件" };
    }
    const key = cacheKey(hostId, attachment.attachmentId);
    const startGen = generation;
    let url = validTicketUrl(hostId, attachment.attachmentId);
    if (!url) {
      await requestTicketsBatch(hostId, [attachment.attachmentId], startGen);
      url = validTicketUrl(hostId, attachment.attachmentId);
    }
    if (startGen !== generation || !url) {
      return { ok: false, message: "无法获取文件访问凭据，请确认电脑在线" };
    }

    try {
      let res = await api.downloadFile({ url, timeout: DEFAULT_TRANSFER_TIMEOUT_MS });
      if (res.statusCode === 401 && startGen === generation) {
        tickets.delete(key);
        await requestTicketsBatch(hostId, [attachment.attachmentId], startGen);
        const refreshedUrl = validTicketUrl(hostId, attachment.attachmentId);
        if (startGen === generation && refreshedUrl) {
          res = await api.downloadFile({ url: refreshedUrl, timeout: DEFAULT_TRANSFER_TIMEOUT_MS });
        }
      }
      if (startGen !== generation) return { ok: false, message: "电脑连接已切换" };
      if (res.statusCode === 200 && res.tempFilePath) {
        rememberFile(tempFiles, key, res.tempFilePath);
        return { ok: true, tempFilePath: res.tempFilePath };
      }
      if (res.statusCode === 404) {
        return { ok: false, message: "主机上的原文件已不存在或超出授权工作区" };
      }
      if (res.statusCode === 503) {
        return { ok: false, message: "电脑当前离线，无法获取文件" };
      }
      return { ok: false, message: "文件下载失败，请稍后重试" };
    } catch (err) {
      return { ok: false, message: safeMessage(err) || "文件下载失败" };
    }
  }

  async function openOrForward(
    hostId: RemoteId,
    attachment: MessageAttachment,
    mode: "open" | "forward"
  ): Promise<AttachmentActionOutcome> {
    const downloaded = await client.downloadToTempFile(hostId, attachment);
    if (!downloaded.ok) {
      return downloaded;
    }
    const filePath = downloaded.tempFilePath;
    if (mode === "open") {
      const ext = extensionOfName(attachment.name);
      if (OPEN_DOCUMENT_TYPES.has(ext) && typeof api.openDocument === "function") {
        try {
          await api.openDocument({ filePath, fileType: ext, showMenu: true });
          return { ok: true };
        } catch (err) {
          return { ok: false, message: safeMessage(err) || "打开文件失败" };
        }
      }
    }
    if (typeof api.shareFileMessage === "function") {
      try {
        await api.shareFileMessage({ filePath, fileName: attachment.name });
        return { ok: true };
      } catch (err) {
        return { ok: false, message: safeMessage(err) || "转发文件失败" };
      }
    }
    return {
      ok: false,
      message: mode === "open" ? "当前微信版本暂不支持预览该格式，请更新微信后使用转发打开" : "当前微信基础库版本暂不支持转发文件"
    };
  }

  const client: AttachmentClient = {
    async upload({ hostId, file }) {
      if (typeof api.uploadFile !== "function") {
        return { ok: false, code: "method_not_allowed", message: "当前微信基础库不支持上传附件" };
      }
      if (file.mimeType?.startsWith("video/")) {
        return { ok: false, code: "invalid_request", message: "暂不支持视频文件，请选择图片或文档" };
      }
      if (!file.path || file.size > MAX_ATTACHMENT_BYTES) {
        return { ok: false, code: "invalid_request", message: "单个文件不能超过 5 MB" };
      }

      const startGen = generation;
      const runUpload = async (token: string) =>
        api.uploadFile!({
          url: `${baseUrl}/v1/attachments/upload`,
          filePath: file.path,
          name: "file",
          header: {
            Authorization: `Bearer ${token}`,
            "X-Host-Id": hostId,
            "X-File-Name": encodeURIComponent(file.name),
            "X-Declared-Size": String(Math.max(0, Math.floor(file.size))),
            ...(file.mimeType ? { "X-File-Mime": file.mimeType } : {})
          },
          timeout: DEFAULT_TRANSFER_TIMEOUT_MS
        });

      const initialToken = credential.getAccessToken();
      if (!initialToken) {
        return { ok: false, code: "unauthorized", message: "登录状态已失效，请重新连接" };
      }

      try {
        let res = await runUpload(initialToken);
        if (res.statusCode === 401) {
          const refreshed = await credential.handleAuthRejected("unauthorized");
          const nextToken = credential.getAccessToken();
          if (refreshed && nextToken && startGen === generation) {
            res = await runUpload(nextToken);
          }
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const body = parseJsonBody(res.data);
          const picked = body ? pickMessageAttachment(body.attachment) : null;
          if (!picked) {
            return { ok: false, code: "internal_error", message: "服务端返回的附件信息无效" };
          }
          if (startGen === generation && picked.kind === "image" && /^image\/(jpeg|png|webp|gif)$/i.test(picked.mimeType)) {
            // This is the exact local file uploaded, including any compression done by the picker.
            rememberFile(tempFiles, cacheKey(hostId, picked.attachmentId), file.path);
          }
          return { ok: true, attachment: picked };
        }
        const errBody = parseJsonBody(res.data);
        const rawCode = typeof errBody?.code === "string" ? (errBody.code as RemoteErrorCode) : null;
        const mapped = mapUploadError(res.statusCode, rawCode);
        return { ok: false, code: mapped.code, message: mapped.message };
      } catch (err) {
        return { ok: false, code: "internal_error", message: safeMessage(err) || "网络异常，上传失败" };
      }
    },

    mediaUrl(hostId, attachmentId) {
      return validTicketUrl(hostId, attachmentId);
    },

    imageSrc(hostId, attachmentId) {
      const key = cacheKey(hostId, attachmentId);
      const cachedThumb = thumbTempFiles.get(key);
      const originalSrc = tempFiles.get(key);
      if (originalSrc) {
        return { src: cachedThumb ?? originalSrc, originalSrc, failed: false };
      }
      if (cachedThumb || thumbFailed.has(key)) {
        return { src: cachedThumb ?? "", failed: !cachedThumb, originalStatus: originalDownloads.has(key) ? "loading" : "available" };
      }
      if (typeof api.downloadFile !== "function") {
        return { src: validTicketUrl(hostId, attachmentId), failed: false };
      }
      const pending = thumbQueuedKeys.has(key) || thumbInFlight.has(key) || thumbRetryTimers.has(key);
      return { src: "", failed: false, deferred: !pending };
    },

    ensureTickets(hostId, attachmentIds) {
      if (!hostId || attachmentIds.length === 0) return;
      const nowMs = now();
      const missing: RemoteId[] = [];
      const seen = new Set<RemoteId>();
      for (const attId of attachmentIds) {
        if (!attId || seen.has(attId)) continue;
        seen.add(attId);
        const key = cacheKey(hostId, attId);
        if (validTicketUrl(hostId, attId)) continue;
        if (inFlight.has(key)) continue;
        const cooldown = failedUntil.get(key);
        if (cooldown !== undefined && nowMs < cooldown) continue;
        missing.push(attId);
      }
      if (missing.length === 0) return;

      const startGen = generation;
      for (let i = 0; i < missing.length; i += TICKET_BATCH_SIZE) {
        const batch = missing.slice(i, i + TICKET_BATCH_SIZE);
        void requestTicketsBatch(hostId, batch, startGen);
      }
    },

    ensureImagePreviews(hostId, attachmentIds) {
      if (!hostId) return;
      if (typeof api.downloadFile !== "function") return client.ensureTickets(hostId, attachmentIds);
      const nextWindow = new Set<string>();
      const missing: RemoteId[] = [];
      for (const attId of attachmentIds) {
        if (nextWindow.size >= MAX_CACHED_IMAGE_PREVIEWS) break;
        if (!attId) continue;
        const key = cacheKey(hostId, attId);
        if (tempFiles.has(key) || nextWindow.has(key)) continue;
        nextWindow.add(key);
        if (autoPreviewKeys.has(key) || thumbTempFiles.has(key) || thumbFailed.has(key) || thumbRetryTimers.has(key)) continue;
        missing.push(attId);
        enqueueThumb(hostId, attId, 0, false);
      }
      autoPreviewKeys = nextWindow;
      client.ensureTickets(hostId, missing);
      pumpImageQueue();
    },

    retryImagePreview(hostId, attachmentId) {
      if (!hostId || !attachmentId) return;
      const key = cacheKey(hostId, attachmentId);
      if (thumbInFlight.has(key)) return;
      tappedThumbKey = key;
      cancelThumbRetryTimer(key);
      thumbTempFiles.delete(key);
      thumbFailed.delete(key);
      thumbDecodeErrors.delete(key);
      failedUntil.delete(key);
      enqueueThumb(hostId, attachmentId, 0, true);
      client.ensureTickets(hostId, [attachmentId]);
      notify();
      pumpImageQueue();
    },

    invalidateImagePreview(hostId, attachmentId) {
      if (!hostId || !attachmentId) return;
      const key = cacheKey(hostId, attachmentId);
      cancelThumbRetryTimer(key);
      tempFiles.delete(key);
      thumbTempFiles.delete(key);
      const count = (thumbDecodeErrors.get(key) ?? 0) + 1;
      thumbDecodeErrors.set(key, count);
      if (count > 1) {
        thumbFailed.add(key);
        notify();
        return;
      }
      thumbFailed.delete(key);
      tickets.delete(key);
      failedUntil.delete(key);
      client.ensureTickets(hostId, [attachmentId]);
      enqueueThumb(hostId, attachmentId, 0, true);
      notify();
      pumpImageQueue();
    },

    async downloadToTempFile(hostId, attachment) {
      const key = cacheKey(hostId, attachment.attachmentId);
      const cached = tempFiles.get(key);
      if (cached && (attachment.kind === "image" || validTicketUrl(hostId, attachment.attachmentId))) {
        return { ok: true, tempFilePath: cached };
      }
      if (attachment.kind !== "image") return downloadFile(hostId, attachment);
      const active = originalDownloads.get(key);
      if (active) return active;
      const download = downloadFile(hostId, attachment);
      originalDownloads.set(key, download);
      notify();
      try {
        return await download;
      } finally {
        if (originalDownloads.get(key) === download) {
          originalDownloads.delete(key);
          notify();
        }
      }
    },

    openAttachment(hostId, attachment) {
      return openOrForward(hostId, attachment, "open");
    },

    forwardAttachment(hostId, attachment) {
      return openOrForward(hostId, attachment, "forward");
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    clear() {
      generation += 1;
      for (const timer of thumbRetryTimers.values()) {
        clearTimeout(timer);
      }
      thumbRetryTimers.clear();
      tickets.clear();
      tempFiles.clear();
      originalDownloads.clear();
      thumbTempFiles.clear();
      autoPreviewKeys.clear();
      thumbFailed.clear();
      thumbDecodeErrors.clear();
      thumbInFlight.clear();
      activeThumbDownloads = 0;
      tappedThumbKey = null;
      thumbQueue.length = 0;
      thumbQueuedKeys.clear();
      inFlight.clear();
      failedUntil.clear();
      notify();
    }
  };

  return client;
}

export function mimeFromFileName(name: string): string {
  const ext = extensionOfName(name);
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "pdf":
      return "application/pdf";
    case "md":
      return "text/markdown";
    case "json":
      return "application/json";
    case "csv":
      return "text/csv";
    case "doc":
      return "application/msword";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "xls":
      return "application/vnd.ms-excel";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "ppt":
      return "application/vnd.ms-powerpoint";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    default:
      return "text/plain";
  }
}

export function kindFromFileName(name: string): "image" | "document" | "code" {
  const ext = extensionOfName(name);
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) return "image";
  if (["ts", "tsx", "js", "jsx", "py", "rs", "go", "java", "php", "html", "css", "scss", "yaml", "yml", "toml", "xml", "sh"].includes(ext)) {
    return "code";
  }
  return "document";
}

export const DEMO_ATTACHMENT_CAP = MAX_MESSAGE_ATTACHMENTS;
