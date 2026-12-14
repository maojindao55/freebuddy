import { createRequire } from "node:module";
import os from "node:os";

const require = createRequire(import.meta.url);
const { QrCode, Ecc } = require("@rc-component/qrcode/lib/libs/qrcodegen.js");

export const DEV_MINI_RELAY_PORT = 29082;
export const DEV_LAN_QR_PREFIX = "freebuddy-dev-lan://connect/v1?";

const PREFERRED_INTERFACES = ["en0", "en1", "wlan0", "eth0", "wi-fi"];

/**
 * Validates that `value` is a strict RFC1918 private IPv4 literal (no ports, hostnames, or leading zeros).
 */
export function isPrivateLanIpv4(value) {
  if (typeof value !== "string") {
    return false;
  }
  const parts = value.split(".");
  if (parts.length !== 4) {
    return false;
  }
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) {
      return false;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return false;
    }
    octets.push(num);
  }
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Lists non-internal private IPv4 addresses sorted with common Wi-Fi/Ethernet interfaces first.
 */
export function listPrivateLanIpv4Addresses(interfaces = os.networkInterfaces()) {
  const candidates = [];
  for (const [name, entries] of Object.entries(interfaces ?? {})) {
    if (!Array.isArray(entries)) {
      continue;
    }
    for (const entry of entries) {
      const isIpv4 = entry?.family === "IPv4" || entry?.family === 4;
      if (!isIpv4 || entry.internal) {
        continue;
      }
      if (isPrivateLanIpv4(entry.address)) {
        candidates.push({ name: name.toLowerCase(), address: entry.address });
      }
    }
  }
  const rankOf = (name) => {
    const exact = PREFERRED_INTERFACES.indexOf(name);
    if (exact !== -1) return exact;
    const prefix = PREFERRED_INTERFACES.findIndex((p) => name.startsWith(p));
    return prefix !== -1 ? PREFERRED_INTERFACES.length + prefix : PREFERRED_INTERFACES.length * 2;
  };
  candidates.sort((left, right) => {
    const rankDiff = rankOf(left.name) - rankOf(right.name);
    return rankDiff !== 0 ? rankDiff : left.name.localeCompare(right.name);
  });
  const unique = [];
  for (const item of candidates) {
    if (!unique.includes(item.address)) {
      unique.push(item.address);
    }
  }
  return unique;
}

/**
 * Parses `--mini-program`, `--lan`, and `--lan=<private-ipv4>` CLI flags for `dev-electron.mjs`.
 */
export function parseMiniProgramFlags(argv) {
  let miniProgramEnabled = false;
  let lanEnabled = false;
  let explicitLanIp = null;

  for (const arg of argv) {
    if (arg === "--mini-program") {
      miniProgramEnabled = true;
      continue;
    }
    if (arg === "--lan") {
      miniProgramEnabled = true;
      lanEnabled = true;
      continue;
    }
    if (arg.startsWith("--lan=")) {
      const ip = arg.slice("--lan=".length);
      if (!isPrivateLanIpv4(ip)) {
        throw new Error(
          `Invalid --lan address "${ip}": only RFC1918 private IPv4 addresses (10.x.x.x, 172.16-31.x.x, 192.168.x.x) are accepted.`
        );
      }
      miniProgramEnabled = true;
      lanEnabled = true;
      explicitLanIp = ip;
    }
  }

  return {
    miniProgramEnabled,
    lanEnabled,
    explicitLanIp
  };
}

/**
 * Builds the develop-only LAN scan payload (`freebuddy-dev-lan://connect/v1?ip=...&token=...`).
 */
export function buildDevLanQrPayload(ip, token) {
  if (!isPrivateLanIpv4(ip)) {
    throw new Error(`Invalid LAN QR IP "${String(ip)}": RFC1918 private IPv4 required.`);
  }
  if (typeof token !== "string" || token.length === 0 || token.length > 512 || /\s/.test(token)) {
    throw new Error("Invalid LAN QR token: non-empty opaque token (<= 512 chars, no whitespace) required.");
  }
  return `${DEV_LAN_QR_PREFIX}ip=${encodeURIComponent(ip)}&token=${encodeURIComponent(token)}`;
}

/**
 * Encodes `payload` into a compact half-block terminal QR string.
 */
export function renderTerminalQr(payload, options = {}) {
  const border = Number.isInteger(options.border) && options.border >= 0 ? options.border : 2;
  const ansi = options.ansi !== false;
  const qr = QrCode.encodeText(String(payload), Ecc.LOW);
  const size = qr.size;
  const isDark = (x, y) => x >= 0 && y >= 0 && x < size && y < size && qr.getModule(x, y);

  const lines = [];
  for (let y = -border; y < size + border; y += 2) {
    let row = "";
    for (let x = -border; x < size + border; x += 1) {
      const top = isDark(x, y);
      const bottom = y + 1 < size + border ? isDark(x, y + 1) : false;
      if (top && bottom) {
        row += "█";
      } else if (top) {
        row += "▀";
      } else if (bottom) {
        row += "▄";
      } else {
        row += " ";
      }
    }
    lines.push(ansi ? `\x1b[30;47m${row}\x1b[0m` : row);
  }
  return lines.join("\n");
}
