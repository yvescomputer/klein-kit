import type { NetworkInterfaceInfo } from "node:os";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import WS from "ws";
import { hostAddresses, startServer, tailscaleAddress, tailscaleAddresses } from "../src/index.js";
import type { KleinServer } from "../src/index.js";

const v4 = (address: string, prefix = 24, internal = false): NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/${prefix}`,
});

describe("hostAddresses", () => {
  it("ranks Tailscale first, then LAN, and skips loopback and container bridges", () => {
    const found = hostAddresses({
      lo: [v4("127.0.0.1", 8, true)],
      docker0: [v4("172.17.0.1", 16)],
      "br-3f2a": [v4("172.18.0.1", 16)],
      virbr0: [v4("192.168.122.1")],
      tailscale0: [v4("100.101.102.103", 32)],
      eth9: [v4("203.0.113.7")],
      wlp7s0: [v4("192.168.254.178"), { ...v4("fe80::1"), family: "IPv6" }],
    });
    expect(found.map((entry) => [entry.interface, entry.address, entry.kind])).toEqual([
      ["tailscale0", "100.101.102.103", "tailscale"],
      ["wlp7s0", "192.168.254.178", "lan"],
      ["eth9", "203.0.113.7", "other"],
    ]);
    expect(found[0]!.cidr).toBe("100.101.102.103/32");
  });

  it("counts only 100.64/10 as Tailscale and tailscaleAddresses filters out LAN", () => {
    const ifaces = {
      a: [v4("100.12.0.4")],
      b: [v4("100.127.0.9")],
      wlan0: [v4("192.168.1.20")],
    };
    const found = hostAddresses(ifaces);
    expect(found.map((entry) => entry.kind)).toEqual(["tailscale", "lan", "other"]);
    expect(tailscaleAddresses(ifaces).map((entry) => entry.address)).toEqual(["100.127.0.9"]);
    expect(tailscaleAddress({ wlan0: [v4("192.168.1.20")] })).toBeUndefined();
  });
});

const hasIpv6Loopback = Object.values(networkInterfaces()).some((entries) =>
  (entries ?? []).some((entry) => entry.internal && entry.address === "::1"),
);

let server: KleinServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function reachable(host: string, port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${host.includes(":") ? `[${host}]` : host}:${port}/healthz`);
    return res.ok;
  } catch {
    return false;
  }
}

describe.skipIf(!hasIpv6Loopback)("listening on several addresses", () => {
  it("serves every address on one port and follows setHosts", async () => {
    const clients: number[] = [];
    server = await startServer({
      host: ["127.0.0.1"],
      port: 0,
      heartbeatMs: 0,
      onClients: (count) => clients.push(count),
    });
    const port = server.port;
    expect(server.url).toBe(`ws://127.0.0.1:${port}/ws`);

    await server.setHosts(["::1", "127.0.0.1"]);
    expect(server.hosts).toEqual(["::1", "127.0.0.1"]);
    expect(server.url).toBe(`ws://[::1]:${port}/ws`);
    expect(await reachable("127.0.0.1", port)).toBe(true);
    expect(await reachable("::1", port)).toBe(true);

    // A client on the address about to go is dropped with it.
    const socket = new WS(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${server.token}` } });
    await new Promise((resolve) => socket.once("message", resolve));
    expect(server.clients).toBe(1);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    await server.setHosts(["::1"]);
    await closed;
    expect(await reachable("127.0.0.1", port)).toBe(false);
    expect(await reachable("::1", port)).toBe(true);
    await expect.poll(() => server!.clients).toBe(0);
    expect(clients).toEqual([1, 0]);
  });
});

describe("setHosts", () => {
  it("changes nothing when a new address can't be bound", async () => {
    server = await startServer({ host: "127.0.0.1", port: 0, heartbeatMs: 0 });
    await expect(server.setHosts(["127.0.0.1", "192.0.2.1"])).rejects.toThrow();
    expect(server.hosts).toEqual(["127.0.0.1"]);
    expect(await reachable("127.0.0.1", server.port)).toBe(true);
  });
});
