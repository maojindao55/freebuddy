import path from "node:path";
import type { CliStreamItem } from "@freebuddy/protocol/cli";
import type { RemoteId, RemoteStreamItem } from "@freebuddy/protocol/remote";

const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DEFAULT_MAX_CHUNK_BYTES = 28_000;

const TOOL_CALL_STATUSES = new Set(["pending", "running", "completed", "failed"]);
const TOOL_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "mode",
  "other"
]);

const LOCAL_REFERENCE_RE =
  /(https?:\/\/[^\s"'“”‘’<>\[\]{}]+)|(file(?:%3a|:)(?:(?:%2f|\/){2,})(?:[^\r\n"'“”‘’<>\[\]{}()），,;；!?！？：。]+|\([^\r\n"'“”‘’<>\[\]{}()），,;；!?！？：。]*\))*)|(\/(?:Applications|Library|Users|Volumes|bin|dev|etc|home|mnt|opt|private|proc|root|run|sbin|srv|sys|tmp|usr|var)(?:[^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*?\.[\p{L}\p{N}]{1,16}(?=\s|$)|[^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*))|([A-Za-z]:[\\/](?:[^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*?\.[\p{L}\p{N}]{1,16}(?=\s|$)|[^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*))|((?:\\\\|(?<!:)\/\/)[^\\/\r\n"'“”‘’<>\[\]{},;，；!?！？：。]+[\\/][^\r\n"'“”‘’<>\[\]{},;，；!?！？：。]*)/giu;

function isAttachedToRelativeText(source: string, offset: number): boolean {
  const previous = Array.from(source.slice(0, offset)).at(-1);
  return !!previous && /[\p{L}\p{N}_.-]/u.test(previous);
}

function normalizeRoots(options?: { cwd?: string; workspaceRoots?: readonly string[] }): string[] {
  const raw = [...(options?.workspaceRoots ?? []), ...(options?.cwd ? [options.cwd] : [])];
  const roots: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const resolved = path.resolve(entry);
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots;
}

function relativeToRoots(candidate: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const rel = path.relative(root, candidate);
    if (rel === "") return ".";
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return undefined;
}

function redactSecretsAndPaths(value: string, roots: readonly string[]): string {
  return value
    .replace(LOCAL_REFERENCE_RE, (
      reference,
      webUrl: string | undefined,
      _fileUrl: string | undefined,
      unixPath: string | undefined,
      _windowsPath: string | undefined,
      _uncPath: string | undefined,
      offset: number,
      source: string
    ) => {
      if (webUrl) return reference;
      if (unixPath && isAttachedToRelativeText(source, offset)) return reference;
      if (roots.length > 0 && !reference.startsWith("file")) {
        const relative = relativeToRoots(reference, roots);
        if (relative) return relative;
      }
      return "[local-path]";
    })
    .replace(/("|')(token|secret|password|api[_-]?key)\1\s*:\s*("|')[^"']*\3/gi, (_m, q1: string, key: string, q2: string) => `${q1}${key}${q1}:${q2}[redacted]${q2}`)
    .replace(/(token|secret|password|api[_-]?key)\s*[:=]\s*[^\s"',}\]]+/gi, "$1=[redacted]")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, "$1 [redacted]");
}

function sliceCodePoints(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let result = "";
  let count = 0;
  for (const character of value) {
    if (count + character.length > maxChars) break;
    result += character;
    count += character.length;
  }
  return result;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let bytes = 0;
  let result = "";
  for (const character of value) {
    const charBytes = Buffer.byteLength(character, "utf8");
    if (bytes + charBytes > maxBytes) break;
    result += character;
    bytes += charBytes;
  }
  return result;
}

function splitUtf8Chunks(value: string, maxBytes = DEFAULT_MAX_CHUNK_BYTES): string[] {
  if (!value) return [];
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return [value];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const character of value) {
    const charBytes = Buffer.byteLength(character, "utf8");
    if (currentBytes + charBytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = character;
      currentBytes = charBytes;
    } else {
      current += character;
      currentBytes += charBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function asRemoteId(value: unknown): RemoteId | undefined {
  return typeof value === "string" && REMOTE_ID_RE.test(value) ? value : undefined;
}

function projectEditPath(rawPath: string, roots: readonly string[]): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "[local-path]";
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
    const rel = relativeToRoots(trimmed, roots);
    if (rel) return sliceCodePoints(rel, 1024) || "[local-path]";
    return "[local-path]";
  }
  const normalized = trimmed.split("\\").join("/").replace(/^\.\//, "");
  if (!normalized || normalized === ".." || normalized.startsWith("../")) {
    return "[local-path]";
  }
  return sliceCodePoints(redactSecretsAndPaths(normalized, roots), 1024) || "[local-path]";
}

function previewInput(input: unknown, roots: readonly string[]): string | undefined {
  if (input === undefined || input === null) return undefined;
  let raw: string;
  if (typeof input === "string") {
    raw = input;
  } else {
    try {
      raw = JSON.stringify(input);
    } catch {
      return undefined;
    }
  }
  if (!raw) return undefined;
  const sanitized = sliceCodePoints(redactSecretsAndPaths(raw, roots), 4096).trim();
  return sanitized || undefined;
}

/** Sanitizes and bounds a remote summary string (decision summary, tool label, etc.). */
export function sanitizeRemoteSummaryText(
  value: string,
  maxChars: number,
  options?: { cwd?: string; workspaceRoots?: readonly string[] }
): string {
  const roots = normalizeRoots(options);
  return sliceCodePoints(redactSecretsAndPaths(value, roots), maxChars).trim();
}

/** Projects internal `CliStreamItem[]` entries into bounded, redacted protocol `RemoteStreamItem[]` entries. */
export function projectRemoteStreamItems(
  items: readonly CliStreamItem[],
  options?: { cwd?: string; workspaceRoots?: readonly string[] }
): RemoteStreamItem[] {
  const roots = normalizeRoots(options);
  const projected: RemoteStreamItem[] = [];

  for (const item of items) {
    if (!item || typeof item !== "object") continue;

    switch (item.kind) {
      case "text": {
        if (typeof item.content !== "string") break;
        const sanitized = redactSecretsAndPaths(item.content, roots);
        const chunks = splitUtf8Chunks(sanitized);
        if (chunks.length === 0) break;
        const role = item.role === "user" || item.role === "system" ? item.role : "assistant";
        const messageId = asRemoteId(item.messageId);
        chunks.forEach((content, index) => {
          const append = index === 0 ? item.append : true;
          projected.push({
            kind: "text",
            role,
            content,
            ...(typeof append === "boolean" ? { append } : {}),
            ...(messageId ? { messageId } : {})
          });
        });
        break;
      }

      case "thinking": {
        if (typeof item.content !== "string") break;
        const sanitized = redactSecretsAndPaths(item.content, roots);
        const chunks = splitUtf8Chunks(sanitized);
        if (chunks.length === 0) break;
        const messageId = asRemoteId(item.messageId);
        chunks.forEach((content, index) => {
          const append = index === 0 ? item.append : true;
          projected.push({
            kind: "thinking",
            content,
            ...(typeof append === "boolean" ? { append } : {}),
            ...(messageId ? { messageId } : {})
          });
        });
        break;
      }

      case "tool-call": {
        const tool = sliceCodePoints(redactSecretsAndPaths(String(item.tool ?? ""), roots), 128).trim() || "tool";
        const id = asRemoteId(item.id);
        const status = typeof item.status === "string" && TOOL_CALL_STATUSES.has(item.status)
          ? (item.status as "pending" | "running" | "completed" | "failed")
          : undefined;
        const toolKind = typeof item.toolKind === "string" && TOOL_KINDS.has(item.toolKind)
          ? (item.toolKind as Extract<RemoteStreamItem, { kind: "tool-call" }>["toolKind"])
          : undefined;
        const inputPreview = previewInput(item.input, roots);
        projected.push({
          kind: "tool-call",
          tool,
          ...(id ? { id } : {}),
          ...(status ? { status } : {}),
          ...(toolKind ? { toolKind } : {}),
          ...(inputPreview ? { inputPreview } : {})
        });
        break;
      }

      case "tool-result": {
        const tool = sliceCodePoints(redactSecretsAndPaths(String(item.tool ?? ""), roots), 128).trim() || "tool";
        const id = asRemoteId(item.id);
        const sanitized = redactSecretsAndPaths(typeof item.content === "string" ? item.content : "", roots);
        const content = truncateUtf8Bytes(sanitized, DEFAULT_MAX_CHUNK_BYTES);
        projected.push({
          kind: "tool-result",
          tool,
          ...(id ? { id } : {}),
          content,
          ...(typeof item.isError === "boolean" ? { isError: item.isError } : {})
        });
        break;
      }

      case "command": {
        if (typeof item.command !== "string") break;
        const command = sliceCodePoints(redactSecretsAndPaths(item.command, roots), 4096).trim();
        if (!command) break;
        projected.push({ kind: "command", command });
        break;
      }

      case "command-output": {
        if (typeof item.content !== "string") break;
        const sanitized = redactSecretsAndPaths(item.content, roots);
        const chunks = splitUtf8Chunks(sanitized);
        if (chunks.length === 0) break;
        const stream = item.stream === "stdout" || item.stream === "stderr" ? item.stream : undefined;
        for (const content of chunks) {
          projected.push({
            kind: "command-output",
            content,
            ...(stream ? { stream } : {})
          });
        }
        break;
      }

      case "raw": {
        if (typeof item.content !== "string") break;
        const sanitized = redactSecretsAndPaths(item.content, roots);
        const chunks = splitUtf8Chunks(sanitized);
        for (const content of chunks) {
          projected.push({ kind: "command-output", content, stream: "stdout" });
        }
        break;
      }

      case "terminal-embed": {
        if (typeof item.output !== "string") break;
        const sanitized = redactSecretsAndPaths(item.output, roots);
        const chunks = splitUtf8Chunks(sanitized);
        for (const content of chunks) {
          projected.push({ kind: "command-output", content, stream: "stdout" });
        }
        break;
      }

      case "file-edit": {
        const safePath = projectEditPath(typeof item.path === "string" ? item.path : "", roots);
        const action = item.action === "create" || item.action === "delete" ? item.action : "update";
        const patch = typeof item.patch === "string" && item.patch.length > 0
          ? truncateUtf8Bytes(redactSecretsAndPaths(item.patch, roots), DEFAULT_MAX_CHUNK_BYTES)
          : undefined;
        projected.push({
          kind: "file-edit",
          path: safePath,
          action,
          ...(patch ? { patch } : {})
        });
        break;
      }

      case "usage": {
        const out: Extract<RemoteStreamItem, { kind: "usage" }> = { kind: "usage" };
        if (typeof item.inputTokens === "number" && Number.isSafeInteger(item.inputTokens) && item.inputTokens >= 0) {
          out.inputTokens = item.inputTokens;
        }
        if (typeof item.outputTokens === "number" && Number.isSafeInteger(item.outputTokens) && item.outputTokens >= 0) {
          out.outputTokens = item.outputTokens;
        }
        if (typeof item.totalTokens === "number" && Number.isSafeInteger(item.totalTokens) && item.totalTokens >= 0) {
          out.totalTokens = item.totalTokens;
        }
        const cost = typeof item.totalCost === "number" ? item.totalCost : item.costAmount;
        if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
          out.totalCost = cost;
        }
        projected.push(out);
        break;
      }

      case "error": {
        const message = sliceCodePoints(redactSecretsAndPaths(String(item.message ?? ""), roots), 512).trim() ||
          "Agent run error.";
        projected.push({
          kind: "error",
          message,
          ...(typeof item.terminal === "boolean" ? { terminal: item.terminal } : {})
        });
        break;
      }

      case "done": {
        const hasValidExitCode =
          typeof item.exitCode === "number" &&
          Number.isInteger(item.exitCode) &&
          item.exitCode >= -2147483648 &&
          item.exitCode <= 2147483647;
        projected.push({
          kind: "done",
          ...(hasValidExitCode ? { exitCode: item.exitCode } : {})
        });
        break;
      }

      default:
        // Internal metadata (session, available-commands, config-options, plan, content-block) stays host-local.
        break;
    }
  }

  return projected;
}
