import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CliStreamItem } from "@freebuddy/protocol";
import { extractFileDiffPatch, inputTokensIncludingCache } from "@freebuddy/cli-stream";
import type {
  AuthenticateRequest,
  InitializeRequest,
  LogoutRequest,
  TerminalOutputResponse
} from "@agentclientprotocol/sdk";

import type { AcpStdioMcpServer } from "../shared/browserToolProtocol.js";
import { fileEditFromToolResponse } from "./acpFileEditVersions.js";
import type { CliPermissionOption } from "./runtimeShared.js";

export type AcpRequestId = number | string | null;

export interface AcpMessage {
  jsonrpc: "2.0";
  id?: AcpRequestId;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

/** Keep the inactivity watchdog aware of a silent, in-flight ACP tool call. */
export function updateActiveAcpToolCalls(
  activeToolCallIds: Set<string>,
  update: any,
  activeToolNames?: Map<string, string>
): void {
  const type = String(update?.sessionUpdate ?? "");
  if (type !== "tool_call" && type !== "tool_call_update") return;
  if (update?.toolCallId == null) return;
  const toolCallId = String(update.toolCallId);
  if (!toolCallId) return;
  const status = String(update?.status ?? "").toLowerCase();
  if (["completed", "failed", "cancelled", "done", "error"].includes(status)) {
    activeToolCallIds.delete(toolCallId);
    activeToolNames?.delete(toolCallId);
    return;
  }
  activeToolCallIds.add(toolCallId);
  if (activeToolNames && typeof update?.name === "string" && update.name) {
    activeToolNames.set(toolCallId, update.name);
  }
}

export function isNativeAntigravityAcp(
  adapter: string,
  agentInfo?: { name?: string }
): boolean {
  return adapter === "agy-acp" && agentInfo?.name === "Antigravity ACP Server";
}

export function normalizePermissionOptions(raw: unknown): CliPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: CliPermissionOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const optionId =
      typeof e.optionId === "string"
        ? e.optionId
        : typeof e.id === "string"
          ? e.id
          : undefined;
    if (!optionId) continue;
    out.push({
      optionId,
      name:
        typeof e.name === "string"
          ? e.name
          : typeof e.label === "string"
            ? (e.label as string)
            : undefined,
      kind: typeof e.kind === "string" ? (e.kind as string) : undefined
    });
  }
  return out;
}

export function pickAutoApprovedOption(
  options: CliPermissionOption[]
): CliPermissionOption | undefined {
  const allowOnce = options.find((o) => o.kind === "allow_once");
  if (allowOnce) return allowOnce;
  const allowAlways = options.find((o) => o.kind === "allow_always");
  if (allowAlways) return allowAlways;
  const idHint = options.find((o) => /^allow(-|_)?(once|always)?$/i.test(o.optionId));
  if (idHint) return idHint;
  return undefined;
}

export function shouldSkipWarmSessionLoad(input: {
  adapter: string;
  agentInfo?: { name?: string };
  warmSessionId?: string;
  requestedToolSessionId?: string;
}): boolean {
  return Boolean(
    isNativeAntigravityAcp(input.adapter, input.agentInfo) &&
      input.warmSessionId &&
      input.requestedToolSessionId &&
      input.warmSessionId === input.requestedToolSessionId
  );
}

export function emptyAcpTurnErrorMessage(input: {
  adapter: string;
  resumedOrWarm: boolean;
  pendingAskQuestion?: boolean;
  sessionId?: string;
  language?: string;
}): string | undefined {
  if (input.adapter !== "agy-acp" || !input.resumedOrWarm) return undefined;
  const isZh = String(input.language ?? "").startsWith("zh");
  const hint = input.sessionId
    ? isZh
      ? `可在终端运行 \`agy --conversation ${input.sessionId}\` 处理挂起步骤，或新建会话继续。`
      : `Run \`agy --conversation ${input.sessionId}\` in a terminal to resolve the pending step, or start a new conversation.`
    : isZh
      ? "请重试或新建会话继续。"
      : "Please retry or start a new conversation.";
  if (input.pendingAskQuestion) {
    return isZh
      ? `Agent 本轮未返回任何内容（上一轮 \`ask_question\` 交互未闭合导致会话挂起）。${hint}`
      : `The agent completed the turn without producing output (the session is wedged on an unresolved \`ask_question\` interaction). ${hint}`;
  }
  return isZh
    ? `Agent 本轮未返回任何内容（底层会话状态可能已挂起）。${hint}`
    : `The agent completed the turn without producing output (the underlying session state may be wedged). ${hint}`;
}

export function shouldRetryEmptyResumedDshTurn(input: {
  adapter: string;
  resumed: boolean;
  promptHadContent: boolean;
  resetAttempted: boolean;
}): boolean {
  return (
    input.adapter === "dsh-acp" &&
    input.resumed &&
    !input.promptHadContent &&
    !input.resetAttempted
  );
}

export function shouldDiscardAcpToolSession(input: {
  adapter: string;
  status: "done" | "failed" | "killed";
  promptStarted: boolean;
  promptHadContent: boolean;
  turnHadTerminalError: boolean;
}): boolean {
  return (
    input.adapter === "dsh-acp" &&
    (input.status !== "done" ||
      input.turnHadTerminalError ||
      (input.promptStarted && !input.promptHadContent))
  );
}

/** An ACP authentication method advertised by an agent in `initialize`.
 *  Stable ACP v1 supports agent-driven authentication. Draft agents may also
 *  advertise richer method types, which are kept here so we can reject them
 *  with an actionable error instead of pretending the client supports them. */
export interface AcpAuthMethod {
  id: string;
  type?: "agent" | "env_var" | "terminal";
  name?: string;
  description?: string;
  args?: string[];
  env?: Record<string, string>;
  _meta?: Record<string, unknown>;
}

export function selectAcpAuthMethod(
  methods: AcpAuthMethod[],
  env: NodeJS.ProcessEnv = process.env,
  preferredMethodId?: string
): AcpAuthMethod | undefined {
  const supported = methods.filter(
    (method) =>
      typeof method?.id === "string" &&
      method.id.length > 0 &&
      (method.type == null ||
        method.type === "agent" ||
        method.type === "terminal")
  );
  if (supported.length <= 1) return supported[0];

  if (preferredMethodId) {
    const preferred = supported.find((method) => method.id === preferredMethodId);
    if (preferred) return preferred;
  }

  const apiKeyMethod = supported.find((method) =>
    /api[-_ ]?key/i.test(`${method.id} ${method.name ?? ""}`)
  );
  const apiKeyMeta = apiKeyMethod?._meta?.["api-key"];
  const provider =
    apiKeyMeta && typeof apiKeyMeta === "object"
      ? String((apiKeyMeta as Record<string, unknown>).provider ?? "").toLowerCase()
      : "";
  const hasApiKey =
    provider === "openai"
      ? Boolean(env.CODEX_API_KEY || env.OPENAI_API_KEY)
      : provider === "anthropic"
        ? Boolean(env.ANTHROPIC_API_KEY)
        : false;
  if (apiKeyMethod && hasApiKey) return apiKeyMethod;

  const nativeClineMethod = supported.find((method) => method.id === "cline");
  if (nativeClineMethod) return nativeClineMethod;

  const interactiveMethods = supported.filter((method) =>
    /chat[-_ ]?gpt|oauth|browser|device|log[-_ ]?in|sign[-_ ]?in|account|subscription|github|google|wechat|ioa/i.test(
      `${method.id} ${method.name ?? ""} ${method.description ?? ""}`
    )
  );
  return interactiveMethods.length === 1 ? interactiveMethods[0] : undefined;
}

/** comatecli exits headless turns with this text instead of an ACP auth error. */
export function isAcpMissingCredentialMessage(message: string): boolean {
  return /no license or token provided/i.test(message);
}

/**
 * comate-acp advertises `comate-login` without `type: "terminal"` and only
 * starts `comatecli login` when its process is launched with `--login`.
 * Credentials are written to disk, so the follow-up ACP `authenticate` call
 * is not implemented and must be skipped.
 */
export function credentialFileLoginMethod(method: AcpAuthMethod): AcpAuthMethod {
  const text = `${method.id} ${method.name ?? ""} ${method.description ?? ""}`;
  if (method.id !== "comate-login" && !/comatecli\s+login/i.test(text)) {
    return method;
  }
  const args = [...(method.args ?? [])];
  if (!args.includes("--login")) args.push("--login");
  const previous = method._meta?.freebuddy;
  const freebuddy =
    previous && typeof previous === "object"
      ? { ...(previous as Record<string, unknown>) }
      : {};
  freebuddy.credentialFileLogin = true;
  return {
    ...method,
    type: method.type === "agent" ? "agent" : "terminal",
    args,
    _meta: { ...method._meta, freebuddy }
  };
}

