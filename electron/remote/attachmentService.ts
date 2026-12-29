import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_TRANSFER_TIMEOUT_MS,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  REMOTE_ID_RE,
  type AttachmentKind,
  type AttachmentTransferParams,
  type AttachmentTransferResult,
  type MessageAttachment
} from "@freebuddy/protocol/remote";
import {
  canServeAttachmentPath,
  discardManagedAttachmentIfUnreferenced,
  getManagedAttachmentsDir,
  prepareAttachmentFiles,
  resolveManagedBufferAttachment
} from "../cli/attachments.js";
import type { ChatAttachment, ConversationMessage } from "../cli/conversations.js";
import { getSetting, setSetting } from "../cli/settings.js";
import { electronModule } from "../shared/electronModule.js";
import { isPathWithinRoots } from "../shared/workspaceRoots.js";
import { validateRelayEndpoint } from "./relayClient.js";

const ATTACHMENT_SECRET_SETTING = "cloudRemote.attachmentSecret.v1";
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/;
const STAGED_TTL_MS = 30 * 60_000;
const MAX_PERSISTED_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_KNOWN_ATTACHMENTS = 4_096;
const RASTER_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const GENERATED_MEDIA_DIR_NAME = "generated";
const FALLBACK_MANAGED_DIR_NAME = "freebuddy-remote-managed-attachments";
const GENERATED_MEDIA_MAX_FILES = 256;
const GENERATED_MEDIA_KEEP_FILES = 200;
const MAX_INLINE_IMAGE_BASE64_CHARS = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 64;
const MAX_TOOL_INPUT_SCAN_CHARS = 65_536;
const DATA_IMAGE_URL_SOURCE = "data:image\\/(?:png|jpeg|jpg|webp|gif|bmp);base64,[A-Za-z0-9+/=]+";
const IMAGE_PATH_EXT_SOURCE = "png|jpe?g|webp|gif|bmp|svg";
const READ_TOOL_NAME_RE = /^(read|view|cat|ls|list|glob|grep|find|search|stat)(?:[_\-\s]|$)/i;
// A protocol-relative URL in agent output is also a Windows network share
// path. Even realpathSync on an unreachable share can stall Electron's UI.
const NETWORK_PATH_RE = /^[\\/]{2}/;

/** Raster magic bytes plus BMP, used only for agent-generated inline images. */
function detectGeneratedImageMagic(buffer: Buffer): { ext: string; mime: string } | null {
  const raster = detectRasterImageMagic(buffer);
  if (raster) return raster;
  if (buffer.length >= 26 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return { ext: "bmp", mime: "image/bmp" };
  }
  return null;
}

/**
 * Tools that only read or search existing files. Images they surface (for example
 * a user upload being inspected) are inputs, never agent-generated deliverables.
 */
function isReadOrSearchTool(tool?: unknown, toolKind?: unknown): boolean {
  if (toolKind === "read" || toolKind === "search" || toolKind === "delete") return true;
  return typeof tool === "string" && READ_TOOL_NAME_RE.test(tool.trim());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function detectRasterImageMagic(buffer: Buffer): { ext: string; mime: string } | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { ext: "png", mime: "image/png" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (
    buffer.length >= 6 &&
    (buffer.toString("ascii", 0, 6) === "GIF87a" || buffer.toString("ascii", 0, 6) === "GIF89a")
  ) {
    return { ext: "gif", mime: "image/gif" };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  return null;
}

function normalizeIncomingAttachmentMeta(input: { name: string; mimeType?: string; data: Buffer }): {
  name: string;
  mimeType: string;
} {
  const fallbackMime = input.mimeType || "application/octet-stream";
  const rawMime = fallbackMime.toLowerCase().split(";")[0].trim();
  const magic = detectRasterImageMagic(input.data);
  if (!magic) {
    return { name: input.name, mimeType: fallbackMime };
  }
  const mimeCompatible = !rawMime || rawMime === "application/octet-stream" || rawMime.startsWith("image/");
  if (!mimeCompatible) {
    return { name: input.name, mimeType: fallbackMime };
  }
  const baseName = input.name.trim();
  const lastDot = baseName.lastIndexOf(".");
  const ext = lastDot > 0 && lastDot < baseName.length - 1 ? baseName.slice(lastDot + 1).toLowerCase() : "";
  if (ext && !RASTER_IMAGE_EXTENSIONS.has(ext)) {
    return { name: input.name, mimeType: fallbackMime };
  }
  const nextName = ext ? `${baseName.slice(0, lastDot + 1)}${magic.ext}` : `${baseName || "image"}.${magic.ext}`;
  return { name: nextName, mimeType: magic.mime };
}

const SERVEABLE_MEDIA_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "bmp",
  "avif",
  "heic",
  "heif",
  "ico",
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "mp4",
  "webm"
]);

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml"
};

const DOCUMENT_MIME: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  log: "text/plain",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar"
};

const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "rs",
  "go",
  "java",
  "php",
  "html",
  "css",
  "scss",
  "yaml",
  "yml",
  "toml",
  "xml",
  "sh"
]);

const ASSISTANT_DELIVERABLE_EXTENSIONS = new Set([
  ...Object.keys(IMAGE_MIME),
  "md",
  "pdf",
  "csv",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "zip",
  "tar",
  "gz",
  "7z",
  "rar"
]);

export class RemoteAttachmentInvalidError extends Error {
  constructor(message = "Invalid attachment transfer request") {
    super(message);
    this.name = "RemoteAttachmentInvalidError";
  }
}

export class RemoteAttachmentNotFoundError extends Error {
  constructor(message = "Attachment was not found") {
    super(message);
    this.name = "RemoteAttachmentNotFoundError";
  }
}

interface StagedAttachmentEntry {
  attachment: MessageAttachment;
  realPath: string;
  extension: string;
  createdAt: number;
}

interface KnownAttachmentEntry {
  realPath: string;
  name: string;
  kind: AttachmentKind;
  mimeType: string;
  extension: string;
  managed: boolean;
  roots: string[];
}

export interface RasterizedImageResult {
  data: Buffer;
  ext: "png" | "jpg";
  mimeType: "image/png" | "image/jpeg";
}

export interface RemoteAttachmentServiceOptions {
  now?: () => number;
  /** Optional override directory for staging uploaded buffers in Node unit tests. */
  managedDir?: string;
  /** Optional SVG-to-raster converter override for unit tests outside Electron. */
  rasterizeSvg?: (svgBuffer: Buffer) => Promise<RasterizedImageResult | null>;
  /** Optional image thumbnail generator override for unit tests outside Electron. */
  createThumbnail?: (sourceBuffer: Buffer, sourceMime: string) => Promise<RasterizedImageResult | null>;
}

export interface AttachmentProjectionContext {
  cwd?: string;
  workspaceRoots?: readonly string[];
}

export interface ExecuteAttachmentTransferInput {
  relayEndpoint: string;
  development?: boolean;
  params: AttachmentTransferParams;
  rehydrate?: () => void;
  timeoutMs?: number;
  httpRequestFn?: typeof http.request;
  httpsRequestFn?: typeof https.request;
}

export function classifyAttachmentExtension(
  extension: string
): { kind: AttachmentKind; mimeType: string } | null {
  const ext = extension.trim().toLowerCase().replace(/^\./, "");
  if (!ext) return null;
  if (IMAGE_MIME[ext]) return { kind: "image", mimeType: IMAGE_MIME[ext] };
  if (DOCUMENT_MIME[ext]) return { kind: "document", mimeType: DOCUMENT_MIME[ext] };
  if (CODE_EXTENSIONS.has(ext)) return { kind: "code", mimeType: "text/plain" };
  return null;
}

