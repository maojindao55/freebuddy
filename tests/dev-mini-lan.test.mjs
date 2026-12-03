import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  DEV_MINI_RELAY_PORT,
  buildDevLanQrPayload,
  isPrivateLanIpv4,
  listPrivateLanIpv4Addresses,
  parseMiniProgramFlags,
  renderTerminalQr
} from "../scripts/dev-mini-lan.mjs";

describe("dev-mini-lan helpers", () => {
  test("isPrivateLanIpv4 accepts RFC1918 private addresses and rejects everything else", () => {
    for (const valid of ["192.168.0.1", "192.168.1.24", "10.0.0.5", "172.16.0.1", "172.31.255.254"]) {
      assert.equal(isPrivateLanIpv4(valid), true, valid);
    }
    for (const invalid of [
      "",
      "127.0.0.1",
      "localhost",
      "8.8.8.8",
      "172.15.0.1",
      "172.32.0.1",
      "192.168.1.256",
      "192.168.01.2",
      "192.168.1.20:29082",
      "http://192.168.1.20"
    ]) {
      assert.equal(isPrivateLanIpv4(invalid), false, invalid);
    }
  });

  test("listPrivateLanIpv4Addresses filters non-internal private IPv4 and prioritizes common LAN interfaces", () => {
    const result = listPrivateLanIpv4Addresses({
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      utun3: [{ address: "10.8.0.2", family: "IPv4", internal: false }],
      en0: [
        { address: "fe80::1", family: "IPv6", internal: false },
        { address: "192.168.31.42", family: "IPv4", internal: false }
      ],
      eth0: [{ address: "172.20.10.4", family: 4, internal: false }],
      tun0: [{ address: "198.51.100.9", family: "IPv4", internal: false }]
    });
    assert.deepEqual(result, ["192.168.31.42", "172.20.10.4", "10.8.0.2"]);
  });

  test("parseMiniProgramFlags handles --mini-program, --lan, and --lan=<ip>", () => {
    assert.equal(DEV_MINI_RELAY_PORT, 29082);
    assert.deepEqual(parseMiniProgramFlags([]), {
      miniProgramEnabled: false,
      lanEnabled: false,
      explicitLanIp: null
    });
    assert.deepEqual(parseMiniProgramFlags(["--mini-program"]), {
      miniProgramEnabled: true,
      lanEnabled: false,
      explicitLanIp: null
    });
    assert.deepEqual(parseMiniProgramFlags(["--lan"]), {
      miniProgramEnabled: true,
      lanEnabled: true,
      explicitLanIp: null
    });
    assert.deepEqual(parseMiniProgramFlags(["--lan=192.168.1.25"]), {
      miniProgramEnabled: true,
      lanEnabled: true,
      explicitLanIp: "192.168.1.25"
    });
    assert.throws(() => parseMiniProgramFlags(["--lan=8.8.8.8"]), /RFC1918/);
    assert.throws(() => parseMiniProgramFlags(["--lan=localhost"]), /RFC1918/);
  });

  test("buildDevLanQrPayload and renderTerminalQr validate inputs and never leak raw token in QR text", () => {
    const token = "dev-lan-secret-token-0123456789abcdef";
    const payload = buildDevLanQrPayload("192.168.1.20", token);
    assert.equal(payload, `freebuddy-dev-lan://connect/v1?ip=192.168.1.20&token=${token}`);

    assert.throws(() => buildDevLanQrPayload("8.8.8.8", token), /RFC1918/);
    assert.throws(() => buildDevLanQrPayload("192.168.1.20", "bad token"), /token/);
    assert.throws(() => buildDevLanQrPayload("192.168.1.20", ""), /token/);

    const ansiQr = renderTerminalQr(payload, { ansi: true });
    assert.ok(ansiQr.includes("\x1b[30;47m"));
    assert.ok(/[█▀▄]/.test(ansiQr));
    assert.equal(ansiQr.includes(token), false);

    const plainQr = renderTerminalQr(payload, { ansi: false, border: 1 });
    const lines = plainQr.split("\n");
    assert.ok(lines.length > 10);
    const widths = new Set(lines.map((line) => line.length));
    assert.equal(widths.size, 1, "rendered QR rows must all have uniform width");
    assert.equal(plainQr.includes(token), false);
  });
});
