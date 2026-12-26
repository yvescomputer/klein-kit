import { DEFAULT_PORT } from "./index.js";

/** Crockford Base32 alphabet: excludes I, L, O, U to eliminate visual ambiguity. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const DECODE_MAP: Record<string, number> = (() => {
  const map: Record<string, number> = {};
  for (let i = 0; i < ALPHABET.length; i++) {
    map[ALPHABET[i]!] = i;
  }
  // Crockford typo tolerances
  map["O"] = 0;
  map["I"] = 1;
  map["L"] = 1;
  return map;
})();

const TAILSCALE_IPV4_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const TAILSCALE_IPV6_RE = /^fd7a:115c:a1e0:/i;
const TAILSCALE_DNS_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net\.?$/i;

/** True for Tailscale IPv4 CGNAT (100.64.0.0/10). */
export function isTailscaleIpv4(host: string): boolean {
  return TAILSCALE_IPV4_RE.test(host.trim());
}

/** True for Tailscale IPv4 (100.64.0.0/10) or Tailscale IPv6 ULA (fd7a:115c:a1e0::/48). */
export function isTailscaleIp(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  return TAILSCALE_IPV4_RE.test(clean) || TAILSCALE_IPV6_RE.test(clean);
}

/** True for a Tailscale IP (v4/v6) or MagicDNS hostname (`*.ts.net`). */
export function isTailscaleHost(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  return isTailscaleIp(clean) || TAILSCALE_DNS_RE.test(clean);
}

/** True for loopback addresses used strictly for local testing/development. */
export function isLoopbackHost(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1" || /^127\.\d+\.\d+\.\d+$/.test(clean);
}

export interface DecodedPairCode {
  /** Tailscale IPv4 address (`100.64.0.0/10`). */
  ip: string;
  /** Port number (1..65535; defaults to 12199 for 10-character codes). */
  port: number;
  /** Numeric pairing secret (23-bit for default port, 21-bit for custom port). */
  secret: number;
  /** Normalized formatted display string (`XXXXX-XXXXX` or `XXXXX-XXXX-XXXX`). */
  formatted: string;
}

/** Max secret value for default-port (10-char) codes: 23 bits. */
export const PAIR_SECRET_MAX_DEFAULT = (1 << 23) - 1;
/** Max secret value for custom-port (13-char) codes: 21 bits. */
export const PAIR_SECRET_MAX_CUSTOM = (1 << 21) - 1;

function crc4(value: bigint, bitCount: number): number {
  let rem = 0;
  for (let i = bitCount - 1; i >= 0; i--) {
    const bit = Number((value >> BigInt(i)) & 1n);
    rem = ((rem << 1) | bit) & 0x1f;
    if ((rem & 0x10) !== 0) rem ^= 0x13; // x^4 + x + 1
  }
  for (let i = 0; i < 4; i++) {
    rem = (rem << 1) & 0x1f;
    if ((rem & 0x10) !== 0) rem ^= 0x13;
  }
  return rem & 0x0f;
}

function crc5(value: bigint, bitCount: number): number {
  let rem = 0;
  for (let i = bitCount - 1; i >= 0; i--) {
    const bit = Number((value >> BigInt(i)) & 1n);
    rem = ((rem << 1) | bit) & 0x3f;
    if ((rem & 0x20) !== 0) rem ^= 0x25; // x^5 + x^2 + 1
  }
  for (let i = 0; i < 5; i++) {
    rem = (rem << 1) & 0x3f;
    if ((rem & 0x20) !== 0) rem ^= 0x25;
  }
  return rem & 0x1f;
}

function encodeBase32(value: bigint, chars: number): string {
  let out = "";
  for (let i = chars - 1; i >= 0; i--) {
    const idx = Number((value >> BigInt(i * 5)) & 31n);
    out += ALPHABET[idx]!;
  }
  return out;
}

function decodeBase32(clean: string): bigint | undefined {
  let value = 0n;
  for (let i = 0; i < clean.length; i++) {
    const digit = DECODE_MAP[clean[i]!];
    if (digit === undefined) return undefined;
    value = (value << 5n) | BigInt(digit);
  }
  return value;
}

function ipToOffset(ip: string): number {
  if (!isTailscaleIpv4(ip)) {
    throw new Error(`Pair codes require a Tailscale IPv4 address (100.64.0.0/10), got "${ip}"`);
  }
  const parts = ip.trim().split(".").map(Number);
  return ((parts[1]! - 64) << 16) | (parts[2]! << 8) | parts[3]!;
}

