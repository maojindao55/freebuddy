import type { Daemon, UsageInfo, UsageQuotaBucket } from "@qoder-ai/qoder-agent-sdk";
import type { QoderQuotaBucket, QoderUsageResult } from "../shared/cliAccountTypes.js";

function accountQuota(info: UsageInfo | null): QoderUsageResult {
  if (!info) return { ok: false };
  const buckets: QoderQuotaBucket[] = [];
  function add(kind: QoderQuotaBucket["kind"], quota?: UsageQuotaBucket) {
    const total = quota?.total;
    if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return;
    const remaining = quota?.remaining ?? (typeof quota?.used === "number" ? total - quota.used : undefined);
    if (typeof remaining !== "number" || !Number.isFinite(remaining)) return;
    buckets.push({
      kind,
      remaining: Math.max(0, remaining),
      total,
      unit: quota?.unit?.trim() || "Credits",
      leftPercent: Math.max(0, Math.min(100, Math.round(remaining / total * 10_000) / 100))
    });
  }
  add("plan", info.userQuota);
  add("addOn", info.addOnQuota);
  const org = info.orgResourcePackage;
  if (org && org.available !== false) add("organization", { ...org, total: org.cap });
  if (!buckets.length) return { ok: false };
  return {
    ok: true,
    planType: info.userType?.trim() || undefined,
    expiresAt: info.expiresAt && info.expiresAt > 0 && Number.isFinite(info.expiresAt) ? info.expiresAt : undefined,
    buckets
  };
}

async function startAccountQuery(path: string): Promise<Pick<Daemon, "getUsageInfo" | "stop">> {
  const { startDaemon, qodercliAuth } = await import("@qoder-ai/qoder-agent-sdk");
  return startDaemon({
    auth: qodercliAuth(),
    launchMode: "process",
    pathToQoderCLIExecutable: path,
    initializeTimeoutMs: 5_000
  });
}

let pending: Promise<QoderUsageResult> | undefined;

export function readQoderUsage(
  resolveCli: () => Promise<string | undefined>,
  start = startAccountQuery,
  timeoutMs = 10_000
): Promise<QoderUsageResult> {
  if (pending) return pending;
  pending = (async (): Promise<QoderUsageResult> => {
    const path = await resolveCli();
    if (!path) return { ok: false };
    const daemon = await start(path);
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      });
      return accountQuota(await Promise.race([daemon.getUsageInfo(), timeout]));
    } finally {
      clearTimeout(timer);
      await daemon.stop();
    }
  })().catch(() => ({ ok: false as const })).finally(() => {
    pending = undefined;
  });
  return pending;
}