function sanitizeAttachmentName(raw: string, fallback = "attachment"): string {
  const normalized = path.basename(raw.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim();
  const value = normalized || fallback;
  const chars = Array.from(value);
  if (chars.length <= 120) return value;
  const ext = path.extname(value);
  const extChars = Array.from(ext);
  if (ext && extChars.length < 24) {
    const stem = chars.slice(0, 120 - extChars.length).join("");
    return `${stem}${ext}`;
  }
  return chars.slice(0, 120).join("");
}

function normalizeAttachmentMime(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_TYPE_RE.test(cleaned) ? cleaned : fallback;
}

function formatAttachmentBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) return `${Math.round(value)} B`;
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} ${units[unitIndex]}`;
}

export function composeRemotePromptWithAttachments(
  content: string,
  attachments: readonly ChatAttachment[]
): string {
  if (attachments.length === 0) return content;
  const body = content.trim() || "请查看这些附件。";
  const lines = attachments.map((attachment) => {
    const mime = attachment.mimeType || attachment.extension || attachment.kind;
    const size = typeof attachment.size === "number" ? `, ${formatAttachmentBytes(attachment.size)}` : "";
    return `- ${attachment.name} (${mime}${size}): ${attachment.path}`;
  });
  return `用户消息：\n${body}\n\n附件：\n${lines.join("\n")}`;
}

function normalizeCandidateRoots(context?: AttachmentProjectionContext): string[] {
  const candidates = [...(context?.workspaceRoots ?? []), ...(context?.cwd ? [context.cwd] : [])];
  const roots: string[] = [];
  for (const entry of candidates) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    try {
      const resolved = path.resolve(entry);
      if (!roots.includes(resolved)) roots.push(resolved);
    } catch {
      /* ignore invalid root */
    }
  }
  return roots;
}

function decodeMarkdownTarget(rawTarget: string): string {
  let target = rawTarget.trim();
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  if (!target || target.startsWith("#")) return "";
  const lower = target.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("mailto:") || lower.startsWith("data:")) {
    return "";
  }
  if (lower.startsWith("freebuddy-file://")) {
    try {
      const parsed = new URL(target);
      return parsed.searchParams.get("path")?.trim() ?? "";
    } catch {
      return "";
    }
  }
  if (lower.startsWith("/api/attachment?")) {
    try {
      const parsed = new URL(target, "http://local.invalid");
      const filePath = parsed.searchParams.get("path")?.trim() ?? "";
      return /^\/[A-Za-z]:[\\/]/.test(filePath) ? filePath.slice(1) : filePath;
    } catch {
      return "";
    }
  }
  if (lower.startsWith("file://")) {
    try {
      const parsed = new URL(target);
      parsed.hash = "";
      parsed.search = "";
      return fileURLToPath(parsed);
    } catch {
      return "";
    }
  }
  const hashIndex = target.indexOf("#");
  if (hashIndex > 0) target = target.slice(0, hashIndex);
  const queryIndex = target.indexOf("?");
  if (queryIndex > 0) target = target.slice(0, queryIndex);
  if (/%[0-9A-Fa-f]{2}/.test(target)) {
    try {
      target = decodeURIComponent(target);
    } catch {
      /* keep unescaped path if malformed escape appears */
    }
  }
  return target.trim();
}

function resolveCandidateFilePath(rawPath: string, cwd?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || NETWORK_PATH_RE.test(trimmed)) return "";
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("freebuddy-file://") ||
    lower.startsWith("file://") ||
    lower.startsWith("/api/attachment?")
  ) {
    return decodeMarkdownTarget(trimmed);
  }
  // Any other URI scheme (http, data, custom MCP schemes) is never a local file.
  if (/^[a-z][a-z0-9+.-]+:/i.test(trimmed)) {
    return "";
  }
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const rest = trimmed.slice(2);
    return rest ? path.join(os.homedir(), rest) : "";
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  const root = cwd?.trim();
  if (!root) return "";
  const rel = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!rel || rel === ".." || rel.startsWith("../") || rel.includes("/../")) {
    return "";
  }
  return path.resolve(root, rel);
}

interface RawAttachmentCandidate {
  filePath: string;
  displayName?: string;
  mimeType?: string;
  extension?: string;
  managed: boolean;
  allowZeroBytes: boolean;
  /** Only accept files modified at or after this time (tool/command output heuristics). */
  minMtimeMs?: number;
  /** Never treat a user's own top-level managed upload as an agent deliverable. */
  excludeUserUploads?: boolean;
  /** True for candidates inferred from assistant content/tool output rather than explicit message.attachments. */
  deliverableOnly?: boolean;
}

interface MaterializedInlineImage {
  filePath: string;
  fileUri: string;
  mimeType: string;
  extension: string;
}

type InlineImageMaterializer = (input: { data: string; mimeType?: string; name?: string }) => MaterializedInlineImage | null;

interface TextScanOptions {
  /** Markdown links may reference any deliverable; when true only images are accepted. */
  imagesOnly: boolean;
  minMtimeMs?: number;
  excludeUserUploads?: boolean;
}

interface DeliverableScanOptions {
  freshCutoffMs?: number;
  materialize?: InlineImageMaterializer;
}

function isImageFilePath(filePath: string): boolean {
  return Boolean(IMAGE_MIME[path.extname(filePath).slice(1).toLowerCase()]);
}

function nameWithExtension(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed && path.extname(trimmed).length > 1) return trimmed;
  }
  return undefined;
}

/**
 * Extract local file references from free text, mirroring the forms the desktop
 * renderer turns into image previews: Markdown links/images, inline data URLs,
 * backtick-wrapped paths, file:// and /api/attachment URLs, and bare absolute
 * POSIX, home-relative, or Windows image paths.
 */
function collectTextDeliverableCandidates(
  text: string,
  cwd: string | undefined,
  options: TextScanOptions,
  materialize?: InlineImageMaterializer
): RawAttachmentCandidate[] {
  const candidates: RawAttachmentCandidate[] = [];
  if (!text) return candidates;
  const filters = {
    ...(options.minMtimeMs !== undefined ? { minMtimeMs: options.minMtimeMs } : {}),
    ...(options.excludeUserUploads ? { excludeUserUploads: true } : {})
  };
  const pushTarget = (rawTarget: string, displayName: string | undefined, requireImage: boolean, applyFilters = true) => {
    const resolved = resolveCandidateFilePath(rawTarget, cwd);
    if (!resolved) return;
    if (requireImage && !isImageFilePath(resolved)) return;
    candidates.push({
      filePath: resolved,
      ...(displayName ? { displayName } : {}),
      managed: false,
      allowZeroBytes: false,
      ...(applyFilters ? filters : {})
    });
  };

  let rest = text;

  // 1. Inline data URLs are materialized to content-addressed generated media.
  if (rest.includes("data:image/")) {
    rest = rest.replace(new RegExp(DATA_IMAGE_URL_SOURCE, "gi"), (match) => {
      const materialized = materialize?.({ data: match });
      if (materialized) {
        candidates.push({ filePath: materialized.filePath, managed: true, allowZeroBytes: false });
      }
      return " ";
    });
  }

  // 2. Markdown links and images: an explicit presentation by the author.
  rest = rest.replace(
    /!?\[([^\]]*)\]\((<[^>]+>|[^\s)]+(?:\([^\s)]*\)[^\s)]*)*)(?:\s+"[^"]*")?\)/g,
    (_match, label: string, rawTarget: string) => {
      const target = decodeMarkdownTarget(rawTarget ?? "");
      if (target) pushTarget(target, label?.trim() || undefined, options.imagesOnly, options.imagesOnly);
      return " ";
    }
  );

  // 3. Web URLs never reference local files; blank them so their path segments
  // cannot be mistaken for absolute local paths below.
  rest = rest.replace(/https?:\/\/[^\s`'"<>)\]]+/gi, " ");

  // 4. Backtick-enclosed image paths (absolute, ~/, file://, or workspace-relative).
  rest = rest.replace(
    new RegExp("`([^`\\r\\n]+?\\.(?:" + IMAGE_PATH_EXT_SOURCE + ")(?:[?#][^`\\r\\n]*)?)`", "gi"),
    (_match, src: string) => {
      const target = decodeMarkdownTarget(src);
      if (target) pushTarget(target, undefined, true);
      return " ";
    }
  );

  // 5. Bare file:// and /api/attachment URLs.
  rest = rest.replace(
    new RegExp("file:\\/\\/\\/[^\\s`'\"<>()\\]]+?\\.(?:" + IMAGE_PATH_EXT_SOURCE + ")(?![A-Za-z0-9])", "gi"),
    (src: string) => {
      const target = decodeMarkdownTarget(src);
      if (target) pushTarget(target, undefined, true);
      return " ";
    }
  );
  rest = rest.replace(/\/api\/attachment\?path=[^\s`'"<>()\]]+/gi, (src: string) => {
    const target = decodeMarkdownTarget(src);
    if (target) pushTarget(target, undefined, true);
    return " ";
  });

  // 6. Bare absolute POSIX, home-relative, and Windows image paths.
  const barePathRe = new RegExp(
    "(?<![\\p{L}\\p{N}_.\\-/\\\\~])(?:~?\\/|[A-Za-z]:[\\\\/])[^\\s`'\"<>()\\[\\]{}，。；：！？、]+?\\.(?:" +
      IMAGE_PATH_EXT_SOURCE +
      ")(?![\\p{L}\\p{N}_])",
    "giu"
  );
  for (const match of rest.matchAll(barePathRe)) {
    pushTarget(match[0], undefined, true);
  }

  return candidates;
}

