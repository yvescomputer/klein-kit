import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import type { NetworkInterfaceInfo } from "node:os";
import { promisify } from "node:util";
import { isTailscaleIpv4 } from "@klein-kit/protocol";

const execFileAsync = promisify(execFile);

/** An IPv4 address of this machine another device could reach, and what kind. */
export interface HostAddress {
  address: string;
  /** "tailscale": 100.64/10; "lan": private LAN range; "other": anything else. */
  kind: "lan" | "tailscale" | "other";
  /** The interface it sits on. */
  interface: string;
  /** address/prefix, e.g. 100.101.102.103/32. */
  cidr: string;
}

/** A peer computer discovered on the user's Tailscale tailnet. */
export interface TailscalePeer {
  id: string;
  hostName: string;
  dnsName?: string;
  ip: string;
  os?: string;
  online: boolean;
}

/** Snapshot of this machine's local Tailscale status and online peers. */
export interface TailscaleStatusInfo {
  /** True when the Tailscale CLI answered and BackendState is "Running" (or a Tailscale interface is active). */
  running: boolean;
  /** True when the `tailscale` CLI binary was reachable on this machine. */
  cliAvailable: boolean;
  /** This machine's own Tailscale IPv4 address, if connected. */
  selfIp?: string;
  /** This machine's MagicDNS hostname (without trailing dot), if available. */
  selfDnsName?: string;
  /** This machine's Tailscale host name, if available. */
  selfHostName?: string;
  /** Tailnet display name (MagicDNS suffix), if available. */
  tailnetName?: string;
  /** Other computers on the same tailnet, online first. */
  peers: TailscalePeer[];
}

/** Container and VM bridges carry private addresses nothing outside this machine can reach. */
const BRIDGE = /^(docker|br-|veth|virbr|vmnet|lxc|lxd|cni|flannel|podman)/;

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const TAILSCALE_IFACE = /^(tailscale|utun|ts)/i;

/**
 * Every non-internal IPv4 address outside container and VM bridges, best
 * first: Tailscale (100.64/10), then private LAN ranges, then whatever is left.
 */
export function hostAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): HostAddress[] {
  const found: HostAddress[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (BRIDGE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const kind = isTailscaleIpv4(entry.address) ? "tailscale" : PRIVATE.test(entry.address) ? "lan" : "other";
      found.push({ address: entry.address, kind, interface: name, cidr: entry.cidr ?? `${entry.address}/32` });
    }
  }
  const rank = { tailscale: 0, lan: 1, other: 2 };
  return found.sort((a, b) => {
    if (rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind];
    if (a.kind === "tailscale") {
      const aTs = TAILSCALE_IFACE.test(a.interface) ? 0 : 1;
      const bTs = TAILSCALE_IFACE.test(b.interface) ? 0 : 1;
      if (aTs !== bTs) return aTs - bTs;
    }
    return 0;
  });
}

/** Only this machine's Tailscale IPv4 (100.64.0.0/10) addresses. */
export function tailscaleAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): HostAddress[] {
  return hostAddresses(interfaces).filter((entry) => entry.kind === "tailscale");
}