export function skipsAuthenticateRpc(method: AcpAuthMethod): boolean {
  const freebuddy = method._meta?.freebuddy;
  return Boolean(
    freebuddy &&
      typeof freebuddy === "object" &&
      (freebuddy as Record<string, unknown>).credentialFileLogin === true
  );
}

export type AcpStreamItem =
  | {
      kind: "text";
      role: "assistant" | "user" | "system";
      content: string;
      append?: boolean;
      messageId?: string;
    }
  | { kind: "thinking"; content: string; append?: boolean; messageId?: string }
  | {
      kind: "tool-call";
      tool: string;
      input?: unknown;
      id?: string;
      status?: "pending" | "running" | "completed" | "failed";
      toolKind?:
        | "read"
        | "edit"
        | "delete"
        | "move"
        | "search"
        | "execute"
        | "think"
        | "fetch"
        | "mode"
        | "other";
      locations?: { path: string; line?: number }[];
      output?: string;
      isError?: boolean;
      toolOutputs?: AcpStreamItem[];
      replaceToolOutputs?: boolean;
    }
  | {
      kind: "tool-result";
      tool: string;
      id?: string;
      content: string;
      isError?: boolean;
    }
  | { kind: "command"; command: string; cwd?: string }
  | {
      kind: "command-output";
      content: string;
      stream?: "stdout" | "stderr";
    }
  | Extract<CliStreamItem, { kind: "file-edit" }>
  | {
      kind: "terminal-embed";
      terminalId: string;
      output?: string;
      truncated?: boolean;
      exitCode?: number | null;
      exited?: boolean;
      running?: boolean;
    }
  | { kind: "session"; sessionId: string; title?: string; updatedAt?: string }
  | {
      kind: "available-commands";
      commands: {
        name: string;
        description?: string;
        inputHint?: string;
      }[];
    }
  | {
      kind: "config-options";
      options: {
        id: string;
        name?: string;
        category?: string;
        type?: string;
        currentValue?: string;
        currentLabel?: string;
        description?: string;
        values?: { id: string; name?: string }[];
      }[];
    }
  | {
      kind: "plan";
      entries: {
        content: string;
        priority: "high" | "medium" | "low";
        status: "pending" | "in_progress" | "completed" | "cancelled";
      }[];
    }
  | {
      kind: "usage";
      runId?: string;
      usageScope?: "turn" | "session" | "unknown";
      runMetrics?: import("@freebuddy/protocol/cli").AgentRunMetrics;
      generationMeasurement?: import("@freebuddy/protocol/cli").GenerationMeasurement;
      inputTokens?: number;
      outputTokens?: number;
      totalCost?: number;
      contextUsed?: number;
      contextSize?: number;
      costAmount?: number;
      costCurrency?: string;
      cachedReadTokens?: number;
      cachedWriteTokens?: number;
      thoughtTokens?: number;
      totalTokens?: number;
      metrics?: {
        turns?: number;
        steps?: number;
        llmDurationMs?: number;
        modelCallDurationMs?: number;
        avgTtftMs?: number;
        tokensPerSecond?: number;
        cacheHitRate?: number;
        uncachedInputTokens?: number;
        cachedReadTokens?: number;
        cachedWriteTokens?: number;
        outputTokens?: number;
        thoughtTokens?: number;
        totalTokens?: number;
        rawSummary?: string;
      };
    }
  | {
      kind: "content-block";
      blockType: "image" | "audio" | "resource_link" | "resource";
      mimeType?: string;
      data?: string;
      uri?: string;
      name?: string;
      title?: string;
      description?: string;
      size?: number;
      text?: string;
    }
  | { kind: "error"; message: string; details?: string[]; terminal?: boolean }
  | { kind: "done"; exitCode?: number }
  | { kind: "raw"; content: string };

type AcpPlanEntry = Extract<AcpStreamItem, { kind: "plan" }>["entries"][number];

export function buildInitializeRequest(
  id: AcpRequestId,
  clientVersion =
    process.env.FB_APP_VERSION || process.env.npm_package_version || "unknown"
): AcpMessage & { params: InitializeRequest } {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        terminal: true,
        auth: { terminal: true },
        _meta: { freebuddy: { localDiffFiles: 1 } }
      },
      clientInfo: {
        name: "freebuddy",
        title: "FreeBuddy",
        version: clientVersion
      }
    }
  };
}

export function buildAuthenticateRequest(
  id: AcpRequestId,
  methodId: string
): AcpMessage & { params: AuthenticateRequest } {
  return {
    jsonrpc: "2.0",
    id,
    method: "authenticate",
    params: { methodId }
  };
}

export function buildLogoutRequest(
  id: AcpRequestId
): AcpMessage & { params: LogoutRequest } {
  return {
    jsonrpc: "2.0",
    id,
    method: "logout",
    params: {}
  };
}

export function buildTerminalOutputResponse(snapshot: {
  output: string;
  truncated: boolean;
  exited: boolean;
  exitCode?: number | null;
  signal?: string | null;
}): TerminalOutputResponse {
  return {
    output: snapshot.output,
    truncated: snapshot.truncated,
    ...(snapshot.exited
      ? {
          exitStatus: {
            exitCode: snapshot.exitCode ?? null,
            signal: snapshot.signal ?? null
          }
        }
      : {})
  };
}

export type AcpSessionStartMode = "new" | "load" | "resume";

/** Adapter-specific metadata forwarded through ACP session setup. */
export interface AcpSessionMeta {
  claudeCode?: {
    options?: {
      settings?: {
        autoCompactEnabled?: boolean;
        autoCompactWindow?: number;
      };
    };
  };
  [key: string]: unknown;
}

function withSessionMeta(
  params: Record<string, unknown>,
  sessionMeta?: AcpSessionMeta
): Record<string, unknown> {
  return sessionMeta ? { ...params, _meta: sessionMeta } : params;
}

export function selectAcpSessionStartMode(
  toolSessionId: string | undefined,
  agentCapabilities:
    | {
        loadSession?: unknown;
        sessionCapabilities?: { resume?: unknown };
      }
    | undefined
): AcpSessionStartMode {
  if (toolSessionId && agentCapabilities?.loadSession) return "load";
  if (toolSessionId && agentCapabilities?.sessionCapabilities?.resume) {
    return "resume";
  }
  return "new";
}

function extractAcpErrorText(err: unknown): string {
  const e = err as Error & { code?: number; data?: unknown };
  const parts: string[] = [String(e?.message ?? err)];
  if (typeof e?.data === "string") {
    parts.push(e.data);
  } else if (e?.data && typeof e.data === "object") {
    const data = e.data as Record<string, unknown>;
    if (typeof data.message === "string") parts.push(data.message);
    if (typeof data.details === "string") parts.push(data.details);
    try {
      parts.push(JSON.stringify(e.data));
    } catch {
      /* noop */
    }
  }
  return parts.join(" ");
}

/**
 * Detect ACP session/load or session/resume failures where the saved session
 * id is gone (process died, session GC'd, etc.). Cursor reports this as
 * `-32602 Invalid params` with nested `Session "…" not found`; other agents
 * may use `-32002` / "resource not found".
 *
 * Note: Cursor's `Failed to initialize session services` (-32603) occurs in
 * `initSharedServices()` before any session id is loaded or created (typically
 * a transient backend/network failure), so it must NOT discard the saved session.
 */
