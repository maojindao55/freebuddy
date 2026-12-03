import readline from "node:readline";
import { createHash } from "node:crypto";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import spawn from "cross-spawn";
import { logMain } from "../debugLog.js";

import {
  acpSessionSetupToItems,
  buildInitializeRequest,
  buildSessionCloseRequest,
  buildSessionNewRequest,
  buildSessionSetConfigOptionRequest,
  formatAcpRpcError,
  parseAcpLine,
  type AcpMessage
} from "./acp.js";
import { buildCommand, dshAcpManagedRoot, ensureDshAcpCwd, getAdapterDefinition, patchDshAcpRuntimeFromCommand, syncDshAcpManagedConfig } from "./adapters.js";
import { getDataDir } from "./db.js";
import { ensurePackagedPiRuntime } from "./piRuntimePackage.js";
import { waitForCodexToolchainAutoUpdate } from "./check.js";
import { killProcessTree } from "./process-kill.js";
import { getActiveAccountContext } from "./accounts/accountContext.js";
import {
  cliByokModelSignature,
  ensureCodexChatBridge,
  mergeCliByokModelOption,
  resolveCliByokEnv
} from "./store.js";
import { getSetting, setSetting } from "./settings.js";

export interface SessionConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  currentLabel?: string;
  description?: string;
  values?: { id: string; name?: string }[];
}

export interface SessionConfigProbeInput {
  agentId: string;
  adapter: string;
  binary?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  cwd?: string;
  configOptionOverrides?: Record<string, string>;
}

const PROBE_TIMEOUT_MS = 15_000;
const CACHE_VERSION = 2;
const CACHE_PREFIX = "session-config-options:";
const inFlightProbes = new Map<string, Promise<SessionConfigOption[]>>();

function inFlightProbeKey(input: SessionConfigProbeInput): string {
  const envEntries = Object.entries(input.env ?? {}).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  const accountContext = getActiveAccountContext(input.adapter) ?? { revision: 0 };
  return createHash("sha256")
    .update(
      JSON.stringify({
        cacheKey: sessionConfigCacheKey(input),
        cwd: input.cwd,
        envEntries,
        accountId: accountContext.accountId ?? "",
        accountRevision: accountContext.revision,
        configOptionOverrides: input.configOptionOverrides ?? null
      })
    )
    .digest("hex");
}

function sessionConfigCacheKey(input: SessionConfigProbeInput): string {
  // Deliberately exclude env values because they may contain API keys. Env
  // names, launch configuration, and the public BYOK model list are enough to
  // invalidate most stale catalogs, while a successful probe refreshes them.
  const accountContext = getActiveAccountContext(input.adapter) ?? { revision: 0 };
  const signature = JSON.stringify({
    agentId: input.agentId,
    adapter: input.adapter,
    binary: input.binary ?? "",
    extraArgs: input.extraArgs ?? [],
    envKeys: Object.keys(input.env ?? {}).sort(),
    byokModels: cliByokModelSignature(input.agentId, input.adapter),
    provider: input.configOptionOverrides?.provider ?? "",
    accountId: accountContext.accountId ?? "",
    accountRevision: accountContext.revision
  });
  return `${CACHE_PREFIX}${createHash("sha256").update(signature).digest("hex")}`;
}

function validCachedOptions(value: unknown): SessionConfigOption[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is SessionConfigOption =>
      Boolean(entry) &&
      typeof entry === "object" &&
      typeof (entry as SessionConfigOption).id === "string"
  );
}

export function getCachedSessionConfigOptions(
  input: SessionConfigProbeInput
): SessionConfigOption[] {
  const raw = getSetting(sessionConfigCacheKey(input));
  if (!raw) return [];
  try {
    const cached = JSON.parse(raw) as {
      version?: number;
      options?: unknown;
    };
    if (cached.version !== CACHE_VERSION) return [];
    return validCachedOptions(cached.options);
  } catch {
    return [];
  }
}