function collectContentBlockCandidates(
  record: Record<string, unknown>,
  cwd: string | undefined,
  options: DeliverableScanOptions
): RawAttachmentCandidate[] {
  const blockType = record.blockType;
  if (blockType !== "image" && blockType !== "resource_link" && blockType !== "resource") return [];
  const displayName = nameWithExtension(record.name, record.title);
  const mimeType = typeof record.mimeType === "string" ? record.mimeType.toLowerCase() : "";
  if (typeof record.uri === "string" && record.uri.trim()) {
    const resolved = resolveCandidateFilePath(record.uri, cwd);
    if (resolved) {
      return [{
        filePath: resolved,
        ...(displayName ? { displayName } : {}),
        managed: false,
        allowZeroBytes: false,
        excludeUserUploads: true
      }];
    }
  }
  if (
    typeof record.data === "string" &&
    record.data.length > 0 &&
    (blockType === "image" || mimeType.startsWith("image/"))
  ) {
    const materialized = options.materialize?.({
      data: record.data,
      mimeType: mimeType || undefined,
      name: displayName
    });
    return materialized
      ? [{ filePath: materialized.filePath, ...(displayName ? { displayName } : {}), managed: true, allowZeroBytes: false }]
      : [];
  }
  if (typeof record.text === "string" && record.text) {
    return collectTextDeliverableCandidates(record.text, cwd, {
      imagesOnly: true,
      minMtimeMs: options.freshCutoffMs,
      excludeUserUploads: true
    }, options.materialize);
  }
  return [];
}

function stringifyToolInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input.slice(0, MAX_TOOL_INPUT_SCAN_CHARS);
  try {
    return (JSON.stringify(input) ?? "").slice(0, MAX_TOOL_INPUT_SCAN_CHARS);
  } catch {
    return "";
  }
}

function collectAssistantDeliverableCandidates(
  storedContent: string,
  cwd?: string,
  options: DeliverableScanOptions = {}
): RawAttachmentCandidate[] {
  if (
    storedContent.length > MAX_PERSISTED_STREAM_BYTES ||
    Buffer.byteLength(storedContent) > MAX_PERSISTED_STREAM_BYTES
  ) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(storedContent);
  } catch {
    // Older plain-text assistant rows may also carry links or paths to deliverables.
    return collectTextDeliverableCandidates(storedContent, cwd, { imagesOnly: false, excludeUserUploads: true }, options.materialize);
  }
  if (!Array.isArray(parsed)) return [];

  // Tool I/O only suggests a deliverable when the referenced image was written
  // during this turn, and never when the tool merely read or searched files.
  const toolIo: TextScanOptions = {
    imagesOnly: true,
    minMtimeMs: options.freshCutoffMs,
    excludeUserUploads: true
  };
  const readToolCallIds = new Set<string>();
  for (const item of parsed) {
    if (!isPlainRecord(item) || item.kind !== "tool-call") continue;
    if (typeof item.id === "string" && isReadOrSearchTool(item.tool, item.toolKind)) {
      readToolCallIds.add(item.id);
    }
  }

  const candidates: RawAttachmentCandidate[] = [];
  const scanText = (value: unknown, scan: TextScanOptions) => {
    if (typeof value === "string" && value) {
      candidates.push(...collectTextDeliverableCandidates(value, cwd, scan, options.materialize));
    }
  };
  const pushFileEdit = (record: Record<string, unknown>) => {
    if (record.action === "delete" || typeof record.path !== "string") return;
    const resolved = resolveCandidateFilePath(record.path, cwd);
    if (resolved) {
      candidates.push({ filePath: resolved, managed: false, allowZeroBytes: false });
    }
  };

  for (const item of parsed) {
    if (!isPlainRecord(item)) continue;
    const record = item;
    switch (record.kind) {
      case "text":
        if (record.role === "assistant") {
          scanText(record.content, { imagesOnly: false, excludeUserUploads: true });
        }
        break;
      case "file-edit":
        pushFileEdit(record);
        break;
      case "content-block":
        candidates.push(...collectContentBlockCandidates(record, cwd, options));
        break;
      case "tool-call": {
        if (isReadOrSearchTool(record.tool, record.toolKind)) break;
        if (Array.isArray(record.toolOutputs)) {
          for (const output of record.toolOutputs) {
            if (!isPlainRecord(output)) continue;
            if (output.kind === "file-edit") pushFileEdit(output);
            else if (output.kind === "content-block") candidates.push(...collectContentBlockCandidates(output, cwd, options));
            else if (output.kind === "command") scanText(output.command, toolIo);
            else if (output.kind === "command-output") scanText(output.content, toolIo);
            else if (output.kind === "terminal-embed") scanText(output.output, toolIo);
          }
        }
        scanText(record.output, toolIo);
        scanText(stringifyToolInput(record.input), toolIo);
        break;
      }
      case "tool-result":
        if ((typeof record.id === "string" && readToolCallIds.has(record.id)) || isReadOrSearchTool(record.tool)) break;
        scanText(record.content, toolIo);
        break;
      case "command":
        scanText(record.command, toolIo);
        break;
      case "command-output":
      case "raw":
        scanText(record.content, toolIo);
        break;
      case "terminal-embed":
        scanText(record.output, toolIo);
        break;
      default:
        break;
    }
  }
  return candidates;
}

export function deriveRelayHttpOrigin(relayEndpoint: string, development = false): URL {
  const validated = validateRelayEndpoint(relayEndpoint, development);
  const url = new URL(validated.toString());
  url.protocol = validated.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}

export function parseSvgDimensions(svgText: string): { width: number; height: number } {
  const MAX_DIM = 1280;
  const MIN_DIM = 64;
  const DEFAULT_W = 1280;
  const DEFAULT_H = 720;

  const tagMatch = /<svg\b[^>]*>/i.exec(svgText.slice(0, 8192));
  const tag = tagMatch?.[0] ?? "";
  let w = 0;
  let h = 0;

  const readAttr = (name: string): number => {
    const m = new RegExp(`\\b${name}\\s*=\\s*["']\\s*([0-9]+(?:\\.[0-9]+)?)(?:px)?\\s*["']`, "i").exec(tag);
    return m ? Number.parseFloat(m[1]!) : 0;
  };
  w = readAttr("width");
  h = readAttr("height");

  if (!(w > 0 && h > 0)) {
    const vb = /\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i.exec(tag);
    if (vb) {
      const vw = Number.parseFloat(vb[1]!);
      const vh = Number.parseFloat(vb[2]!);
      if (vw > 0 && vh > 0) {
        w = vw;
        h = vh;
      }
    }
  }

  if (!(w > 0 && h > 0)) {
    return { width: DEFAULT_W, height: DEFAULT_H };
  }
  const scale = Math.min(1, MAX_DIM / Math.max(w, h));
  return {
    width: Math.max(MIN_DIM, Math.round(w * scale)),
    height: Math.max(MIN_DIM, Math.round(h * scale))
  };
}