function offsetToIp(offset: number): string {
  const b = ((offset >> 16) & 0x3f) + 64;
  const c = (offset >> 8) & 0xff;
  const d = offset & 0xff;
  return `100.${b}.${c}.${d}`;
}

/**
 * Format a raw or partially-typed pair code with readable dashes:
 * - up to 10 chars: `XXXXX-XXXXX`
 * - 11..13 chars: `XXXXX-XXXX-XXXX`
 */
export function formatPairCode(raw: string): string {
  const clean = raw.toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (clean.length <= 5) return clean;
  if (clean.length <= 10) return `${clean.slice(0, 5)}-${clean.slice(5)}`;
  return `${clean.slice(0, 5)}-${clean.slice(5, 9)}-${clean.slice(9, 13)}`;
}

/**
 * Encode a Tailscale IPv4 address, port, and secret into a compact human-typable
 * Crockford Base32 pair code (`XXXXX-XXXXX` for default port 12199, or
 * `XXXXX-XXXX-XXXX` for a custom port).
 */
export function encodePairCode(ip: string, port: number, secret: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  const ipOffset = ipToOffset(ip);
  if (port === DEFAULT_PORT) {
    const maskedSecret = secret & PAIR_SECRET_MAX_DEFAULT;
    // Bit 49: flag=0, Bits 48..27: ipOffset (22), Bits 26..4: secret (23), Bits 3..0: crc4 (4)
    const payload = (BigInt(ipOffset) << 23n) | BigInt(maskedSecret);
    const check = crc4(payload, 46);
    const full = (payload << 4n) | BigInt(check);
    const raw = encodeBase32(full, 10);
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  }
  const maskedSecret = secret & PAIR_SECRET_MAX_CUSTOM;
  // Bit 64: flag=1, Bits 63..42: ipOffset (22), Bits 41..26: port (16), Bits 25..5: secret (21), Bits 4..0: crc5 (5)
  const payload =
    (1n << 59n) | (BigInt(ipOffset) << 37n) | (BigInt(port) << 21n) | BigInt(maskedSecret);
  const check = crc5(payload, 60);
  const full = (payload << 5n) | BigInt(check);
  const raw = encodeBase32(full, 13);
  return `${raw.slice(0, 5)}-${raw.slice(5, 9)}-${raw.slice(9)}`;
}

/**
 * Decode and checksum-verify a Klein Tailscale Pair Code.
 * Returns `undefined` when the string isn't a valid code or fails its checksum.
 */
export function decodePairCode(input: string): DecodedPairCode | undefined {
  const trimmed = input.trim().replace(/^klein[-:\s]+/i, "");
  const clean = trimmed.toUpperCase().replace(/[\s-]+/g, "");
  if (clean.length !== 10 && clean.length !== 13) return undefined;
  const full = decodeBase32(clean);
  if (full === undefined) return undefined;

  if (clean.length === 10) {
    const payload = full >> 4n;
    const check = Number(full & 0x0fn);
    const flag = Number((payload >> 45n) & 1n);
    if (flag !== 0) return undefined;
    if (crc4(payload, 46) !== check) return undefined;
    const ipOffset = Number((payload >> 23n) & 0x3fffffn);
    const secret = Number(payload & BigInt(PAIR_SECRET_MAX_DEFAULT));
    const ip = offsetToIp(ipOffset);
    return {
      ip,
      port: DEFAULT_PORT,
      secret,
      formatted: `${encodeBase32(full, 10).slice(0, 5)}-${encodeBase32(full, 10).slice(5)}`,
    };
  }

  const payload = full >> 5n;
  const check = Number(full & 0x1fn);
  const flag = Number((payload >> 59n) & 1n);
  if (flag !== 1) return undefined;
  if (crc5(payload, 60) !== check) return undefined;
  const ipOffset = Number((payload >> 37n) & 0x3fffffn);
  const port = Number((payload >> 21n) & 0xffffn);
  if (port < 1) return undefined;
  const secret = Number(payload & BigInt(PAIR_SECRET_MAX_CUSTOM));
  const ip = offsetToIp(ipOffset);
  const canonical = encodeBase32(full, 13);
  return {
    ip,
    port,
    secret,
    formatted: `${canonical.slice(0, 5)}-${canonical.slice(5, 9)}-${canonical.slice(9)}`,
  };
}