function cacheSessionConfigOptions(
  input: SessionConfigProbeInput,
  options: SessionConfigOption[]
): void {
  // A transient empty response must not erase the last usable catalog.
  if (options.length === 0) return;
  setSetting(
    sessionConfigCacheKey(input),
    JSON.stringify({
      version: CACHE_VERSION,
      updatedAt: new Date().toISOString(),
      options
    })
  );
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${PROBE_TIMEOUT_MS}ms`)),
      PROBE_TIMEOUT_MS
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * Starts a short-lived ACP session to discover the agent's real model/config
 * catalog before a FreeBuddy conversation exists. No prompt is sent and the
 * discovered ACP session is closed immediately when the agent supports close.
 */
export async function inspectSessionConfigOptions(
  input: SessionConfigProbeInput
): Promise<SessionConfigOption[]> {
  const probeKey = inFlightProbeKey(input);
  const existing = inFlightProbes.get(probeKey);
  if (existing) return existing;

  const startedAt = Date.now();
  const diagnostics = { phase: "prepare", stderrTail: "" };
  const run = probeSessionConfigOptions(input, diagnostics)
    .catch((error) => {
      const rpcError = error instanceof Error
        ? (error as Error & { code?: unknown; data?: unknown })
        : undefined;
      logMain().error("acp", "session config probe failed", {
        adapter: input.adapter,
        agentId: input.agentId,
        cwd: input.cwd,
        phase: diagnostics.phase,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? {
          name: error.name,
          message: error.message,
          stack: error.stack,
          code: rpcError?.code,
          ...(rpcError?.data !== undefined ? { data: rpcError.data } : {})
        } : String(error),
        stderr: diagnostics.stderrTail || undefined
      });
      throw error;
    })
    .finally(() => {
      if (inFlightProbes.get(probeKey) === run) {
        inFlightProbes.delete(probeKey);
      }
    });

  inFlightProbes.set(probeKey, run);
  return run;
}

async function probeSessionConfigOptions(
  input: SessionConfigProbeInput,
  diagnostics: { phase: string; stderrTail: string }
): Promise<SessionConfigOption[]> {
  const definition = getAdapterDefinition(input.adapter);
  if (definition?.protocol !== "acp") return [];

  await waitForCodexToolchainAutoUpdate(input.adapter);
  const cwd =
    input.adapter === "dsh-acp"
      ? ensureDshAcpCwd(input.cwd, getDataDir())
      : input.cwd;
  if (input.adapter === "dsh-acp") syncDshAcpManagedConfig(getDataDir());
  if (input.adapter === "pi-acp") await ensurePackagedPiRuntime(getDataDir());
  const built = buildCommand({
    adapter: input.adapter,
    binary: input.binary,
    extraArgs: input.extraArgs,
    prompt: "",
    cwd,
    dshAcpRuntimeRoot:
      input.adapter === "dsh-acp" ? dshAcpManagedRoot(getDataDir()) : undefined,
    piDataDir: input.adapter === "pi-acp" ? getDataDir() : undefined
  });
  if (input.adapter === "dsh-acp") patchDshAcpRuntimeFromCommand(built);
  if (built.protocol !== "acp") return [];

  await ensureCodexChatBridge();
  const { mergeBuiltEnv } = await import("./runtime.js");
  const env = mergeBuiltEnv(
    mergeBuiltEnv(
      { ...process.env, ...(input.env ?? {}) },
      built.env
    ),
    resolveCliByokEnv(
      input.agentId,
      input.adapter,
      built.env?.ANTHROPIC_MODEL
    )
  );
  diagnostics.phase = "spawn";
  const child = spawn(built.bin, built.args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: process.platform === "win32"
  }) as ChildProcessByStdio<Writable, Readable, Readable>;

  let nextRequestId = 0;
  let closed = false;
  const pending = new Map<
    string,
    { resolve: (value: any) => void; reject: (reason: Error) => void }
  >();
  const stdout = readline.createInterface({ input: child.stdout });
  // Keep a bounded tail for failures while draining verbose diagnostics.
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    diagnostics.stderrTail = `${diagnostics.stderrTail}${chunk}`.slice(-4000);
  });

  const rejectPending = (error: Error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  const request = (message: AcpMessage) => {
    diagnostics.phase = message.method ?? "ACP request";
    return withTimeout(
      new Promise<any>((resolve, reject) => {
        if (message.id == null) {
          reject(new Error("ACP requests require an id"));
          return;
        }
        pending.set(String(message.id), { resolve, reject });
        child.stdin.write(`${JSON.stringify(message)}\n`);
      }),
      message.method ?? "ACP request"
    );
  };

  stdout.on("line", (line) => {
    const message = parseAcpLine(line);
    if (!message) return;
    if (message.id != null && (message.result !== undefined || message.error)) {
      const waiter = pending.get(String(message.id));
      if (!waiter) return;
      pending.delete(String(message.id));
      if (message.error) {
        const error = new Error(formatAcpRpcError(message.error)) as Error & {
          code?: number;
          data?: unknown;
        };
        error.code = message.error.code;
        if (message.error.data !== undefined) {
          error.data = message.error.data;
        }
        waiter.reject(error);
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    if (message.method && message.id != null) {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32601,
            message: `FreeBuddy config probe does not implement ACP method ${message.method}`
          }
        })}\n`
      );
    }
  });

  child.once("close", (code) => {
    closed = true;
    rejectPending(new Error(`ACP config probe exited with code ${code ?? -1}`));
  });

  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      }),
      "ACP config probe spawn"
    );

    const initialized = await request(
      buildInitializeRequest(++nextRequestId)
    );
    if (initialized?.protocolVersion !== 1) {
      throw new Error(
        `Unsupported ACP protocol version ${String(initialized?.protocolVersion ?? "missing")}`
      );
    }

    const created = await request(
      buildSessionNewRequest(++nextRequestId, input.cwd, [])
    );
    const sessionId = created?.sessionId ?? created?.session_id;
    let discoveredOptions = sessionId
      ? acpSessionSetupToItems(sessionId, created).find(
          (item) => item.kind === "config-options"
        )?.options ?? []
      : [];

    const providerOption = discoveredOptions.find(
      (option) => option.id === "provider" || option.category === "provider"
    );

    if (
      sessionId &&
      providerOption &&
      input.configOptionOverrides?.provider &&
      providerOption.currentValue !== input.configOptionOverrides.provider
    ) {
      try {
        const switchRes = await request(
          buildSessionSetConfigOptionRequest(
            ++nextRequestId,
            sessionId,
            "provider",
            input.configOptionOverrides.provider
          )
        );
        const switchItems = acpSessionSetupToItems(sessionId, {
          sessionId,
          ...(switchRes && typeof switchRes === "object" ? switchRes : {})
        });
        const switchOptions = switchItems.find(
          (item) => item.kind === "config-options"
        )?.options;
        if (switchOptions && switchOptions.length > 0) {
          discoveredOptions = switchOptions;
        }
      } catch {
        /* best-effort provider switch */
      }
    }

    const options = mergeCliByokModelOption(
      input.agentId,
      input.adapter,
      discoveredOptions
    );

    if (
      sessionId &&
      !input.configOptionOverrides?.provider &&
      providerOption?.values &&
      providerOption.values.length > 1
    ) {
      if (providerOption.currentValue) {
        cacheSessionConfigOptions(
          {
            ...input,
            configOptionOverrides: { provider: providerOption.currentValue }
          },
          options
        );
      }
      for (const val of providerOption.values) {
        if (val.id === providerOption.currentValue) continue;
        try {
          const altRes = await request(
            buildSessionSetConfigOptionRequest(
              ++nextRequestId,
              sessionId,
              "provider",
              val.id
            )
          );
          const altItems = acpSessionSetupToItems(sessionId, {
            sessionId,
            ...(altRes && typeof altRes === "object" ? altRes : {})
          });
          const altDiscovered = altItems.find(
            (item) => item.kind === "config-options"
          )?.options;
          if (altDiscovered && altDiscovered.length > 0) {
            const altMerged = mergeCliByokModelOption(
              input.agentId,
              input.adapter,
              altDiscovered
            );
            cacheSessionConfigOptions(
              { ...input, configOptionOverrides: { provider: val.id } },
              altMerged
            );
          }
        } catch {
          /* best-effort pre-cache for alternate provider */
        }
      }
    }

    if (
      sessionId &&
      initialized?.agentCapabilities?.sessionCapabilities?.close
    ) {
      await request(
        buildSessionCloseRequest(++nextRequestId, sessionId)
      ).catch(() => undefined);
    }
    cacheSessionConfigOptions(input, options);
    return options;
  } finally {
    stdout.close();
    rejectPending(new Error("ACP config probe finished"));
    try {
      child.stdin.end();
    } catch {
      /* noop */
    }
    if (!closed) {
      try {
        killProcessTree(child, "term");
      } catch {
        /* noop */
      }
    }
  }
}