async function rasterizeSvgWithElectron(svgBuffer: Buffer): Promise<RasterizedImageResult | null> {
  const electron = electronModule();
  const BrowserWindowCtor = electron?.BrowserWindow;
  if (!BrowserWindowCtor) return null;

  const { width, height } = parseSvgDimensions(svgBuffer.toString("utf8", 0, Math.min(svgBuffer.length, 8192)));
  const svgDataUrl = `data:image/svg+xml;base64,${svgBuffer.toString("base64")}`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#fff;overflow:hidden;width:${width}px;height:${height}px"><img src="${svgDataUrl}" style="display:block;width:${width}px;height:${height}px;object-fit:contain"/></body></html>`;

  const win = new BrowserWindowCtor({
    width,
    height,
    useContentSize: true,
    show: false,
    focusable: false,
    skipTaskbar: true,
    frame: false,
    backgroundColor: "#ffffff",
    enableLargerThanScreen: true,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      javascript: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  try {
    let loadedDone = false;
    let lastPaintedAfterLoad: Electron.NativeImage | null = null;
    let paintedResolve: (() => void) | undefined;
    const onPaint = (_event: Electron.Event, _dirty: Electron.Rectangle, image: Electron.NativeImage) => {
      if (loadedDone && image && !image.isEmpty()) {
        lastPaintedAfterLoad = image;
        paintedResolve?.();
      }
    };
    win.webContents.on("paint", onPaint);

    let loadTimer: ReturnType<typeof setTimeout> | undefined;
    const loaded = new Promise<void>((resolve, reject) => {
      loadTimer = setTimeout(() => reject(new Error("svg_raster_timeout")), 6_000);
      win.webContents.once("did-finish-load", () => {
        if (loadTimer) clearTimeout(loadTimer);
        resolve();
      });
      win.webContents.once("did-fail-load", (_e, _code, desc) => {
        if (loadTimer) clearTimeout(loadTimer);
        reject(new Error(`svg_load_failed:${desc}`));
      });
    });

    try {
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      await loaded;
    } finally {
      if (loadTimer) clearTimeout(loadTimer);
    }

    loadedDone = true;
    win.webContents.invalidate();

    // Wait briefly for a post-load paint frame so the SVG <img> is fully decoded.
    if (!lastPaintedAfterLoad) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 350);
        paintedResolve = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }

    const painted = lastPaintedAfterLoad as Electron.NativeImage | null;
    const nativeImg = (painted && !painted.isEmpty())
      ? painted
      : await win.webContents.capturePage();
    win.webContents.removeListener("paint", onPaint);
    if (!nativeImg || nativeImg.isEmpty()) return null;

    const png = nativeImg.toPNG();
    if (png.byteLength > 0 && png.byteLength <= MAX_ATTACHMENT_BYTES) {
      return { data: png, ext: "png", mimeType: "image/png" };
    }
    const jpg = nativeImg.toJPEG(88);
    if (jpg.byteLength > 0 && jpg.byteLength <= MAX_ATTACHMENT_BYTES) {
      return { data: jpg, ext: "jpg", mimeType: "image/jpeg" };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}

const THUMB_MAX_DIM = 960;
const THUMB_MIN_SOURCE_BYTES = 48 * 1024;
const THUMB_MAX_PNG_BYTES = 180 * 1024;

async function createThumbnailWithElectron(
  sourceBuffer: Buffer,
  sourceMime: string
): Promise<RasterizedImageResult | null> {
  const nativeImage = electronModule()?.nativeImage;
  if (!nativeImage) return null;
  try {
    const img = nativeImage.createFromBuffer(sourceBuffer);
    if (img.isEmpty()) return null;
    const { width, height } = img.getSize();
    if (!(width > 0 && height > 0)) return null;

    let resized = img;
    const longest = Math.max(width, height);
    if (longest > THUMB_MAX_DIM) {
      const scale = THUMB_MAX_DIM / longest;
      resized = img.resize({
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
        quality: "good"
      });
    }

    if (sourceMime === "image/jpeg") {
      const jpg = resized.toJPEG(82);
      if (jpg.byteLength > 0 && jpg.byteLength < sourceBuffer.byteLength && jpg.byteLength <= MAX_ATTACHMENT_BYTES) {
        return { data: jpg, ext: "jpg", mimeType: "image/jpeg" };
      }
      return null;
    }

    const png = resized.toPNG();
    if (
      png.byteLength > 0 &&
      png.byteLength <= THUMB_MAX_PNG_BYTES &&
      png.byteLength < sourceBuffer.byteLength
    ) {
      return { data: png, ext: "png", mimeType: "image/png" };
    }
    const jpg = resized.toJPEG(82);
    if (jpg.byteLength > 0 && jpg.byteLength < sourceBuffer.byteLength && jpg.byteLength <= MAX_ATTACHMENT_BYTES) {
      return { data: jpg, ext: "jpg", mimeType: "image/jpeg" };
    }
    if (png.byteLength > 0 && png.byteLength < sourceBuffer.byteLength && png.byteLength <= MAX_ATTACHMENT_BYTES) {
      return { data: png, ext: "png", mimeType: "image/png" };
    }
    return null;
  } catch {
    return null;
  }
}

export class RemoteAttachmentService {
  private readonly now: () => number;
  private readonly managedDirOverride?: string;
  private readonly rasterizeSvgFn: (svgBuffer: Buffer) => Promise<RasterizedImageResult | null>;
  private readonly createThumbnailFn: (sourceBuffer: Buffer, sourceMime: string) => Promise<RasterizedImageResult | null>;
  private readonly inFlightRasterizations = new Map<string, Promise<{ realPath: string; name: string; mimeType: string; size: number } | null>>();
  private ephemeralSecret: Buffer | undefined;
  private readonly stagedUploads = new Map<string, StagedAttachmentEntry>();
  private readonly knownAttachments = new Map<string, KnownAttachmentEntry>();

  constructor(options: RemoteAttachmentServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.managedDirOverride = options.managedDir;
    this.rasterizeSvgFn = options.rasterizeSvg ?? rasterizeSvgWithElectron;
    this.createThumbnailFn = options.createThumbnail ?? createThumbnailWithElectron;
  }

  private getOrCreateHmacSecret(): Buffer {
    try {
      const stored = getSetting(ATTACHMENT_SECRET_SETTING);
      if (stored) {
        const decoded = Buffer.from(stored, "base64url");
        if (decoded.length >= 32) {
          this.ephemeralSecret = decoded;
          return decoded;
        }
      }
      const generated = crypto.randomBytes(32);
      setSetting(ATTACHMENT_SECRET_SETTING, generated.toString("base64url"));
      this.ephemeralSecret = generated;
      return generated;
    } catch {
      // Fallback for isolated unit tests running without SQLite settings initialized.
      if (!this.ephemeralSecret) {
        this.ephemeralSecret = crypto.randomBytes(32);
      }
      return this.ephemeralSecret;
    }
  }

  attachmentIdForPath(realPath: string): string {
    const digest = crypto
      .createHmac("sha256", this.getOrCreateHmacSecret())
      .update(realPath, "utf8")
      .digest("base64url")
      .slice(0, 32);
    return `att_${digest}`;
  }

  private rememberAttachment(attachmentId: string, entry: KnownAttachmentEntry): void {
    const existing = this.knownAttachments.get(attachmentId);
    const mergedRoots = existing ? [...existing.roots] : [];
    for (const root of entry.roots) {
      if (!mergedRoots.includes(root)) mergedRoots.push(root);
    }
    this.knownAttachments.delete(attachmentId);
    this.knownAttachments.set(attachmentId, {
      ...entry,
      managed: entry.managed || Boolean(existing?.managed),
      roots: mergedRoots
    });
    while (this.knownAttachments.size > MAX_KNOWN_ATTACHMENTS) {
      const oldest = this.knownAttachments.keys().next().value;
      if (oldest === undefined) break;
      this.knownAttachments.delete(oldest);
    }
  }

  private isWithinManagedOverride(filePath: string): boolean {
    if (!this.managedDirOverride) return false;
    return isPathWithinRoots(filePath, [this.managedDirOverride]);
  }

  private canServePath(filePath: string, roots: string[]): boolean {
    if (this.isWithinManagedOverride(filePath)) return true;
    try {
      return canServeAttachmentPath(filePath, roots);
    } catch {
      // When running in pure Node unit tests without Electron app.getPath("userData"),
      // canServeAttachmentPath throws on getManagedAttachmentsDir(). Enforce the same
      // root + media-directory allowlist directly.
      const ext = path.extname(filePath).slice(1).toLowerCase();
      if (SERVEABLE_MEDIA_EXTENSIONS.has(ext)) {
        const allowedMediaDirs = [
          os.homedir(),
          os.tmpdir(),
          "/tmp",
          "/private/tmp",
          "/var/folders",
          "/private/var/folders"
        ];
        if (isPathWithinRoots(filePath, allowedMediaDirs)) return true;
      }
      return isPathWithinRoots(filePath, roots);
    }
  }

  /** Base directory of top-level managed uploads (user-provided attachments). */
  private managedBaseDirs(): string[] {
    if (this.managedDirOverride) return [this.managedDirOverride];
    const dirs: string[] = [];
    if (electronModule()?.app) {
      try {
        dirs.push(getManagedAttachmentsDir());
      } catch {
        /* data dir unavailable */
      }
    }
    dirs.push(path.join(os.tmpdir(), FALLBACK_MANAGED_DIR_NAME));
    return dirs;
  }

  /**
   * Agent-generated inline images live in a managed subdirectory: it is servable
   * like other managed files, while the top-level orphan sweep skips it.
   */
  private resolveGeneratedMediaDir(): string {
    return path.join(this.managedBaseDirs()[0]!, GENERATED_MEDIA_DIR_NAME);
  }

  private isTopLevelUserUploadManagedPath(realPath: string): boolean {
    let parent: string;
    try {
      parent = fs.realpathSync(path.dirname(realPath));
    } catch {
      parent = path.resolve(path.dirname(realPath));
    }
    for (const base of this.managedBaseDirs()) {
      let resolvedBase: string;
      try {
        resolvedBase = fs.realpathSync(base);
      } catch {
        resolvedBase = path.resolve(base);
      }
      if (parent === resolvedBase) return true;
    }
    return false;
  }

  private pruneGeneratedMedia(dir: string): void {
    try {
      const entries = fs.readdirSync(dir).filter((name) => name.startsWith("gen-"));
      if (entries.length <= GENERATED_MEDIA_MAX_FILES) return;
      const withTimes = entries.map((name) => {
        const filePath = path.join(dir, name);
        try {
          return { filePath, mtimeMs: fs.statSync(filePath).mtimeMs };
        } catch {
          return { filePath, mtimeMs: 0 };
        }
      });
      withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const entry of withTimes.slice(GENERATED_MEDIA_KEEP_FILES)) {
        try {
          fs.unlinkSync(entry.filePath);
        } catch {
          /* best effort */
        }
      }
    } catch {
      /* best effort */
    }
  }

  /**
   * Decode an agent-emitted inline base64 image (raw base64 or a data URL) into a
   * content-addressed file. Returns null for anything that is not a recognised
   * image within the remote attachment size limit.
   */
  materializeInlineImageBase64(input: { data: string; mimeType?: string; name?: string }): MaterializedInlineImage | null {
    if (typeof input.data !== "string" || !input.data) return null;
    if (input.data.length > MAX_INLINE_IMAGE_BASE64_CHARS + 128) return null;
    const cleaned = input.data.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
    if (!cleaned || cleaned.length > MAX_INLINE_IMAGE_BASE64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      return null;
    }
    const buffer = Buffer.from(cleaned, "base64");
    if (buffer.byteLength <= 0 || buffer.byteLength > MAX_ATTACHMENT_BYTES) return null;
    const magic = detectGeneratedImageMagic(buffer);
    if (!magic) return null;
    try {
      const dir = this.resolveGeneratedMediaDir();
      fs.mkdirSync(dir, { recursive: true });
      const digest = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 32);
      const filePath = path.join(dir, `gen-${digest}.${magic.ext}`);
      if (!fs.existsSync(filePath)) {
        const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
        fs.writeFileSync(tempPath, buffer);
        fs.renameSync(tempPath, filePath);
        this.pruneGeneratedMedia(dir);
      }
      return {
        filePath,
        fileUri: pathToFileURL(filePath).toString(),
        mimeType: magic.mime,
        extension: magic.ext
      };
    } catch {
      return null;
    }
  }

  private replaceDataImageUrls(text: string): string {
    if (!text.includes("data:image/")) return text;
    return text.replace(new RegExp(DATA_IMAGE_URL_SOURCE, "gi"), (match) =>
      this.materializeInlineImageBase64({ data: match })?.fileUri ?? match);
  }

  private materializeTextField(record: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = record[key];
    if (typeof value !== "string" || !value.includes("data:image/")) return record;
    const next = this.replaceDataImageUrls(value);
    return next === value ? record : { ...record, [key]: next };
  }

  private materializeContentBlock(record: Record<string, unknown>): Record<string, unknown> {
    if (record.blockType !== "image" && record.blockType !== "resource") return record;
    if (typeof record.data !== "string" || !record.data) return record;
    if (typeof record.uri === "string" && record.uri.trim()) return record;
    const mimeType = typeof record.mimeType === "string" ? record.mimeType : undefined;
    if (record.blockType === "resource" && !mimeType?.toLowerCase().startsWith("image/")) return record;
    const materialized = this.materializeInlineImageBase64({
      data: record.data,
      mimeType,
      name: typeof record.name === "string" ? record.name : undefined
    });
    if (!materialized) return record;
    return { ...record, uri: materialized.fileUri, ...(mimeType ? {} : { mimeType: materialized.mimeType }) };
  }

  private materializeStreamItem(item: unknown): unknown {
    if (!isPlainRecord(item)) return item;
    switch (item.kind) {
      case "content-block":
        return this.materializeContentBlock(item);
      case "tool-call": {
        if (isReadOrSearchTool(item.tool, item.toolKind)) return item;
        let next: Record<string, unknown> = item;
        let outputs: unknown[] | undefined = Array.isArray(item.toolOutputs) ? item.toolOutputs : undefined;
        if (outputs) {
          let changed = false;
          const mapped = outputs.map((output) => {
            if (!isPlainRecord(output)) return output;
            const updated = output.kind === "content-block"
              ? this.materializeContentBlock(output)
              : output.kind === "command-output"
                ? this.materializeTextField(output, "content")
                : output;
            if (updated !== output) changed = true;
            return updated;
          });
          if (changed) {
            outputs = mapped;
            next = { ...next, toolOutputs: mapped };
          }
        }
        if (typeof item.output === "string" && item.output.includes("data:image/")) {
          const existingUris = new Set(
            (outputs ?? []).flatMap((output) =>
              isPlainRecord(output) && typeof output.uri === "string" ? [output.uri] : [])
          );
          const extra: Record<string, unknown>[] = [];
          for (const match of item.output.matchAll(new RegExp(DATA_IMAGE_URL_SOURCE, "gi"))) {
            const materialized = this.materializeInlineImageBase64({ data: match[0] });
            if (!materialized || existingUris.has(materialized.fileUri)) continue;
            existingUris.add(materialized.fileUri);
            extra.push({ kind: "content-block", blockType: "image", uri: materialized.fileUri, mimeType: materialized.mimeType });
          }
          if (extra.length > 0) {
            next = { ...next, toolOutputs: [...(outputs ?? []), ...extra] };
          }
        }
        return next;
      }
      case "tool-result":
        return isReadOrSearchTool(item.tool) ? item : this.materializeTextField(item, "content");
      case "command-output":
      case "raw":
        return this.materializeTextField(item, "content");
      case "text":
        return item.role === "assistant" ? this.materializeTextField(item, "content") : item;
      default:
        return item;
    }
  }

  /**
   * Persist inline base64 images from live stream items to generated media files
   * and attach a file:// `uri`, so the reference survives snapshot compaction
   * (which drops large inline payloads) and remote clients can download them.
   */
  materializeStreamItemsInlineImages<T>(items: readonly T[]): T[] {
    let changed = false;
    const next = items.map((item) => {
      let updated: unknown = item;
      try {
        updated = this.materializeStreamItem(item);
      } catch {
        updated = item;
      }
      if (updated !== item) changed = true;
      return updated as T;
    });
    return changed ? next : (items as T[]);
  }

  private sweepExpiredStagedUploads(): void {
    const cutoff = this.now() - STAGED_TTL_MS;
    for (const [id, entry] of this.stagedUploads.entries()) {
      if (entry.createdAt > cutoff) continue;
      this.stagedUploads.delete(id);
      if (this.isWithinManagedOverride(entry.realPath)) {
        try {
          if (fs.existsSync(entry.realPath)) fs.unlinkSync(entry.realPath);
        } catch {
          /* best effort cleanup */
        }
      } else {
        try {
          discardManagedAttachmentIfUnreferenced(entry.realPath);
        } catch {
          /* best effort cleanup */
        }
      }
    }
  }

  private writeStagedBufferToDisk(input: {
    name: string;
    mimeType?: string;
    data: Buffer;
  }): { path: string; name: string; size: number; extension: string; mimeType: string } {
    if (input.data.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new RemoteAttachmentInvalidError("Attachment exceeds 5 MiB limit");
    }
    const normalized = normalizeIncomingAttachmentMeta(input);
    const mimeType = normalized.mimeType;
    if (!this.managedDirOverride && electronModule()?.app) {
      const prepared = prepareAttachmentFiles([
        {
          kind: "buffer",
          name: normalized.name,
          mimeType,
          size: input.data.byteLength,
          data: input.data
        }
      ]);
      if (prepared.rejections.length > 0 || prepared.candidates.length === 0) {
        const reason = prepared.rejections[0]?.reason;
        throw new RemoteAttachmentInvalidError(
          reason === "file_too_large"
            ? "Attachment exceeds 5 MiB limit"
            : "Unsupported attachment file type"
        );
      }
      const candidate = prepared.candidates[0]!;
      return {
        path: candidate.path,
        name: candidate.name,
        size: candidate.size,
        extension: candidate.extension,
        mimeType: candidate.mimeType
      };
    }

    const resolved = resolveManagedBufferAttachment(normalized.name, mimeType, input.data);
    if ("reason" in resolved) {
      throw new RemoteAttachmentInvalidError("Unsupported attachment file type");
    }
    const targetDir = this.managedDirOverride ?? path.join(os.tmpdir(), "freebuddy-remote-managed-attachments");
    fs.mkdirSync(targetDir, { recursive: true });
    const fileName = `${crypto.randomUUID()}.${resolved.extension}`;
    const filePath = path.join(targetDir, fileName);
    fs.writeFileSync(filePath, input.data);
    const stat = fs.statSync(filePath);
    return {
      path: filePath,
      name: sanitizeAttachmentName(normalized.name, `upload-${fileName}`),
      size: stat.size,
      extension: resolved.extension,
      mimeType: resolved.mimeType
    };
  }

  stageUploadedBuffer(input: { name: string; mimeType?: string; data: Buffer }): MessageAttachment {
    this.sweepExpiredStagedUploads();
    const stagedFile = this.writeStagedBufferToDisk(input);
    const classified = classifyAttachmentExtension(stagedFile.extension);
    if (!classified) {
      throw new RemoteAttachmentInvalidError("Unsupported attachment file type");
    }
    const realPath = fs.realpathSync(stagedFile.path);
    const attachmentId = this.attachmentIdForPath(realPath);
    const attachment: MessageAttachment = {
      attachmentId,
      kind: classified.kind,
      name: sanitizeAttachmentName(stagedFile.name),
      mimeType: normalizeAttachmentMime(stagedFile.mimeType, classified.mimeType),
      size: stagedFile.size
    };
    this.stagedUploads.set(attachmentId, {
      attachment,
      realPath,
      extension: stagedFile.extension,
      createdAt: this.now()
    });
    this.rememberAttachment(attachmentId, {
      realPath,
      name: attachment.name,
      kind: attachment.kind,
      mimeType: attachment.mimeType,
      extension: stagedFile.extension,
      managed: true,
      roots: []
    });
    return attachment;
  }

  consumeForSend(attachmentIds: readonly string[]): ChatAttachment[] {
    if (
      !Array.isArray(attachmentIds) ||
      attachmentIds.length === 0 ||
      attachmentIds.length > MAX_MESSAGE_ATTACHMENTS
    ) {
      throw new Error("invalid_request");
    }
    const seen = new Set<string>();
    for (const id of attachmentIds) {
      if (typeof id !== "string" || !REMOTE_ID_RE.test(id) || seen.has(id)) {
        throw new Error("invalid_request");
      }
      seen.add(id);
    }

    const resolved: ChatAttachment[] = [];
    const stagedToConsume: string[] = [];
    for (const id of attachmentIds) {
      const staged = this.stagedUploads.get(id);
      const known = this.knownAttachments.get(id);
      const candidatePath = staged?.realPath ?? (known?.managed ? known.realPath : undefined);
      if (!candidatePath) {
        throw new Error("attachment_not_found");
      }
      let realPath: string;
      let stat: fs.Stats;
      try {
        realPath = fs.realpathSync(candidatePath);
        stat = fs.statSync(realPath);
      } catch {
        throw new Error("attachment_not_found");
      }
      if (!stat.isFile() || stat.size > MAX_ATTACHMENT_BYTES) {
        throw new Error("attachment_not_found");
      }
      const meta = staged?.attachment ?? known!;
      const ext = staged?.extension ?? known?.extension ?? path.extname(realPath).slice(1).toLowerCase();
      resolved.push({
        id,
        kind: meta.kind,
        name: meta.name,
        path: realPath,
        mimeType: meta.mimeType,
        size: stat.size,
        extension: ext,
        managed: true
      });
      if (staged) stagedToConsume.push(id);
    }
    for (const id of stagedToConsume) {
      this.stagedUploads.delete(id);
    }
    return resolved;
  }

  projectChatAttachments(
    attachments: readonly ChatAttachment[] | undefined,
    context?: AttachmentProjectionContext
  ): MessageAttachment[] {
    if (!Array.isArray(attachments) || attachments.length === 0) return [];
    const roots = normalizeCandidateRoots(context);
    const rawCandidates: RawAttachmentCandidate[] = [];
    for (const att of attachments) {
      if (!att || typeof att.path !== "string" || !att.path.trim()) continue;
      rawCandidates.push({
        filePath: att.path.trim(),
        displayName: att.name,
        mimeType: att.mimeType,
        extension: att.extension,
        managed: Boolean(att.managed),
        allowZeroBytes: true
      });
    }
    return this.projectAttachmentCandidates(rawCandidates, roots);
  }

  projectMessageAttachments(
    message: ConversationMessage,
    context?: AttachmentProjectionContext
  ): MessageAttachment[] {
    const roots = normalizeCandidateRoots(context);
    const rawCandidates: RawAttachmentCandidate[] = [];

    if (Array.isArray(message.attachments)) {
      for (const att of message.attachments) {
        if (!att || typeof att.path !== "string" || !att.path.trim()) continue;
        rawCandidates.push({
          filePath: att.path.trim(),
          displayName: att.name,
          mimeType: att.mimeType,
          extension: att.extension,
          managed: Boolean(att.managed),
          allowZeroBytes: true
        });
      }
    }

    if (message.role === "assistant" && typeof message.content === "string" && message.content.trim()) {
      const createdAtMs = Date.parse(message.createdAt);
      const deliverableCandidates = collectAssistantDeliverableCandidates(message.content, context?.cwd, {
        freshCutoffMs: Number.isFinite(createdAtMs) ? createdAtMs - 5_000 : undefined,
        materialize: (input) => this.materializeInlineImageBase64(input)
      });
      for (const candidate of deliverableCandidates) {
        rawCandidates.push({ ...candidate, deliverableOnly: true });
      }
    }

    return this.projectAttachmentCandidates(rawCandidates, roots);
  }

  private projectAttachmentCandidates(
    rawCandidates: readonly RawAttachmentCandidate[],
    roots: string[]
  ): MessageAttachment[] {
    const projected: MessageAttachment[] = [];
    const seenRealPaths = new Set<string>();
    // Tool input, output and the final answer often mention the same file.
    // Keep misses local to this projection so a later read can discover it.
    const files = new Map<string, { realPath: string; stat: fs.Stats } | null>();

    for (const candidate of rawCandidates) {
      if (projected.length >= MAX_MESSAGE_ATTACHMENTS) break;
      const { filePath } = candidate;
      if (candidate.deliverableOnly) {
        // Check again after file URL decoding and workspace resolution. Only
        // inferred outputs are filtered here, not explicit user attachments.
        if (NETWORK_PATH_RE.test(filePath)) continue;
        if (!ASSISTANT_DELIVERABLE_EXTENSIONS.has(path.extname(filePath).slice(1).toLowerCase())) continue;
      }
      let file = files.get(filePath);
      if (file === undefined) {
        try {
          const realPath = fs.realpathSync(filePath);
          file = { realPath, stat: fs.statSync(realPath) };
        } catch {
          file = null;
        }
        files.set(filePath, file);
      }
      if (!file || !file.stat.isFile()) continue;
      const { realPath, stat } = file;
      if (stat.size > MAX_ATTACHMENT_BYTES) continue;
      if (!candidate.allowZeroBytes && stat.size <= 0) continue;
      if (seenRealPaths.has(realPath)) continue;
      if (candidate.minMtimeMs !== undefined && stat.mtimeMs < candidate.minMtimeMs) continue;
      if (candidate.excludeUserUploads && this.isTopLevelUserUploadManagedPath(realPath)) continue;

      const ext = (candidate.extension || path.extname(realPath).slice(1)).toLowerCase();
      const classified = classifyAttachmentExtension(ext);
      if (!classified) continue;
      if (candidate.deliverableOnly && !ASSISTANT_DELIVERABLE_EXTENSIONS.has(ext)) continue;

      if (!this.canServePath(realPath, roots)) continue;

      seenRealPaths.add(realPath);
      const attachmentId = this.attachmentIdForPath(realPath);
      const name = sanitizeAttachmentName(
        candidate.displayName?.trim() || path.basename(realPath),
        path.basename(realPath)
      );
      const mimeType = normalizeAttachmentMime(candidate.mimeType, classified.mimeType);

      this.rememberAttachment(attachmentId, {
        realPath,
        name,
        kind: classified.kind,
        mimeType,
        extension: ext,
        managed: candidate.managed,
        roots
      });

      projected.push({
        attachmentId,
        kind: classified.kind,
        name,
        mimeType,
        size: stat.size
      });
    }

    return projected;
  }

  resolveForDownload(
    attachmentId: string,
    rehydrate?: () => void
  ): { realPath: string; name: string; mimeType: string; size: number } {
    if (!REMOTE_ID_RE.test(attachmentId)) {
      throw new RemoteAttachmentNotFoundError("Invalid attachment identifier");
    }
    let entry = this.knownAttachments.get(attachmentId);
    if (!entry && rehydrate) {
      rehydrate();
      entry = this.knownAttachments.get(attachmentId);
    }
    if (!entry) {
      throw new RemoteAttachmentNotFoundError("Attachment was not found");
    }

    let realPath: string;
    let stat: fs.Stats;
    try {
      realPath = fs.realpathSync(entry.realPath);
      stat = fs.statSync(realPath);
    } catch {
      throw new RemoteAttachmentNotFoundError("Attachment file is unavailable");
    }
    if (!stat.isFile() || stat.size > MAX_ATTACHMENT_BYTES) {
      throw new RemoteAttachmentNotFoundError("Attachment file is unavailable");
    }
    if (!this.canServePath(realPath, entry.roots)) {
      throw new RemoteAttachmentNotFoundError("Attachment path is outside allowed roots");
    }
    return {
      realPath,
      name: entry.name,
      mimeType: entry.mimeType,
      size: stat.size
    };
  }

  /**
   * WeChat Mini Program `<image>` and `wx.previewImage` only render inline-safe
   * raster images (PNG/JPEG/WEBP/GIF), and Relay sends `Content-Disposition:
   * attachment` for `image/svg+xml` and `image/bmp`. Rasterize SVG/BMP on the
   * desktop host into a content-addressed cached PNG/JPEG before streaming.
   */
  private async prepareDownloadFile(
    file: {
      realPath: string;
      name: string;
      mimeType: string;
      size: number;
    },
    variant?: "thumb"
  ): Promise<{ realPath: string; name: string; mimeType: string; size: number }> {
    let prepared = file;
    const mime = file.mimeType.toLowerCase();
    if (mime === "image/svg+xml" || mime === "image/bmp") {
      prepared = await this.rasterizeVectorOrBmp(file, mime);
    }
    if (variant === "thumb") {
      return await this.prepareThumbnailFile(prepared);
    }
    return prepared;
  }

  private async rasterizeVectorOrBmp(
    file: {
      realPath: string;
      name: string;
      mimeType: string;
      size: number;
    },
    mime: "image/svg+xml" | "image/bmp"
  ): Promise<{ realPath: string; name: string; mimeType: string; size: number }> {
    let sourceBuf: Buffer;
    try {
      sourceBuf = fs.readFileSync(file.realPath);
    } catch {
      return file;
    }
    if (sourceBuf.byteLength <= 0 || sourceBuf.byteLength > MAX_ATTACHMENT_BYTES) {
      return file;
    }
    const kindTag = mime === "image/svg+xml" ? "svg" : "bmp";
    const digest = crypto.createHash("sha256").update(sourceBuf).digest("hex").slice(0, 32);
    const dir = this.resolveGeneratedMediaDir();
    const renamed = (ext: "png" | "jpg") => {
      const stripped = file.name.replace(/\.(?:svg|bmp)$/i, "");
      return sanitizeAttachmentName(`${stripped || "image"}.${ext}`);
    };

    for (const candidateExt of ["png", "jpg"] as const) {
      const cachedPath = path.join(dir, `gen-${kindTag}-${digest}.${candidateExt}`);
      try {
        const cachedStat = fs.statSync(cachedPath);
        if (cachedStat.isFile() && cachedStat.size > 0 && cachedStat.size <= MAX_ATTACHMENT_BYTES) {
          return {
            realPath: cachedPath,
            name: renamed(candidateExt),
            mimeType: candidateExt === "png" ? "image/png" : "image/jpeg",
            size: cachedStat.size
          };
        }
      } catch {
        /* cache miss */
      }
    }

    const key = `${kindTag}:${digest}`;
    let pending = this.inFlightRasterizations.get(key);
    if (!pending) {
      pending = (async () => {
        let rendered: RasterizedImageResult | null = null;
        if (kindTag === "svg") {
          rendered = await this.rasterizeSvgFn(sourceBuf);
        } else {
          const nativeImage = electronModule()?.nativeImage;
          if (nativeImage) {
            try {
              const img = nativeImage.createFromBuffer(sourceBuf);
              if (!img.isEmpty()) {
                const png = img.toPNG();
                if (png.byteLength > 0 && png.byteLength <= MAX_ATTACHMENT_BYTES) {
                  rendered = { data: png, ext: "png", mimeType: "image/png" };
                } else {
                  const jpg = img.toJPEG(88);
                  if (jpg.byteLength > 0 && jpg.byteLength <= MAX_ATTACHMENT_BYTES) {
                    rendered = { data: jpg, ext: "jpg", mimeType: "image/jpeg" };
                  }
                }
              }
            } catch {
              rendered = null;
            }
          }
        }
        if (!rendered || rendered.data.byteLength <= 0 || rendered.data.byteLength > MAX_ATTACHMENT_BYTES) {
          return null;
        }
        try {
          fs.mkdirSync(dir, { recursive: true });
          const outPath = path.join(dir, `gen-${kindTag}-${digest}.${rendered.ext}`);
          if (!fs.existsSync(outPath)) {
            const tempPath = `${outPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
            fs.writeFileSync(tempPath, rendered.data);
            fs.renameSync(tempPath, outPath);
            this.pruneGeneratedMedia(dir);
          }
          const stat = fs.statSync(outPath);
          return {
            realPath: outPath,
            name: renamed(rendered.ext),
            mimeType: rendered.mimeType,
            size: stat.size
          };
        } catch {
          return null;
        }
      })().finally(() => {
        this.inFlightRasterizations.delete(key);
      });
      this.inFlightRasterizations.set(key, pending);
    }

    const rasterized = await pending;
    return rasterized ?? file;
  }

  private async prepareThumbnailFile(file: {
    realPath: string;
    name: string;
    mimeType: string;
    size: number;
  }): Promise<{ realPath: string; name: string; mimeType: string; size: number }> {
    const mime = file.mimeType.toLowerCase();
    if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") {
      return file;
    }
    if (file.size <= THUMB_MIN_SOURCE_BYTES) {
      return file;
    }
    let sourceBuf: Buffer;
    try {
      sourceBuf = fs.readFileSync(file.realPath);
    } catch {
      return file;
    }
    if (sourceBuf.byteLength <= THUMB_MIN_SOURCE_BYTES || sourceBuf.byteLength > MAX_ATTACHMENT_BYTES) {
      return file;
    }
    const digest = crypto.createHash("sha256").update(sourceBuf).digest("hex").slice(0, 32);
    const dir = this.resolveGeneratedMediaDir();
    const renamed = (ext: "png" | "jpg") => {
      const stripped = file.name.replace(/\.[A-Za-z0-9]{1,8}$/, "");
      return sanitizeAttachmentName(`${stripped || "image"}.${ext}`);
    };

    for (const candidateExt of ["jpg", "png"] as const) {
      const cachedPath = path.join(dir, `gen-thumb-${digest}.${candidateExt}`);
      try {
        const cachedStat = fs.statSync(cachedPath);
        if (cachedStat.isFile() && cachedStat.size > 0 && cachedStat.size < sourceBuf.byteLength) {
          return {
            realPath: cachedPath,
            name: renamed(candidateExt),
            mimeType: candidateExt === "png" ? "image/png" : "image/jpeg",
            size: cachedStat.size
          };
        }
      } catch {
        /* cache miss */
      }
    }

    const key = `thumb:${digest}`;
    let pending = this.inFlightRasterizations.get(key);
    if (!pending) {
      pending = (async () => {
        const rendered = await this.createThumbnailFn(sourceBuf, mime);
        if (
          !rendered ||
          rendered.data.byteLength <= 0 ||
          rendered.data.byteLength >= sourceBuf.byteLength ||
          rendered.data.byteLength > MAX_ATTACHMENT_BYTES
        ) {
          return null;
        }
        try {
          fs.mkdirSync(dir, { recursive: true });
          const outPath = path.join(dir, `gen-thumb-${digest}.${rendered.ext}`);
          if (!fs.existsSync(outPath)) {
            const tempPath = `${outPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
            fs.writeFileSync(tempPath, rendered.data);
            fs.renameSync(tempPath, outPath);
            this.pruneGeneratedMedia(dir);
          }
          const stat = fs.statSync(outPath);
          return {
            realPath: outPath,
            name: renamed(rendered.ext),
            mimeType: rendered.mimeType,
            size: stat.size
          };
        } catch {
          return null;
        }
      })().finally(() => {
        this.inFlightRasterizations.delete(key);
      });
      this.inFlightRasterizations.set(key, pending);
    }

    const thumb = await pending;
    return thumb ?? file;
  }

  async executeAttachmentTransfer(
    input: ExecuteAttachmentTransferInput
  ): Promise<AttachmentTransferResult> {
    const origin = deriveRelayHttpOrigin(input.relayEndpoint, Boolean(input.development));
    const timeoutMs = input.timeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    const requestImpl =
      origin.protocol === "https:"
        ? (input.httpsRequestFn ?? https.request)
        : (input.httpRequestFn ?? http.request);

    if (input.params.direction === "upload") {
      const uploadParams = input.params;
      if (uploadParams.declaredSize !== undefined && uploadParams.declaredSize > MAX_ATTACHMENT_BYTES) {
        throw new RemoteAttachmentInvalidError("Attachment exceeds 5 MiB limit");
      }
      const target = new URL("/v1/transfers/upload", origin);
      const data = await pullUploadStream({
        url: target,
        transferId: uploadParams.transferId,
        transferToken: uploadParams.transferToken,
        timeoutMs,
        requestImpl
      });
      const attachment = this.stageUploadedBuffer({
        name: uploadParams.name,
        mimeType: uploadParams.mimeType,
        data
      });
      return { direction: "upload", attachment };
    }

    const downloadParams = input.params;
    const resolved = this.resolveForDownload(downloadParams.attachmentId, input.rehydrate);
    const fileToStream = await this.prepareDownloadFile(resolved, downloadParams.variant);
    const target = new URL("/v1/transfers/download", origin);
    await pushDownloadStream({
      url: target,
      transferId: downloadParams.transferId,
      transferToken: downloadParams.transferToken,
      file: fileToStream,
      timeoutMs,
      requestImpl
    });
    return { direction: "download", streamed: true };
  }
}

function pullUploadStream(input: {
  url: URL;
  transferId: string;
  transferToken: string;
  timeoutMs: number;
  requestImpl: typeof http.request;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const req = input.requestImpl(
      input.url,
      {
        method: "GET",
        agent: false,
        timeout: input.timeoutMs,
        headers: {
          "X-Transfer-Id": input.transferId,
          "X-Transfer-Token": input.transferToken
        },
        ...(input.url.protocol === "https:" ? { rejectUnauthorized: true } : {})
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          if (res.statusCode === 413) {
            fail(new RemoteAttachmentInvalidError("Attachment exceeds 5 MiB limit"));
          } else if (res.statusCode === 401 || res.statusCode === 404) {
            fail(new RemoteAttachmentNotFoundError("Transfer token invalid or expired"));
          } else {
            fail(new Error(`Upload transfer failed with HTTP ${res.statusCode ?? 0}`));
          }
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_ATTACHMENT_BYTES) {
            req.destroy();
            fail(new RemoteAttachmentInvalidError("Attachment exceeds 5 MiB limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve(Buffer.concat(chunks, total));
        });
        res.on("error", (err) => fail(err));
      }
    );
    req.on("timeout", () => {
      req.destroy();
      fail(new Error("Upload transfer timed out"));
    });
    req.on("error", (err) => fail(err));
    req.end();
  });
}