/** This machine's primary Tailscale IPv4 address, or undefined when Tailscale isn't connected. */
export function tailscaleAddress(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | undefined {
  return tailscaleAddresses(interfaces)[0]?.address;
}

/**
 * Primary remote-reachable address: Tailscale IPv4 only.
 * Kept under the legacy name for backward compatibility with callers.
 */
export function lanAddress(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | undefined {
  return tailscaleAddress(interfaces);
}

const TAILSCALE_BINARIES: readonly string[] =
  process.platform === "darwin"
    ? ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
    : process.platform === "win32"
      ? ["tailscale.exe", "C:\\Program Files\\Tailscale\\tailscale.exe"]
      : ["tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale"];

async function runTailscaleStatusJson(timeoutMs: number): Promise<string | undefined> {
  for (const bin of TAILSCALE_BINARIES) {
    try {
      const { stdout } = await execFileAsync(bin, ["status", "--json"], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      if (stdout.trim().length > 0) return stdout;
    } catch {
      // Try next candidate path.
    }
  }
  return undefined;
}

interface RawTailscaleNode {
  ID?: string;
  HostName?: string;
  DNSName?: string;
  TailscaleIPs?: string[];
  OS?: string;
  Online?: boolean;
  ExitNode?: boolean;
}

interface RawTailscaleStatus {
  BackendState?: string;
  MagicDNSSuffix?: string;
  CurrentTailnet?: { Name?: string; MagicDNSSuffix?: string };
  Self?: RawTailscaleNode;
  Peer?: Record<string, RawTailscaleNode>;
}

/**
 * Inspect local Tailscale status and discover peers on the same tailnet via
 * `tailscale status --json`, falling back gracefully to local network interfaces
 * when the CLI isn't installed or accessible.
 */
export async function discoverTailscaleStatus(timeoutMs = 1800): Promise<TailscaleStatusInfo> {
  const ifaceIp = tailscaleAddress();
  const rawJson = await runTailscaleStatusJson(timeoutMs);
  if (rawJson === undefined) {
    return {
      running: ifaceIp !== undefined,
      cliAvailable: false,
      ...(ifaceIp !== undefined ? { selfIp: ifaceIp } : {}),
      peers: [],
    };
  }
  let parsed: RawTailscaleStatus;
  try {
    parsed = JSON.parse(rawJson) as RawTailscaleStatus;
  } catch {
    return {
      running: ifaceIp !== undefined,
      cliAvailable: true,
      ...(ifaceIp !== undefined ? { selfIp: ifaceIp } : {}),
      peers: [],
    };
  }

  const cleanDns = (dns: string | undefined): string | undefined => {
    if (typeof dns !== "string") return undefined;
    const trimmed = dns.replace(/\.+$/, "").trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const selfIp = parsed.Self?.TailscaleIPs?.find((ip) => isTailscaleIpv4(ip)) ?? ifaceIp;
  const selfDnsName = cleanDns(parsed.Self?.DNSName);
  const selfHostName = typeof parsed.Self?.HostName === "string" && parsed.Self.HostName.trim()
    ? parsed.Self.HostName.trim()
    : undefined;
  const tailnetName = parsed.CurrentTailnet?.Name ?? parsed.MagicDNSSuffix;
  const running = parsed.BackendState === "Running" || (parsed.BackendState === undefined && selfIp !== undefined);

  const peers: TailscalePeer[] = [];
  if (parsed.Peer && typeof parsed.Peer === "object") {
    for (const [key, node] of Object.entries(parsed.Peer)) {
      const ip = node?.TailscaleIPs?.find((candidate) => isTailscaleIpv4(candidate));
      if (ip === undefined || ip === selfIp) continue;
      // Skip mobile phones (iOS/Android) since desktops connect to computers, not phones
      const os = typeof node.OS === "string" ? node.OS : undefined;
      if (os !== undefined && /^(ios|android)$/i.test(os)) continue;
      const dnsName = cleanDns(node.DNSName);
      const hostName =
        (typeof node.HostName === "string" && node.HostName.trim()) ||
        (dnsName ? dnsName.split(".")[0]! : ip);
      peers.push({
        id: node.ID ?? key,
        hostName,
        ...(dnsName !== undefined ? { dnsName } : {}),
        ip,
        ...(os !== undefined ? { os } : {}),
        online: node.Online === true,
      });
    }
  }
  peers.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });

  return {
    running,
    cliAvailable: true,
    ...(selfIp !== undefined ? { selfIp } : {}),
    ...(selfDnsName !== undefined ? { selfDnsName } : {}),
    ...(selfHostName !== undefined ? { selfHostName } : {}),
    ...(tailnetName !== undefined ? { tailnetName } : {}),
    peers,
  };
}