export function isMissingSavedSessionError(err: unknown): boolean {
  const e = err as Error & { code?: number; data?: unknown };
  const haystack = extractAcpErrorText(err);
  if (/already\s+has\s+an\s+active\s+writer/i.test(haystack)) {
    return false;
  }
  if (/failed to initialize session services/i.test(haystack)) {
    return false;
  }
  if (/session\s+["'`]?[^"'`\s]+["'`]?\s+not found/i.test(haystack)) {
    return true;
  }
  if (e?.code === -32002 && /resource not found/i.test(haystack)) {
    return true;
  }
  if (/session (?:load|resume|initialization) failed/i.test(haystack)) {
    return true;
  }
  return /saved (?:agent )?session.*(?:not found|no longer available|unavailable)/i.test(
    haystack
  );
}

/**
 * Detect transient ACP service initialization failures (such as Cursor's
 * `Failed to initialize session services` when `initSharedServices()` fails
 * on a flaky backend/TLS connection). Callers can safely retry while keeping
 * any saved session id intact.
 */
export function isTransientSessionServiceInitError(err: unknown): boolean {
  return /failed to initialize session services/i.test(
    extractAcpErrorText(err)
  );
}

/**
 * Unpacks structured ACP JSON-RPC error payloads (especially from Codex and other ACP agents)
 * and formats human-friendly error messages for users instead of generic "Internal error".
 */
export function formatAcpRpcError(err: unknown): string {
  if (!err) return "Unknown ACP error";
  if (typeof err === "string") return err;

  const e = err as { code?: number; message?: string; data?: unknown };
  const rawMessage = typeof e.message === "string" ? e.message.trim() : "";
  const data = e.data;

  let details = "";
  let dataMessage = "";
  let codexErrorInfo = "";
  let nestedErrorMessage = "";

  if (typeof data === "string") {
    details = data.trim();
  } else if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    if (typeof d.details === "string") details = d.details.trim();
    if (typeof d.message === "string") dataMessage = d.message.trim();
    if (typeof d.codexErrorInfo === "string") codexErrorInfo = d.codexErrorInfo.trim();
    if (typeof d.error === "string") nestedErrorMessage = d.error.trim();
    else if (d.error && typeof d.error === "object") {
      const ne = d.error as Record<string, unknown>;
      if (typeof ne.message === "string") nestedErrorMessage = ne.message.trim();
    }
  }

  const allTexts = [rawMessage, dataMessage, details, nestedErrorMessage, codexErrorInfo]
    .filter(Boolean)
    .join(" ");

  // 1. Detect usage limit exceeded (e.g. ChatGPT / Codex quota)
  const isUsageLimit =
    codexErrorInfo === "usageLimitExceeded" ||
    /usageLimitExceeded/i.test(allTexts) ||
    /hit\s+your\s+usage\s+limit/i.test(allTexts) ||
    /usage\s+limit\s+exceeded/i.test(allTexts) ||
    /exceeded\s+your\s+(?:current\s+)?quota/i.test(allTexts);

  if (isUsageLimit) {
    const timeMatch = allTexts.match(/try\s+again\s+at\s+([^,.;)]+)/i);
    const retryTime = timeMatch ? timeMatch[1].trim() : undefined;
    const basePrompt = retryTime
      ? `账户额度已用尽，预计于 ${retryTime} 恢复。`
      : `账户额度已用尽（usageLimitExceeded）。`;

    const extra = dataMessage || details || (rawMessage && !/^internal error$/i.test(rawMessage) ? rawMessage : "");
    if (extra) {
      return `${basePrompt} ${extra}`;
    }
    return `${basePrompt} 请稍后重试或前往对应平台升级账户配额。`;
  }

  // 2. Detect active writer conflict (e.g. concurrent session access in Codex)
  const isActiveWriter =
    /already\s+has\s+an\s+active\s+writer/i.test(allTexts) ||
    /\bactive\s+writer\b/i.test(allTexts);

  if (isActiveWriter) {
    const threadMatch = allTexts.match(/(?:thread|session)\s+([a-zA-Z0-9_-]+)\s+already\s+has\s+an\s+active\s+writer/i);
    const threadId = threadMatch ? threadMatch[1] : undefined;
    const threadSuffix = threadId ? `（会话 ID: ${threadId}）` : "";
    return `该会话${threadSuffix}正被另一个 Codex/ChatGPT 实例占用，请关闭其他客户端后重试（thread already has an active writer）。`;
  }

  // 3. Detect transient session service initialization failures (e.g. Cursor initSharedServices network failure)
  if (/failed to initialize session services/i.test(allTexts)) {
    return "Agent 会话服务初始化失败（Failed to initialize session services），通常为连接服务端网络或代理异常，原会话已保留，请检查网络连通性后重试。";
  }

  // 4. Fallback for other errors: prefer specific details/message over generic "Internal error"
  const isGeneric = !rawMessage || /^internal error$/i.test(rawMessage) || /^request error$/i.test(rawMessage);
  if (isGeneric) {
    if (details) return details;
    if (dataMessage) return dataMessage;
    if (nestedErrorMessage) return nestedErrorMessage;
    if (codexErrorInfo) return `Codex error: ${codexErrorInfo}`;
    return rawMessage || "Internal error";
  }

  // If rawMessage is specific, append details if not already present
  if (details && !rawMessage.includes(details)) {
    return `${rawMessage}: ${details}`;
  }
  if (dataMessage && !rawMessage.includes(dataMessage)) {
    return `${rawMessage}: ${dataMessage}`;
  }
  return rawMessage;
}

export function buildSessionNewRequest(
  id: AcpRequestId,
  cwd?: string,
  mcpServers: AcpStdioMcpServer[] = [],
  sessionMeta?: AcpSessionMeta
): AcpMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/new",
    params: withSessionMeta(
      {
        cwd: cwd || process.cwd(),
        mcpServers
      },
      sessionMeta
    )
  };
}

export function buildSessionResumeRequest(
  id: AcpRequestId,
  sessionId: string,
  cwd?: string,
  mcpServers: AcpStdioMcpServer[] = [],
  sessionMeta?: AcpSessionMeta
): AcpMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/resume",
    params: withSessionMeta(
      {
        sessionId,
        cwd: cwd || process.cwd(),
        mcpServers
      },
      sessionMeta
    )
  };
}

export function buildSessionLoadRequest(
  id: AcpRequestId,
  sessionId: string,
  cwd?: string,
  mcpServers: AcpStdioMcpServer[] = [],
  sessionMeta?: AcpSessionMeta
): AcpMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/load",
    params: withSessionMeta(
      {
        sessionId,
        cwd: cwd || process.cwd(),
        mcpServers
      },
      sessionMeta
    )
  };
}

export interface AcpPromptAttachment {
  path: string;
  kind: "image" | "document" | "code";
  mimeType?: string;
  name?: string;
}

const MAX_PROMPT_IMAGE_BYTES = 50 * 1024 * 1024;

function readImageBase64(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_PROMPT_IMAGE_BYTES) return undefined;
    return fs.readFileSync(filePath).toString("base64");
  } catch {
    return undefined;
  }
}

function normalizeResourceLinkMime(mimeType: string): string {
  return mimeType === "application/json" ? "text/plain" : mimeType;
}

function resourceLinkBlock(attachment: AcpPromptAttachment) {
  const uri = attachment.path.startsWith("file:")
    ? attachment.path
    : pathToFileURL(path.resolve(attachment.path)).href;
  return {
    type: "resource_link",
    uri,
    ...(attachment.name ? { name: attachment.name } : {}),
    ...(attachment.mimeType
      ? { mimeType: normalizeResourceLinkMime(attachment.mimeType) }
      : {})
  };
}

export function buildPromptContentBlocks(
  prompt: string,
  attachments: AcpPromptAttachment[] = []
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  const text = prompt.trim();
  if (text) blocks.push({ type: "text", text });

  for (const attachment of attachments) {
    if (attachment.kind === "image") {
      const data = readImageBase64(attachment.path);
      if (data) {
        blocks.push({
          type: "image",
          mimeType: attachment.mimeType ?? "image/png",
          data
        });
        continue;
      }
    }
    blocks.push(resourceLinkBlock(attachment));
  }

  if (!blocks.length) {
    blocks.push({ type: "text", text: prompt });
  }
  return blocks;
}

export function buildSessionPromptRequest(
  id: AcpRequestId,
  sessionId: string,
  prompt: string,
  attachments?: AcpPromptAttachment[]
): AcpMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: buildPromptContentBlocks(prompt, attachments)
    }
  };
}

export function buildSessionCancelNotification(sessionId: string): AcpMessage {
  return {
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId }
  };
}

export function buildSessionCloseRequest(
  id: AcpRequestId,
  sessionId: string
): AcpMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/close",
    params: { sessionId }
  };
}

export function buildSessionSetConfigOptionRequest(
  id: AcpRequestId,
  sessionId: string,
  configId: string,
  value: string
): AcpMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/set_config_option",
    params: {
      sessionId,
      configId,
      value
    }
  };
}

export function buildSessionSetModeRequest(
  id: AcpRequestId,
  sessionId: string,
  modeId: string
): AcpMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/set_mode",
    params: {
      sessionId,
      modeId
    }
  };
}

export function buildSessionListRequest(
  id: AcpRequestId,
  cwd?: string
): AcpMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/list",
    params: cwd ? { cwd } : {}
  };
}

export function parseAcpLine(line: string): AcpMessage | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed?.jsonrpc !== "2.0") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function stringifyValue(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toolOutputText(value: unknown): string {
  if (value == null || typeof value === "string") return stringifyValue(value);
  if (typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const direct = record.output ?? record.content ?? record.text;
    if (direct != null) return stringifyValue(direct);
  }
  return stringifyValue(value);
}

export function textFromContent(content: any): string {
  if (typeof content === "string") return content;
  if (content?.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  if (typeof content?.text === "string") return content.text;
  return stringifyValue(content);
}

export type ContentBlockRole = "assistant" | "user" | "system";

export interface ContentBlockOptions {
  role?: ContentBlockRole;
  append?: boolean;
  asThinking?: boolean;
  messageId?: string;
}

/** Map an ACP ContentBlock to normalized stream items. */
export function contentBlockToItems(
  block: any,
  options: ContentBlockOptions = {}
): AcpStreamItem[] {
  if (!block || typeof block !== "object") return [];
  const type = String(block.type ?? "");

  switch (type) {
    case "text": {
      const text = typeof block.text === "string" ? block.text : "";
      if (!text) return [];
      if (options.asThinking) {
        return [
          {
            kind: "thinking",
            content: text,
            append: options.append,
            ...(options.messageId ? { messageId: options.messageId } : {})
          }
        ];
      }
      return [
        {
          kind: "text",
          role: options.role ?? "assistant",
          content: text,
          append: options.append,
          ...(options.messageId ? { messageId: options.messageId } : {})
        }
      ];
    }
    case "image": {
      const data = typeof block.data === "string" ? block.data : "";
      if (!data) return [];
      return [
        {
          kind: "content-block",
          blockType: "image",
          data,
          mimeType:
            typeof block.mimeType === "string" ? block.mimeType : "image/png"
        }
      ];
    }
    case "audio": {
      const data = typeof block.data === "string" ? block.data : "";
      if (!data) return [];
      return [
        {
          kind: "content-block",
          blockType: "audio",
          data,
          mimeType:
            typeof block.mimeType === "string" ? block.mimeType : "audio/wav"
        }
      ];
    }
    case "resource_link": {
      const uri = typeof block.uri === "string" ? block.uri : "";
      if (!uri) return [];
      return [
        {
          kind: "content-block",
          blockType: "resource_link",
          uri,
          ...(typeof block.name === "string" ? { name: block.name } : {}),
          ...(typeof block.title === "string" ? { title: block.title } : {}),
          ...(typeof block.description === "string"
            ? { description: block.description }
            : {}),
          ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
          ...(typeof block.size === "number" ? { size: block.size } : {})
        }
      ];
    }
    case "resource": {
      const resource = block.resource;
      if (!resource || typeof resource !== "object") return [];
      const uri = typeof resource.uri === "string" ? resource.uri : undefined;
      const text = typeof resource.text === "string" ? resource.text : undefined;
      const data = typeof resource.blob === "string" ? resource.blob : undefined;
      if (!uri && !text && !data) return [];
      return [
        {
          kind: "content-block",
          blockType: "resource",
          ...(uri ? { uri } : {}),
          ...(text ? { text } : {}),
          ...(data ? { data } : {}),
          ...(typeof resource.mimeType === "string"
            ? { mimeType: resource.mimeType }
            : {})
        }
      ];
    }
    default:
      return [{ kind: "raw", content: stringifyValue(block) }];
  }
}

function toolCallContentToItems(entries: any[], input?: any, snippet = false): AcpStreamItem[] {
  const out: AcpStreamItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    switch (entry.type) {
      case "content":
        if (entry.content) out.push(...contentBlockToItems(entry.content));
        break;
      case "diff": {
        const path = typeof entry.path === "string" ? entry.path : "";
        if (!path) break;
        const hasOld = typeof entry.oldText === "string";
        const hasNew = typeof entry.newText === "string";
        const patch = typeof entry.patch === "string" && entry.patch.trim() ? entry.patch : undefined;
        const explicitAction = entry.action ?? entry._meta?.freebuddy?.action;
        const action: "create" | "update" | "delete" =
          explicitAction === "create" || explicitAction === "delete" || explicitAction === "update"
            ? explicitAction
            : !hasOld && !patch
              ? "create"
              : !hasNew && !patch
                ? "delete"
                : "update";
        out.push({
          kind: "file-edit",
          path,
          action,
          ...(hasOld ? { oldText: entry.oldText } : {}),
          ...(hasNew ? { newText: entry.newText } : {}),
          ...(patch ? { patch } : {}),
          ...(snippet || entry._meta?.freebuddy?.partial === true ||
            (typeof input?.old_string === "string" && typeof input?.new_string === "string" &&
              entry.oldText === input.old_string && entry.newText === input.new_string) ? { partial: true } : {}),
          ...(entry._meta?.freebuddy?.truncated === true ? { truncated: true } : {})
        });
        break;
      }
      case "terminal": {
        const terminalId =
          typeof entry.terminalId === "string" ? entry.terminalId : "";
        if (terminalId) {
          out.push({ kind: "terminal-embed", terminalId });
        }
        break;
      }
      default:
        break;
    }
  }
  // Codex apply_patch can emit one old/new snippet per hunk, without rawInput
  // or partial metadata. Multiple pairs for a path in one tool response cannot
  // each be treated as the complete document.
  const snippetCounts = new Map<string, number>();
  for (const item of out) {
    if (item.kind === "file-edit" && item.action === "update" && !item.patch &&
      item.oldText !== undefined && item.newText !== undefined) {
      snippetCounts.set(item.path, (snippetCounts.get(item.path) ?? 0) + 1);
    }
  }
  return out.map(item => item.kind === "file-edit" && item.action === "update" && !item.patch &&
    item.oldText !== undefined && item.newText !== undefined && (snippetCounts.get(item.path) ?? 0) > 1
    ? { ...item, partial: true } : item);
}

type ToolCallItem = Extract<AcpStreamItem, { kind: "tool-call" }>;

function normalizeToolStatus(
  value: unknown
): ToolCallItem["status"] | undefined {
  if (value === "in_progress") return "running";
  return value === "pending" ||
    value === "running" ||
    value === "completed" ||
    value === "failed"
    ? value
    : undefined;
}

function normalizeToolKind(value: unknown): ToolCallItem["toolKind"] | undefined {
  const kinds = new Set([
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
  const kind = String(value ?? "");
  return kinds.has(kind) ? (kind as ToolCallItem["toolKind"]) : undefined;
}

function normalizeLocations(
  locations: unknown
): ToolCallItem["locations"] | undefined {
  if (!Array.isArray(locations)) return undefined;
  const out = locations
    .map((location) => ({
      path: typeof location?.path === "string" ? location.path : "",
      ...(typeof location?.line === "number" ? { line: location.line } : {})
    }))
    .filter((location) => location.path.length > 0);
  return out.length ? out : undefined;
}

function buildToolCallItem(
  update: any,
  isUpdate: boolean
): ToolCallItem | undefined {
  const id =
    update?.toolCallId == null ? undefined : String(update.toolCallId);
  if (!id) return undefined;

  const item: ToolCallItem = {
    kind: "tool-call",
    id,
    tool: String(update.title ?? update.kind ?? "tool")
  };

  const streamingContent =
    Array.isArray(update.content) && update.content.length > 0;
  if (!isUpdate) {
    if (update.rawInput !== undefined) item.input = update.rawInput;
  } else if (update.rawInput !== undefined && !streamingContent) {
    item.input = update.rawInput;
  }

  const status = normalizeToolStatus(update.status);
  if (status) item.status = status;
  else if (!isUpdate) item.status = "pending";

  const toolKind = normalizeToolKind(update.kind);
  if (toolKind) item.toolKind = toolKind;

  const locations = normalizeLocations(update.locations);
  if (locations) item.locations = locations;

  if (Array.isArray(update.content)) {
    item.toolOutputs = toolCallContentToItems(update.content, update.rawInput, update._meta?.claudeCode?.toolName === "Edit");
    item.replaceToolOutputs = true;
  }

  const completeEdit = fileEditFromToolResponse(update);
  if (completeEdit) {
    const outputs = item.toolOutputs ?? [];
    item.toolOutputs = outputs.some(output => output.kind === "file-edit")
      ? outputs.map(output => output.kind === "file-edit" && output.path === completeEdit.path ? completeEdit : output)
      : [...outputs, completeEdit];
    item.replaceToolOutputs = true;
  }

  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    item.output = toolOutputText(update.rawOutput);
  }
  if (update.status === "failed") item.isError = true;

  if (item.toolOutputs?.length) {
    if (update.rawOutput != null) {
      const rawText = stringifyValue(update.rawOutput);
      const blockPatch = extractFileDiffPatch(rawText);
      const patchVal = blockPatch ?? rawText;
      if (patchVal) {
        for (const outItem of item.toolOutputs) {
          if (outItem.kind === "file-edit" && (
            (!outItem.patch && !outItem.oldText && !outItem.newText) ||
            (blockPatch && outItem.patch?.trim() === blockPatch.trim()))) {
            outItem.patch = patchVal;
          }
        }
      }
    }
  } else {
    if (update.kind === "execute" && update.rawInput?.command) {
      item.toolOutputs = [
        {
          kind: "command",
          command: String(update.rawInput.command),
          ...(update.rawInput.cwd ? { cwd: String(update.rawInput.cwd) } : {})
        }
      ];
    } else if (update.kind === "edit" && update.locations?.[0]?.path) {
      item.toolOutputs = [
        {
          kind: "file-edit",
          path: String(update.locations[0].path),
          action: actionFromToolKind(update.kind),
          ...(update.rawOutput != null
            ? { patch: stringifyValue(update.rawOutput) }
            : {})
        }
      ];
    }
  }

  if (isUpdate && typeof update.title === "string" && update.title) {
    item.tool = update.title;
  }

  return item;
}

function actionFromToolKind(kind: unknown): "create" | "update" | "delete" {
  return kind === "delete" ? "delete" : "update";
}

function num(update: any, key: string): number | undefined {
  const v = update?.[key];
  return typeof v === "number" ? v : undefined;
}

function planPriority(value: unknown): "high" | "medium" | "low" {
  return value === "high" || value === "low" ? value : "medium";
}

function planStatus(
  value: unknown
): "pending" | "in_progress" | "completed" | "cancelled" {
  return value === "in_progress" ||
    value === "completed" ||
    value === "cancelled"
    ? value
    : "pending";
}

function planEntries(update: any): AcpPlanEntry[] {
  if (!Array.isArray(update?.entries)) return [];
  return normalizePlanEntries(update.entries);
}

function todoEntries(update: any): AcpPlanEntry[] {
  const todos =
    update?.rawInput?.todos ??
    update?.rawOutput?.metadata?.todos ??
    update?.rawOutput?.todos;
  return Array.isArray(todos) ? normalizePlanEntries(todos) : [];
}

function normalizePlanEntries(entries: any[]): AcpPlanEntry[] {
  return entries
    .map((entry: any) => ({
      content: typeof entry?.content === "string" ? entry.content.trim() : "",
      priority: planPriority(entry?.priority),
      status: planStatus(entry?.status)
    }))
    .filter((entry: AcpPlanEntry) => entry.content.length > 0);
}

type AvailableCommandItem = Extract<
  AcpStreamItem,
  { kind: "available-commands" }
>["commands"][number];

export type ConfigOptionItem = Extract<
  AcpStreamItem,
  { kind: "config-options" }
>["options"][number];

function normalizeAvailableCommands(update: any): AvailableCommandItem[] {
  const rawCommands = update?.availableCommands ?? update?.available_commands;
  if (!Array.isArray(rawCommands)) return [];
  return rawCommands
    .map((command: any) => ({
      name: typeof command?.name === "string" ? command.name.trim() : "",
      ...(typeof command?.description === "string"
        ? { description: command.description }
        : {}),
      ...(typeof command?.input?.hint === "string"
        ? { inputHint: command.input.hint }
        : {})
    }))
    .filter((command: AvailableCommandItem) => command.name.length > 0);
}

function normalizeConfigOptions(update: any): ConfigOptionItem[] {
  const rawOptions = update?.configOptions ?? update?.config_options;
  if (!Array.isArray(rawOptions)) return [];
  return normalizeConfigOptionList(rawOptions);
}

export function acpModelSelectionMatches(adapter: string, actual: string, requested: string): boolean {
  const normalize = (value: string) => value.trim().replace(/\[(?:none|low|medium|high|xhigh|max)\]$/i, "");
  const selection = (value: string): [string, string] => {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.length === 2 && parsed.every((part) => typeof part === "string")) {
        return [parsed[0], normalize(parsed[1])];
      }
    } catch { /* Legacy clients select a bare model ID. */ }
    return ["deepseek-official", normalize(value)];
  };
  if (adapter !== "dsh-acp") return normalize(actual) === normalize(requested);
  const a = selection(actual), b = selection(requested);
  return a[0] === b[0] && a[1] === b[1];
}

function configOptionValueId(value: any): string {
  const raw = value?.id ?? value?.value;
  return raw == null ? "" : String(raw);
}

function configOptionValuesSource(option: any): any[] | undefined {
  const nested = option?.options;
  if (Array.isArray(nested)) {
    if (
      nested.length === 0 ||
      nested[0]?.value != null ||
      nested[0]?.id != null ||
      typeof nested[0]?.name === "string"
    ) {
      // ACP select options can be grouped by provider; the composer consumes flat values.
      return nested.flatMap((value: any) =>
        Array.isArray(value?.options) && typeof value?.group === "string"
          ? configOptionValuesSource(value) ?? []
          : [value]
      );
    }
  }
  if (nested && typeof nested === "object" && Array.isArray(nested.values)) {
    return nested.values;
  }
  if (Array.isArray(option?.values)) return option.values;
  return undefined;
}

function configOptionLabel(
  option: any,
  currentValue: string | undefined
): string | undefined {
  const values = configOptionValuesSource(option);
  if (!Array.isArray(values) || !currentValue) return undefined;
  const match = values.find(
    (value: any) => configOptionValueId(value) === currentValue
  );
  return typeof match?.name === "string" ? match.name : undefined;
}

function normalizeConfigOptionList(rawOptions: any[]): ConfigOptionItem[] {
  return rawOptions
    .map((option: any) => {
      const id =
        typeof option?.id === "string"
          ? option.id
          : typeof option?.name === "string"
            ? option.name
            : "";
      const currentValueRaw = option?.currentValue ?? option?.current_value ?? option?.value;
      const currentValue =
        typeof currentValueRaw === "string"
          ? currentValueRaw
          : currentValueRaw != null
            ? String(currentValueRaw)
            : undefined;
      const valuesSource = configOptionValuesSource(option);
      const values = Array.isArray(valuesSource)
        ? valuesSource
            .map((value: any) => ({
              id: configOptionValueId(value),
              ...(typeof value?.name === "string" ? { name: value.name } : {})
            }))
            .filter((value: { id: string }) => value.id.length > 0)
        : undefined;
      return {
        id: id.trim(),
        ...(typeof option?.name === "string" ? { name: option.name } : {}),
        ...(typeof option?.category === "string"
          ? { category: option.category }
          : {}),
        ...(typeof option?.type === "string" ? { type: option.type } : {}),
        ...(currentValue ? { currentValue } : {}),
        ...(configOptionLabel(option, currentValue)
          ? { currentLabel: configOptionLabel(option, currentValue) }
          : {}),
        ...(typeof option?.description === "string"
          ? { description: option.description }
          : {}),
        ...(values?.length ? { values } : {})
      };
    })
    .filter((option: ConfigOptionItem) => option.id.length > 0);
}

function legacyModesAndModelsToConfigOptions(result: any): ConfigOptionItem[] {
  const options: ConfigOptionItem[] = [];
  const modes = result?.modes;
  if (modes && typeof modes === "object") {
    const currentModeId = modes.currentModeId ?? modes.current_mode_id;
    const availableModes = modes.availableModes ?? modes.available_modes;
    if (currentModeId || Array.isArray(availableModes)) {
      const values = Array.isArray(availableModes)
        ? availableModes
            .map((mode: any) => ({
              id: String(mode.id ?? mode.modeId ?? mode.mode_id ?? ""),
              ...(typeof mode.name === "string" ? { name: mode.name } : {})
            }))
            .filter((value: { id: string }) => value.id.length > 0)
        : undefined;
      const currentValue = currentModeId ? String(currentModeId) : undefined;
      options.push({
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        ...(currentValue
          ? {
              currentValue,
              currentLabel: values?.find((value) => value.id === currentValue)?.name
            }
          : {}),
        ...(values?.length ? { values } : {})
      });
    }
  }

  const models = result?.models;
  if (models && typeof models === "object") {
    const currentModelId = models.currentModelId ?? models.current_model_id;
    const availableModels = models.availableModels ?? models.available_models;
    if (currentModelId || Array.isArray(availableModels)) {
      const values = Array.isArray(availableModels)
        ? availableModels
            .map((model: any) => ({
              id: String(
                model.modelId ?? model.model_id ?? model.id ?? ""
              ),
              ...(typeof model.name === "string" ? { name: model.name } : {})
            }))
            .filter((value: { id: string }) => value.id.length > 0)
        : undefined;
      const currentValue = currentModelId ? String(currentModelId) : undefined;
      options.push({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        ...(currentValue
          ? {
              currentValue,
              currentLabel: values?.find((value) => value.id === currentValue)?.name
            }
          : {}),
        ...(values?.length ? { values } : {})
      });
    }
  }

  return options;
}

function dedupeConfigOptions(options: ConfigOptionItem[]): ConfigOptionItem[] {
  const seen = new Set<string>();
  const out: ConfigOptionItem[] = [];
  for (const option of options) {
    if (seen.has(option.id)) continue;
    seen.add(option.id);
    out.push(option);
  }
  return out;
}

export function acpSessionSetupToItems(
  sessionId: string,
  result: any
): AcpStreamItem[] {
  if (!result || typeof result !== "object") return [];

  const items: AcpStreamItem[] = [];
  const resolvedSessionId = String(
    result.sessionId ?? result.session_id ?? sessionId ?? ""
  );
  const title =
    typeof result.title === "string" && result.title.trim()
      ? result.title.trim()
      : typeof result._meta?.kimi?.session?.title === "string" &&
          result._meta.kimi.session.title.trim()
        ? result._meta.kimi.session.title.trim()
        : undefined;
  const updatedAt =
    typeof result.updatedAt === "string"
      ? result.updatedAt
      : typeof result.updated_at === "string"
        ? result.updated_at
        : typeof result._meta?.kimi?.session?.updatedAt === "string"
          ? result._meta.kimi.session.updatedAt
          : undefined;

  if (resolvedSessionId || title || updatedAt) {
    items.push({
      kind: "session",
      sessionId: resolvedSessionId || String(sessionId),
      ...(title ? { title } : {}),
      ...(updatedAt ? { updatedAt } : {})
    });
  }

  const configOptions = dedupeConfigOptions([
    ...normalizeConfigOptions(result),
    ...legacyModesAndModelsToConfigOptions(result)
  ]);
  if (configOptions.length) {
    items.push({ kind: "config-options", options: configOptions });
  }

  const commands = normalizeAvailableCommands(result);
  if (commands.length) {
    items.push({ kind: "available-commands", commands });
  }

  return items;
}

export function hasAcpModeConfigOption(result: any): boolean {
  const rawOptions = result?.configOptions ?? result?.config_options;
  return (
    Array.isArray(rawOptions) &&
    rawOptions.some(
      (option: any) =>
        option?.id === "mode" || option?.category === "mode"
    )
  );
}

/** Avoid Claude Code's `auto` mode classifier (which emits repeated billing
 *  warnings on third-party gateways) when FreeBuddy owns approval decisions. */
export function resolveClaudeAcpModeOverride(input: {
  adapter: string;
  approvalMode?: "auto" | "ask";
  setupOptions: ConfigOptionItem[];
  requestedMode?: string;
}):
  | { modeOptionId: string; value?: string; clearRequestedMode: boolean }
  | undefined {
  if (input.adapter !== "claude-agent-acp" && input.adapter !== "claude") {
    return undefined;
  }
  const modeOption = input.setupOptions.find(
    (option) => option.id === "mode" || option.category === "mode"
  );
  if (!modeOption) return undefined;

  const availableIds = new Set(
    (modeOption.values ?? []).map((value) => value.id)
  );
  const currentMode = modeOption.currentValue;
  const requested = input.requestedMode?.trim() || undefined;

  let targetMode: string | undefined;
  if (input.approvalMode === "auto") {
    if (requested && requested !== "auto") {
      targetMode = requested;
    } else if (currentMode === "auto" || requested === "auto") {
      targetMode = availableIds.has("bypassPermissions")
        ? "bypassPermissions"
        : availableIds.has("default")
          ? "default"
          : undefined;
    }
  } else {
    const staleElevatedAskMode =
      input.approvalMode === "ask" &&
      (currentMode === "bypassPermissions" || requested === "bypassPermissions");
    if (requested && requested !== "auto" && !staleElevatedAskMode) {
      targetMode = requested;
    } else if (
      currentMode === "auto" ||
      requested === "auto" ||
      staleElevatedAskMode
    ) {
      targetMode = availableIds.has("default") ? "default" : undefined;
    }
  }

  if (!targetMode) {
    return requested === "auto"
      ? { modeOptionId: modeOption.id, clearRequestedMode: true }
      : undefined;
  }
  if (targetMode === currentMode) {
    return { modeOptionId: modeOption.id, clearRequestedMode: true };
  }
  return {
    modeOptionId: modeOption.id,
    value: targetMode,
    clearRequestedMode: false
  };
}

export function acpSessionListToItems(
  sessionId: string,
  listResult: any
): AcpStreamItem[] {
  const sessions = listResult?.sessions;
  if (!Array.isArray(sessions)) return [];
  const match = sessions.find(
    (entry: any) =>
      String(entry?.sessionId ?? entry?.session_id ?? "") === sessionId
  );
  return match ? acpSessionSetupToItems(sessionId, match) : [];
}

export function acpPromptResultToItems(result: any): AcpStreamItem[] {
  if (!result || typeof result !== "object") return [];
  const items: AcpStreamItem[] = [];
  const usage = result.usage;
  const meta = result._meta;
  const metrics = meta?.metrics ?? result.metrics;

  if (usage || metrics) {
    items.push({
      kind: "usage",
      // PromptResponse.usage is turn-scoped. Vendor metadata needs an
      // explicit scope before its token counters can represent this run.
      usageScope: usage || metrics?.usageScope === "turn" ? "turn" : "unknown",
      inputTokens: usage ? inputTokensIncludingCache(usage) : metrics?.totalInputTokens ?? metrics?.inputTokens,
      outputTokens: usage ? usage.outputTokens : metrics?.outputTokens,
      cachedReadTokens: usage?.cachedReadTokens ?? metrics?.cachedReadTokens,
      cachedWriteTokens: usage?.cachedWriteTokens ?? metrics?.cachedWriteTokens,
      thoughtTokens: usage?.thoughtTokens ?? metrics?.thoughtTokens,
      totalTokens: usage?.totalTokens ?? metrics?.totalTokens,
      ...(metrics
        ? {
            metrics: {
              turns: metrics.turns,
              steps: metrics.steps,
              llmDurationMs: metrics.llmDurationMs,
              modelCallDurationMs: metrics.modelCallDurationMs,
              avgTtftMs: metrics.avgTtftMs,
              tokensPerSecond: metrics.tokensPerSecond,
              cacheHitRate: metrics.cacheHitRate,
              uncachedInputTokens: metrics.uncachedInputTokens,
              cachedReadTokens: metrics.cachedReadTokens,
              cachedWriteTokens: metrics.cachedWriteTokens,
              outputTokens: metrics.outputTokens,
              thoughtTokens: metrics.thoughtTokens,
              totalTokens: metrics.totalTokens,
              rawSummary: metrics.rawSummary
            }
          }
        : {})
    });
  }

  return items;
}

/**
 * Reads `update._meta.codex.error`, the structured channel codex-acp uses to
 * relay retryable upstream gateway errors (e.g. HTTP 422 from the model
 * endpoint). Without this, the error is invisible until retries are exhausted,
 * at which point the raw error body is emitted as an `agent_message_chunk`
 * and rendered as if it were an assistant reply (see codex-acp issues #340
 * and #355). The message is intentionally stable across retry attempts so
 * adjacent identical error items collapse into one UI entry
 * (see conversationUtils.ts adjacent-error dedupe).
 */
function codexMetaErrorToItems(meta: unknown): AcpStreamItem[] {
  if (!meta || typeof meta !== "object") return [];
  const codex = (meta as { codex?: { error?: unknown } }).codex;
  const error = codex?.error;
  if (!error || typeof error !== "object") return [];
  const e = error as {
    message?: unknown;
    additionalDetails?: unknown;
    codexErrorInfo?: unknown;
    willRetry?: unknown;
  };
  const info = e.codexErrorInfo as
    | { responseStreamDisconnected?: { httpStatusCode?: unknown } }
    | string
    | undefined;
  const httpStatus =
    typeof info === "object" && info !== null
      ? info.responseStreamDisconnected?.httpStatusCode
      : undefined;
  const message = typeof e.message === "string" ? e.message : "";
  const additionalDetails =
    typeof e.additionalDetails === "string" ? e.additionalDetails : "";

  if (
    info === "usageLimitExceeded" ||
    /usageLimitExceeded|hit\s+your\s+usage\s+limit/i.test(message) ||
    /usageLimitExceeded|hit\s+your\s+usage\s+limit/i.test(additionalDetails)
  ) {
    const timeMatch = (message + " " + additionalDetails).match(/try\s+again\s+at\s+([^,.;)]+)/i);
    const retryTime = timeMatch ? timeMatch[1].trim() : undefined;
    const headline = retryTime
      ? `账户额度已用尽，预计于 ${retryTime} 恢复`
      : `账户额度已用尽（usageLimitExceeded）`;
    const details: string[] = [];
    if (message) details.push(message);
    if (additionalDetails) details.push(additionalDetails);
    return [
      {
        kind: "error",
        message: `${headline} — the turn did not complete.`,
        details,
        terminal: true
      }
    ];
  }

  const attemptMatch = message.match(/(\d+)\s*\/\s*\d+/);
  const attempt = attemptMatch ? attemptMatch[1] : undefined;

  // Pull the provider's own reason ("Insufficient account balance", "content
  // input null", …) out of `unexpected status <code> <phrase>: <reason>` so it
  // lands in the headline instead of being buried in the collapsed log.
  const reasonMatch = additionalDetails.match(
    /^unexpected status \d+[^:]*: (.+?)(?:, url: .*)?$/
  );
  const reason = reasonMatch
    ? reasonMatch[1]
        .replace(
          /\s*(?:\(|\[|,\s*)request(?:[_ -]?id)?\s*[:=]\s*[^\])\],;]+(?:\)|\])?/gi,
          ""
        )
        .trim()
        .slice(0, 200)
    : "";

  const statusText = typeof httpStatus === "number" ? ` (HTTP ${httpStatus})` : "";
  const reasonText = reason ? `: ${reason}` : "";
  const headline = `Upstream gateway error${statusText}${reasonText}`;
  const nonRetryableHttpError =
    typeof httpStatus === "number" &&
    httpStatus >= 400 &&
    httpStatus < 500 &&
    ![408, 409, 425, 429].includes(httpStatus);
  const terminal = nonRetryableHttpError || e.willRetry === false;
  const subline =
    nonRetryableHttpError
      ? "the request was rejected; the turn did not complete."
      : e.willRetry === false
      ? "codex gave up after retries; the turn did not complete."
      : "codex is retrying the request…";
  const details: string[] = [];
  if (attempt) details.push(`Retry attempt ${attempt}.`);
  if (message) details.push(message);
  if (additionalDetails) details.push(additionalDetails);
  return [
    {
      kind: "error",
      message: `${headline} — ${subline}`,
      details,
      ...(terminal ? { terminal: true } : {})
    }
  ];
}

/** Return a stable failure message when retrying cannot make a 4xx succeed. */
export function acpNonRetryableUpstreamError(update: any): string | undefined {
  const status =
    update?._meta?.codex?.error?.codexErrorInfo?.responseStreamDisconnected
      ?.httpStatusCode;
  if (
    typeof status !== "number" ||
    status < 400 ||
    status >= 500 ||
    [408, 409, 425, 429].includes(status)
  ) {
    return undefined;
  }
  const error = codexMetaErrorToItems(update?._meta).find(
    (item): item is Extract<AcpStreamItem, { kind: "error" }> =>
      item.kind === "error"
  );
  return error?.message;
}

export function acpUpdateToItems(
  update: any,
  fallbackSessionId?: string,
  adapter?: string,
  options?: { legacyAgyBridge?: boolean }
): AcpStreamItem[] {
  const type = String(update?.sessionUpdate ?? "");
  switch (type) {
    case "user_message_chunk":
      return [];
    case "agent_message_chunk":
      {
        const text = textFromContent(update.content).trim();
        // Native ACP can return provider failures as warning text with end_turn.
        if (adapter === "agy-acp" && options?.legacyAgyBridge === false &&
            /^⚠\s*[A-Z][A-Z_]+\s*\(code [45]\d{2}\):/.test(text)) {
          return [{ kind: "error", message: text.replace(/^⚠\s*/, ""), terminal: true }];
        }
        // agy-acp-bridge <= 0.3.1 reports a failed native `agy` result as an
        // ordinary, message-id-less assistant chunk and then resolves the ACP
        // prompt with `end_turn`. Without this adapter-specific compatibility
        // guard, timeouts such as "The stream was interrupted" are persisted
        // and announced as successful assistant replies.
        if (
          (options?.legacyAgyBridge ?? adapter === "agy-acp") &&
          !update.messageId &&
          /^Error:\s*\S/i.test(text)
        ) {
          return [
            {
              kind: "error",
              message: text.replace(/^Error:\s*/i, ""),
              details: ["Antigravity returned a failed result through the legacy ACP bridge."],
              terminal: true
            }
          ];
        }
        if (/^(?:unexpected status \d{3}\b|exceeded retry limit\b)/i.test(text)) {
          return [
            {
              kind: "error",
              message: "The upstream model request failed; the turn did not complete.",
              details: [text],
              terminal: true
            }
          ];
        }
      }
      return contentBlockToItems(update.content, {
        role: "assistant",
        append: true,
        messageId:
          typeof update.messageId === "string" ? update.messageId : undefined
      });
    case "agent_thought_chunk":
      return contentBlockToItems(update.content, {
        append: true,
        asThinking: true,
        messageId:
          typeof update.messageId === "string" ? update.messageId : undefined
      });
    case "tool_call": {
      const entries = todoEntries(update);
      if (entries.length) {
        return [{ kind: "plan", entries }];
      }
      const toolCall = buildToolCallItem(update, false);
      if (toolCall) return [toolCall];
      return [
        {
          kind: "tool-call",
          id: update.toolCallId,
          tool: String(update.title ?? update.kind ?? "tool"),
          input: update.rawInput ?? update.content
        }
      ];
    }
    case "tool_call_update": {
      const entries = todoEntries(update);
      if (entries.length) {
        return [{ kind: "plan", entries }];
      }
      const toolCall = buildToolCallItem(update, true);
      if (toolCall) return [toolCall];
      if (Array.isArray(update.content) && update.content.length) {
        const fromContent = toolCallContentToItems(update.content);
        if (fromContent.length) return fromContent;
      }
      if (update.kind === "execute" && update.rawInput?.command) {
        return [
          {
            kind: "command",
            command: String(update.rawInput.command),
            cwd: update.rawInput.cwd
          }
        ];
      }
      if (update.kind === "edit" && update.locations?.[0]?.path) {
        return [
          {
            kind: "file-edit",
            path: String(update.locations[0].path),
            action: actionFromToolKind(update.kind),
            patch: stringifyValue(update.rawOutput)
          }
        ];
      }
      return [
        {
          kind: "tool-result",
          ...(update.toolCallId != null ? { id: String(update.toolCallId) } : {}),
          tool: String(update.title ?? update.kind ?? "tool"),
          content: toolOutputText(update.rawOutput ?? update.content),
          ...(update.status === "failed" ? { isError: true } : {})
        }
      ];
    }
    case "session_info_update": {
      const sessionId = update.sessionId ?? fallbackSessionId;
      const title =
        typeof update.title === "string" && update.title.trim()
          ? update.title.trim()
          : undefined;
      const updatedAt =
        typeof update.updatedAt === "string" && update.updatedAt
          ? update.updatedAt
          : undefined;
      const items: AcpStreamItem[] = [];
      if (sessionId || title || updatedAt) {
        const item: Extract<AcpStreamItem, { kind: "session" }> = {
          kind: "session",
          sessionId: sessionId ? String(sessionId) : String(fallbackSessionId ?? "")
        };
        if (title) item.title = title;
        if (updatedAt) item.updatedAt = updatedAt;
        items.push(item);
      }
      const codexErrors = codexMetaErrorToItems(update?._meta);
      items.push(...codexErrors);
      if (
        codexErrors.length === 0 &&
        update?._meta?.codex?.threadStatus?.type === "systemError"
      ) {
        items.push({
          kind: "error",
          message: "Codex reported a system error; the turn did not complete.",
          terminal: true
        });
      }
      return items;
    }
    case "usage_update":
      return [
        {
          kind: "usage",
          ...(update.usageScope === "turn" || update.usageScope === "session"
            ? { usageScope: update.usageScope }
            : update?._meta?.metrics?.usageScope === "turn" || update?._meta?.metrics?.usageScope === "session"
              ? { usageScope: update._meta.metrics.usageScope } : {}),
          ...(num(update, "used") != null
            ? { contextUsed: num(update, "used") }
            : {}),
          ...(num(update, "size") != null
            ? { contextSize: num(update, "size") }
            : {}),
          ...(typeof update?.cost?.amount === "number"
            ? {
                costAmount: update.cost.amount,
                costCurrency: typeof update.cost.currency === "string" ? update.cost.currency : undefined
              }
            : {}),
          ...(num(update, "inputTokens") != null
            ? { inputTokens: num(update, "inputTokens") }
            : {}),
          ...(num(update, "outputTokens") != null
            ? { outputTokens: num(update, "outputTokens") }
            : {}),
          ...(num(update, "cachedReadTokens") != null
            ? { cachedReadTokens: num(update, "cachedReadTokens") }
            : {}),
          ...(num(update, "cachedWriteTokens") != null
            ? { cachedWriteTokens: num(update, "cachedWriteTokens") }
            : {}),
          ...(num(update, "thoughtTokens") != null
            ? { thoughtTokens: num(update, "thoughtTokens") }
            : {}),
          ...(update?._meta?.metrics ? { metrics: update._meta.metrics } : {})
        }
      ];
    case "plan":
      return [
        {
          kind: "plan",
          entries: planEntries(update)
        }
      ];
    case "available_commands_update": {
      const commands = normalizeAvailableCommands(update);
      return commands.length ? [{ kind: "available-commands", commands }] : [];
    }
    case "current_mode_update":
      return [];
    case "config_option_update": {
      const options = normalizeConfigOptions(update);
      return options.length ? [{ kind: "config-options", options }] : [];
    }
    default:
      return update ? [{ kind: "raw", content: stringifyValue(update) }] : [];
  }
}

export const METADATA_SESSION_UPDATES = new Set([
  "session_info_update",
  "config_option_update",
  "available_commands_update",
  "usage_update",
  "current_mode_update"
]);

export function isAcpMetadataSessionUpdate(type: string): boolean {
  return METADATA_SESSION_UPDATES.has(type);
}

export function shouldSkipUserMessageChunk(
  update: any,
  context: {
    userMessageId?: string;
    promptText?: string;
    replaySuppressionEnabled?: boolean;
  }
): boolean {
  const type = String(update?.sessionUpdate ?? "");
  if (type !== "user_message_chunk") return false;
  if (context.replaySuppressionEnabled) return true;
  const messageId =
    typeof update?.messageId === "string" ? update.messageId : undefined;
  if (context.userMessageId && messageId === context.userMessageId) {
    return true;
  }
  const text = textFromContent(update?.content).trim();
  if (context.promptText && text === context.promptText.trim()) {
    return true;
  }
  return false;
}

/** Only Qoder distinguishes replay from live text by the presence of messageId. */
export function shouldSuppressAcpReplayByPhase(adapter: string, resumed: boolean): boolean {
  return resumed && adapter.includes("qoder");
}

export function shouldDropReplayPhaseAgentChunk(
  update: any,
  state: { suppressReplayByPhase: boolean; turnHadLiveAgentChunk: boolean }
): boolean {
  if (!state.suppressReplayByPhase || state.turnHadLiveAgentChunk) return false;
  const type = String(update?.sessionUpdate ?? "");
  if (type !== "agent_message_chunk" && type !== "agent_thought_chunk") {
    return false;
  }
  return typeof update?.messageId === "string" && update.messageId.length > 0;
}

export function compactAcpStdoutLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return line;
  let msg: AcpMessage;
  try {
    msg = JSON.parse(trimmed) as AcpMessage;
  } catch {
    return line;
  }
  const update = msg?.params?.update;
  if (msg?.method !== "session/update" || !update) return line;
  if (String(update.sessionUpdate) !== "tool_call_update") return line;
  if (update.rawInput === undefined) return line;
  if (!Array.isArray(update.content) || update.content.length === 0) return line;
  const { rawInput: _rawInput, ...rest } = update;
  return JSON.stringify({
    ...msg,
    params: {
      ...msg.params,
      update: rest
    }
  });
}

export function shouldWriteAcpStdoutLog(
  msg: AcpMessage | null | undefined,
  state: {
    promptStarted: boolean;
    replaySuppressionEnabled: boolean;
    replayMessageIds?: ReadonlySet<string>;
    replayContentSignatures?: ReadonlySet<string>;
    suppressReplayByPhase?: boolean;
    turnHadLiveAgentChunk?: boolean;
  }
): boolean {
  if (!msg || msg.method !== "session/update") return true;
  return shouldEmitAcpUpdate(msg.params?.update, state);
}

export function shouldEmitAcpUpdate(
  update: any,
  state: {
    promptStarted: boolean;
    replaySuppressionEnabled: boolean;
    replayMessageIds?: ReadonlySet<string>;
    replayContentSignatures?: ReadonlySet<string>;
    suppressReplayByPhase?: boolean;
    turnHadLiveAgentChunk?: boolean;
  }
): boolean {
  const type = String(update?.sessionUpdate ?? "");
  if (METADATA_SESSION_UPDATES.has(type)) {
    return true;
  }
  if (!state.promptStarted) {
    return false;
  }
  if (!state.replaySuppressionEnabled) {
    return true;
  }
  if (type === "user_message_chunk") {
    return false;
  }
  if (
    state.suppressReplayByPhase &&
    !state.turnHadLiveAgentChunk &&
    shouldDropReplayPhaseAgentChunk(update, {
      suppressReplayByPhase: true,
      turnHadLiveAgentChunk: false
    })
  ) {
    return false;
  }
  const isMessageOrThought =
    type === "agent_message_chunk" || type === "agent_thought_chunk";
  const messageId =
    typeof update?.messageId === "string" ? update.messageId : undefined;
  if (
    messageId &&
    state.replayMessageIds?.has(messageId) &&
    isMessageOrThought
  ) {
    return false;
  }
  if (isMessageOrThought && state.replayContentSignatures?.size) {
    const signature = textFromContent(update?.content).trim();
    if (signature.length > 0 && state.replayContentSignatures.has(signature)) {
      return false;
    }
  }
  const toolCallId =
    typeof update?.toolCallId === "string" ? update.toolCallId : undefined;
  if (
    toolCallId &&
    state.replayMessageIds?.has(toolCallId) &&
    (type === "tool_call" || type === "tool_call_update")
  ) {
    return false;
  }
  if (
    (type === "tool_call" || type === "tool_call_update") &&
    update?.status === "completed"
  ) {
    return false;
  }
  return true;
}

/** Recognize `yield_to_delegates` across ACP adapter naming conventions. */
export function isYieldDelegateToolCall(call: Record<string, unknown>): boolean {
  const input = call.input as { server?: unknown; tool?: unknown } | undefined;
  if (
    typeof input?.server === "string" &&
    input.server.trim().toLowerCase().replace(/-+/g, "_") === "freebuddy_delegate" &&
    typeof input?.tool === "string" &&
    input.tool.trim().toLowerCase() === "yield_to_delegates"
  ) {
    return true;
  }
  if (typeof call.tool !== "string") return false;
  const raw = call.tool.trim().toLowerCase();
  if (raw === "yield to accepted delegates") return true;
  const normalized = raw
    .replace(/^tool\s*:\s*/i, "")
    .replace(/[\s:/.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
  return /^(?:(?:mcp_)?(?:freebuddy_)?(?:delegate_)?)?yield_to_delegates$/.test(normalized);
}

function parsePossibleJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Extract normalized `request_ids` from direct or adapter-wrapped tool inputs. */
export function extractYieldRequestIds(input: unknown): string[] | undefined {
  const obj = parsePossibleJsonObject(input);
  if (!obj) return undefined;
  const candidates = [
    obj.request_ids,
    parsePossibleJsonObject(obj.arguments)?.request_ids,
    parsePossibleJsonObject(obj.params)?.request_ids
  ];
  for (const raw of candidates) {
    if (!Array.isArray(raw)) continue;
    const ids = [
      ...new Set(
        raw
          .map((id) => (typeof id === "string" || typeof id === "number" ? String(id).trim() : ""))
          .filter(Boolean)
      )
    ];
    if (ids.length > 0) return ids;
  }
  return undefined;
}

/** Compare two request_id lists as unordered sets. */
export function sameYieldRequestIdSet(
  a: readonly string[],
  b: readonly string[]
): boolean {
  const setA = new Set(a.map((id) => id.trim()).filter(Boolean));
  const setB = new Set(b.map((id) => id.trim()).filter(Boolean));
  return setA.size === setB.size && [...setA].every((id) => setB.has(id));
}