function pushDownloadStream(input: {
  url: URL;
  transferId: string;
  transferToken: string;
  file: { realPath: string; name: string; mimeType: string; size: number };
  timeoutMs: number;
  requestImpl: typeof http.request;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let fileStream: fs.ReadStream | undefined;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      fileStream?.destroy();
      reject(error);
    };

    const req = input.requestImpl(
      input.url,
      {
        method: "POST",
        agent: false,
        timeout: input.timeoutMs,
        headers: {
          "X-Transfer-Id": input.transferId,
          "X-Transfer-Token": input.transferToken,
          "Content-Type": input.file.mimeType,
          "Content-Length": String(input.file.size),
          "X-Content-Length": String(input.file.size),
          "X-File-Name": encodeURIComponent(input.file.name)
        },
        ...(input.url.protocol === "https:" ? { rejectUnauthorized: true } : {})
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          if (res.statusCode !== 200) {
            if (res.statusCode === 401 || res.statusCode === 404) {
              fail(new RemoteAttachmentNotFoundError("Download transfer slot invalid or expired"));
            } else {
              fail(new Error(`Download transfer failed with HTTP ${res.statusCode ?? 0}`));
            }
            return;
          }
          if (settled) return;
          settled = true;
          resolve();
        });
        res.on("error", (err) => fail(err));
      }
    );

    req.on("timeout", () => {
      req.destroy();
      fail(new Error("Download transfer timed out"));
    });
    req.on("error", (err) => fail(err));

    fileStream = fs.createReadStream(input.file.realPath);
    fileStream.on("error", (err) => {
      req.destroy();
      fail(err);
    });
    fileStream.pipe(req);
  });
}

export const remoteAttachmentService = new RemoteAttachmentService();
