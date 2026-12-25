import test from "node:test";
import assert from "node:assert/strict";
import { readQoderUsage } from "../dist-electron/cli/qoderUsage.js";

const resolveCli = async () => "/bin/qodercli";

function read(info) {
  return readQoderUsage(resolveCli, async () => ({
    getUsageInfo: async () => info,
    stop: async () => {}
  }));
}

test("Qoder returns only the three account balances, not identity, URLs or session costs", async () => {
  const result = await read({
    userId: "private",
    userType: "Pro",
    expiresAt: 1893456000000,
    userQuota: { total: 1000, remaining: 123.4, percentage: 88, unit: "credits" },
    addOnQuota: { total: 50, remaining: 0, detailUrl: "private" },
    orgResourcePackage: { cap: 200, used: 120, available: true },
    session: { total_credits: 999 }
  });
  assert.deepEqual(result, {
    ok: true,
    planType: "Pro",
    expiresAt: 1893456000000,
    buckets: [
      { kind: "plan", remaining: 123.4, total: 1000, leftPercent: 12.34, unit: "credits" },
      { kind: "addOn", remaining: 0, total: 50, leftPercent: 0, unit: "Credits" },
      { kind: "organization", remaining: 80, total: 200, leftPercent: 40, unit: "Credits" }
    ]
  });
});

test("missing or unusable Qoder quotas are not reported as zero credit", async () => {
  for (const info of [null, { session: { total_credits: 2 } }, {
    userQuota: { total: 100 },
    addOnQuota: { total: 0, remaining: 0 },
    orgResourcePackage: { available: false, cap: 100, remaining: 99 }
  }]) {
    assert.deepEqual(await read(info), { ok: false });
  }
  assert.deepEqual(await readQoderUsage(async () => undefined), { ok: false });
});

test("simultaneous Qoder refreshes share one daemon and stop it on timeout or error", async () => {
  for (const getUsageInfo of [() => new Promise(() => {}), async () => { throw Error("private"); }]) {
    let starts = 0;
    let stops = 0;
    const start = async () => {
      starts++;
      return { getUsageInfo, stop: async () => { stops++; } };
    };
    const first = readQoderUsage(resolveCli, start, 10);
    const second = readQoderUsage(resolveCli, start, 10);
    assert.deepEqual(await Promise.all([first, second]), [{ ok: false }, { ok: false }]);
    assert.equal(starts, 1);
    assert.equal(stops, 1);
  }
  assert.equal((await read({ userQuota: { total: 100, remaining: 10 } })).ok, true);
});
