import { expect, it } from "vitest";
import { connect } from "@klein-kit/client";
import WS from "ws";
import { startServer } from "../src/index.js";
import { blockedByBudget, linuxMemory, macStats, pressureOf } from "../src/machine-monitor.js";

const idle = { cpus: 8, sampledAt: 123, cpuPercent: 4, memoryAvailable: 6 * 1024 ** 3, memoryTotal: 8 * 1024 ** 3,
  tools: ["git"], arch: "arm64", platform: "linux" };

it("distinguishes reclaimable caches, swap in use and actual pressure", () => {
  expect(linuxMemory("MemAvailable:    1024 kB\nSwapFree: 32 kB\nSwapTotal: 64 kB", "some avg10=3.51")).toEqual({
    memoryAvailable: 1024 ** 2, swapUsed: 32768, swapTotal: 65536, memoryStallPercent: 3.51,
  });
  expect(macStats("Now drawing from 'Battery Power' 84%;", " lowpowermode 1", "total = 2048.00M  used = 512.00M",
    "page size of 16384 bytes\nPages free: 10.\nPages inactive: 10.")).toEqual({
    batteryPercent: 84, onBattery: true, lowPower: true, swapTotal: 2 * 1024 ** 3, swapUsed: 512 * 1024 ** 2, memoryAvailable: 327680,
  });
  expect(pressureOf({ ...idle, swapUsed: 1024 ** 3 }).pressure).toBe("available");
  expect(pressureOf({ ...idle, cpuPercent: 81 }).pressure).toBe("busy");
  expect(pressureOf({ ...idle, load1: 9 }).pressure).toBe("busy");
  expect(pressureOf({ ...idle, load1: 13 }).pressure).toBe("overloaded");
  expect(pressureOf({ ...idle, cpus: 32, load1: 13 }).pressure).toBe("available");
  for (const sample of [{ memoryAvailable: 300 }, { thermal: "critical" as const }, { cpuPercent: 95 }, { memoryStallPercent: 8 }]) {
    expect(pressureOf({ ...idle, ...sample }).pressure).toBe("overloaded");
  }
});

it("honors quiet hours spanning midnight, battery, CPU, memory and idle policy", () => {
  expect(blockedByBudget(idle, { hours: [21, 7] }, 2)).toBeUndefined();
  expect(blockedByBudget(idle, { hours: [21, 7] }, 7)).toMatch(/hours/);
  expect(blockedByBudget(idle, { onlyIdle: true })).toMatch(/idle/);
  expect(blockedByBudget(idle, { reserveMemoryGB: 7 })).toMatch(/Memory/);
  expect(blockedByBudget({ ...idle, cpuPercent: 66 }, { maxCpuPercent: 50 })).toMatch(/CPU/);
  expect(blockedByBudget({ ...idle, onBattery: true, batteryPercent: 28 }, { minBatteryPercent: 40 })).toMatch(/battery/);
});

it("serves measurements to connected clients, keeps access switches host-side and re-evaluates limits", async () => {
  let pause = true;
  const server = await startServer({ port: 0, machine: { budget: () => ({ paused: pause, maxTasks: 3 }), specialties: () => ["builds"] } });
  try {
    const client = await connect(server.url, { token: server.token, webSocket: (url, init) => new WS(url, init.protocols, init) });
    try {
      expect(client.serverCapabilities.has("machines")).toBe(true);
      const status = await client.request("machine.status", {});
      expect(status).toMatchObject({ slots: 0, platform: process.platform, compute: false, specialties: ["builds"] });
      expect(status.memoryTotal).toBeGreaterThan(0);
      expect(status.cpuPercent).toBeGreaterThanOrEqual(0);
      expect(status.tools).toContain("git");
      pause = false;
      expect((await client.request("machine.status", {})).slots).toBe(3);
      await expect(client.request("machine.limits", {})).rejects.toThrow("does not share");
    } finally { await client.close(); }
  } finally { await server.close(); }
}, 15000);
