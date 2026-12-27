import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, readdir } from "node:fs/promises";
import { availableParallelism, cpus, freemem, loadavg, totalmem } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fetchUsage } from "@klein-kit/core";
import type { MachineBudget, MachineGpu, MachineHealth, MachineLimit } from "@klein-kit/protocol";

type Measurements = Omit<MachineHealth, "pressure" | "reasons" | "agents" | "commands" | "slots" | "blocked" | "compute" | "specialties">;
type Power = Pick<MachineHealth, "idleSeconds" | "onBattery" | "batteryPercent" | "lowPower" | "thermal">;
export interface MachineOptions {
  /** Never settable through settings.update or an agent tool. */
  allowCompute?: () => boolean;
  budget?: () => MachineBudget;
  specialties?: () => string[];
  power?: () => Power;
  /** Private host-owned directory for job records and isolated workspaces. */
  directory?: string;
  inUse?: (cwd: string) => boolean;
  /** Share the admission limit across the embedded desktop and its paired listener. */
  reservations?: Set<symbol>;
  otherCommands?: () => number;
  otherAgents?: () => number;
}

const clamp = (x: number) => Math.max(0, Math.min(100, Math.round(x)));
const GB = 1024 ** 3;

function cpuTicks() {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.idle + times.sys + times.irq + times.user + times.nice;
  }
  return { idle, total };
}

function output(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 2500, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? "" : stdout.trim()));
  });
}

async function read(file: string) {
  return readFile(file, "utf8").then((s) => s.trim(), () => "");
}

export function linuxMemory(info: string, pressure: string): Partial<Measurements> {
  const values = new Map([...info.matchAll(/^(\w+):\s+(\d+) kB/gm)].map((m) => [m[1], Number(m[2]) * 1024]));
  const total = values.get("SwapTotal");
  const free = values.get("SwapFree");
  const available = values.get("MemAvailable");
  const stall = /^some avg10=([\d.]+)/m.exec(pressure);
  return {
    ...(available !== undefined && { memoryAvailable: available }),
    ...(total !== undefined && free !== undefined && { swapTotal: total, swapUsed: Math.max(0, total - free) }),
    ...(stall && Number.isFinite(Number(stall[1])) && { memoryStallPercent: Number(stall[1]) }),
  };
}

async function linuxStats(): Promise<Partial<Measurements>> {
  const supplies = "/sys/class/power_supply";
  const [mem, pressure, names, profile] = await Promise.all([
    read("/proc/meminfo"), read("/proc/pressure/memory"), readdir(supplies).catch(() => []),
    read("/sys/firmware/acpi/platform_profile"),
  ]);
  const stats: Partial<Measurements> = linuxMemory(mem, pressure);
  if (profile) stats.lowPower = /low-power|quiet/.test(profile);
  for (const name of names) {
    const path = join(supplies, name);
    if (await read(join(path, "type")) !== "Battery" || await read(join(path, "scope")) === "Device") continue;
    const capacity = await read(join(path, "capacity"));
    if (capacity && Number.isFinite(+capacity)) stats.batteryPercent = clamp(+capacity);
    const state = await read(join(path, "status"));
    if (/^(Charging|Discharging|Full|Not charging)$/.test(state)) stats.onBattery = state === "Discharging";
    break;
  }
  // Some machines expose a critical trip point, others expose no sensor.
  const thermal = "/sys/class/thermal";
  const zones = (await readdir(thermal).catch(() => [])).filter((name) => /^thermal_zone\d+$/.test(name));
  for (const zone of zones.slice(0, 16)) {
    const path = join(thermal, zone);
    if (!/cpu|package|x86_pkg|soc/i.test(await read(join(path, "type")))) continue;
    const temp = Number(await read(join(path, "temp"))) / 1000;
    if (temp > 0 && temp < 150) {
      stats.thermal = temp >= 100 ? "critical" : temp >= 92 ? "serious" : temp >= 80 ? "fair" : "nominal";
      break;
    }
  }
  return stats;
}

export function macStats(battery: string, power: string, swap: string, vm: string): Partial<Measurements> {
  const stats: Partial<Measurements> = {};
  const percent = /(\d+)%/.exec(battery);
  if (percent) stats.batteryPercent = clamp(Number(percent[1]));
  if (/Battery Power|AC Power/.test(battery)) stats.onBattery = battery.includes("Battery Power");
  const low = /lowpowermode\s+(\d)/.exec(power);
  if (low) stats.lowPower = low[1] === "1";
  const sizes = /total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(swap);
  if (sizes) {
    stats.swapTotal = Math.round(Number(sizes[1]) * 1024 ** 2);
    stats.swapUsed = Math.round(Number(sizes[2]) * 1024 ** 2);
  }
  const size = /page size of (\d+)/.exec(vm);
  const counts = [...vm.matchAll(/^Pages (?:free|inactive|speculative):\s+(\d+)/gm)];
  if (size && counts.length >= 2) stats.memoryAvailable = counts.reduce((n, m) => n + Number(m[1]), 0) * Number(size[1]);
  return stats;
}

async function platformStats(): Promise<Partial<Measurements>> {
  switch (process.platform) {
    case "linux": return linuxStats();
    case "darwin": return macStats(...await Promise.all([
      output("/usr/bin/pmset", ["-g", "batt"]), output("/usr/bin/pmset", ["-g"]),
      output("/usr/sbin/sysctl", ["-n", "vm.swapusage"]), output("/usr/bin/vm_stat", []),
    ]));
    case "win32": {
      const summary = await output("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$b=Get-CimInstance Win32_Battery | Select-Object -First 1; $p=Get-CimInstance Win32_PageFileUsage; [PSCustomObject]@{pct=$b.EstimatedChargeRemaining;status=$b.BatteryStatus;used=($p|Measure-Object CurrentUsage -Sum).Sum;total=($p|Measure-Object AllocatedBaseSize -Sum).Sum}|ConvertTo-Json -Compress"]);
      if (!summary) return {};
      const data = JSON.parse(summary);
      return {
        ...(Number.isFinite(data.pct) && { batteryPercent: clamp(data.pct) }),
        ...(Number.isFinite(data.status) && { onBattery: data.status === 1 }),
        ...(Number.isFinite(data.used) && { swapUsed: data.used * 1024 ** 2 }),
        ...(Number.isFinite(data.total) && { swapTotal: data.total * 1024 ** 2 }),
      };
    }
    default: return {};
  }
}

const TOOLS = ["git", "node", "pnpm", "npm", "yarn", "bun", "deno", "python3", "uv", "go", "rustc", "cargo", "java", "gradle", "dotnet", "cmake", "make", "swift", "xcodebuild", "xcrun", "adb", "docker", "podman", "nvidia-smi", "nvcc", "ollama", "ffmpeg", "blender"];
async function inventory(): Promise<string[]> {
  const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const found = await Promise.all(TOOLS.map(async (tool) => {
    for (const path of paths) {
      for (const suffix of process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""]) {
        try {
          await access(join(path, tool + suffix), constants.X_OK);
          return tool;
        } catch { /* Try the next PATH entry. */ }
      }
    }
    return undefined;
  }));
  const tools = found.filter((x) => x !== undefined);
  if (process.platform === "darwin" && tools.includes("xcrun")) {
    const devices = await output("/usr/bin/xcrun", ["simctl", "list", "runtimes", "available"]);
    for (const [, os, version] of devices.matchAll(/^(\w+OS) ([\d.]+) /gm)) tools.push(`${os} ${version} simulator`);
  }
  return tools;
}

async function gpus(tools: string[]): Promise<MachineGpu[]> {
  if (tools.includes("nvidia-smi")) {
    const rows = await output("nvidia-smi", ["--query-gpu=name,memory.total,memory.free,utilization.gpu", "--format=csv,noheader,nounits"]);
    if (rows) return rows.split("\n").slice(0, 16).map((row) => {
      const [name, total, free, used] = row.split(/,\s*/);
      return { name: name || "NVIDIA", ...(Number.isFinite(Number(total)) && { totalMB: Number(total) }),
        ...(Number.isFinite(Number(free)) && { freeMB: Number(free) }), ...(Number.isFinite(Number(used)) && { utilization: clamp(Number(used)) }) };
    });
  }
  if (process.platform === "linux") {
    const cards = (await readdir("/sys/class/drm").catch(() => [])).filter((name) => /^card\d+$/.test(name));
    const found: MachineGpu[] = [];
    for (const card of cards) {
      const base = join("/sys/class/drm", card, "device");
      const [total, used, busy, vendor] = await Promise.all(["mem_info_vram_total", "mem_info_vram_used", "gpu_busy_percent", "vendor"].map((part) => read(join(base, part))));
      if (vendor === "0x1002" || vendor === "0x8086" || total) found.push({
        name: vendor === "0x1002" ? "AMD" : vendor === "0x8086" ? "Intel" : card,
        ...(total && { totalMB: Math.round(Number(total) / 1024 ** 2) }),
        ...(total && used && { freeMB: Math.round((Number(total) - Number(used)) / 1024 ** 2) }),
        ...(busy && { utilization: clamp(Number(busy)) }),
      });
    }
    return found;
  }
  if (process.platform === "darwin" && process.arch === "arm64") return [{ name: "Apple Silicon (unified memory)" }];
  return [];
}

export function pressureOf(current: Measurements): Pick<MachineHealth, "pressure" | "reasons"> {
  const reasons: string[] = [];
  const { cpuPercent, thermal, memoryStallPercent, memoryAvailable, memoryTotal } = current;
  const free = memoryAvailable / Math.max(1, memoryTotal);
  let high = false;
  if (cpuPercent !== undefined && cpuPercent >= 75) {
    reasons.push(`CPU ${cpuPercent}%`);
    high ||= cpuPercent >= 92;
  }
  // Runnable or I/O-bound queues can build up even with CPU time to spare.
  if (current.load1 !== undefined && current.cpus > 0 && current.load1 >= current.cpus) {
    reasons.push(`Load ${current.load1.toFixed(1)} on ${current.cpus} cores`);
    high ||= current.load1 >= 1.5 * current.cpus;
  }
  if (free < 0.16 && memoryAvailable < 8 * GB) {
    reasons.push(`${Math.round(free * 100)}% memory available`);
    high ||= free < 0.07 && memoryAvailable < 4 * GB;
  }
  if ((memoryStallPercent ?? 0) >= 1) {
    reasons.push(`Memory stalls ${memoryStallPercent}%`);
    high ||= (memoryStallPercent ?? 0) >= 5;
  }
  if (thermal === "critical" || thermal === "serious") {
    reasons.push(`Thermal state ${thermal}`);
    high = true;
  }
  if (current.onBattery && (current.batteryPercent ?? 100) <= 20) reasons.push("Low battery");
  return { pressure: high ? "overloaded" : reasons.length ? "busy" : "available", reasons };
}

export function blockedByBudget(current: Measurements, budget: MachineBudget, hour = new Date().getHours()): string | undefined {
  if (budget.paused) return "Background work paused";
  if (budget.hours) {
    const [from, to] = budget.hours;
    if (from < to ? hour < from || hour >= to : hour < from && hour >= to) return "Outside background hours";
  }
  if (budget.onlyIdle && (current.idleSeconds ?? 0) < 120) return "Waiting for idle";
  if (budget.maxCpuPercent !== undefined && (current.cpuPercent ?? 100) >= budget.maxCpuPercent) return "CPU budget reached";
  if (current.memoryAvailable < (budget.reserveMemoryGB ?? 0) * GB) return "Memory reserved";
  if (current.onBattery && (current.batteryPercent ?? 0) < (budget.minBatteryPercent ?? 0)) return "Below battery limit";
  return undefined;
}

async function applicationRunning(names: string[]): Promise<boolean> {
  const apps = new Set(names.map((name) => name.trim().toLowerCase()).filter(Boolean));
  if (!apps.size) return false;
  const windows = process.platform === "win32";
  const rows = windows ? await output("tasklist.exe", ["/FO", "CSV", "/NH"]) : await output("ps", ["-A", "-o", "comm="]);
  return rows.split("\n").some((row) => {
    const name = windows ? row.split('"')[1] : row.trim().split("/").pop();
    return !!name && apps.has(name.toLowerCase());
  });
}

/** Lazy and shared between all clients. Never start a sampling timer on an unused server. */
export class MachineMonitor {
  #last = cpuTicks();
  #lastAt = performance.now();
  #measure: { at: number; promise: Promise<Measurements> } | undefined;
  #hardware: { at: number; promise: Promise<Partial<Measurements>> } | undefined;
  #inventory: { at: number; promise: Promise<string[]> } | undefined;
  #limits: { at: number; promise: Promise<MachineLimit[]> } | undefined;
  constructor(readonly options: MachineOptions = {}) {}

  async #sample(): Promise<Measurements> {
    const now = performance.now();
    if (!this.#inventory || now - this.#inventory.at > 5 * 60_000) this.#inventory = { at: now, promise: inventory().catch(() => []) };
    const tools = await this.#inventory.promise;
    if (!this.#hardware || now - this.#hardware.at > (process.platform === "linux" ? 3000 : 15_000)) {
      this.#hardware = { at: now, promise: Promise.all([platformStats().catch(() => ({})), gpus(tools).catch(() => [])])
        .then(([stats, cards]) => ({ ...stats, ...(cards.length ? { gpus: cards } : {}) })) };
    }
    const stats = await this.#hardware.promise;
    if (performance.now() - this.#lastAt < 120) await new Promise((resolve) => setTimeout(resolve, 125));
    const next = cpuTicks();
    const delta = next.total - this.#last.total;
    const percent = delta > 0 ? clamp(100 * (1 - (next.idle - this.#last.idle) / delta)) : undefined;
    this.#last = next;
    this.#lastAt = performance.now();
    const extra = this.options.power?.() ?? {};
    return {
      sampledAt: Date.now(), platform: process.platform, arch: process.arch, cpus: availableParallelism(),
      ...(percent !== undefined && { cpuPercent: percent }), ...(process.platform !== "win32" && { load1: loadavg()[0] }),
      memoryTotal: totalmem(), memoryAvailable: freemem(), tools, ...stats, ...extra,
    };
  }

  async status(agents: number, commands: number, compute: boolean): Promise<MachineHealth> {
    const now = performance.now();
    if (!this.#measure || now - this.#measure.at > 1500) this.#measure = { at: now, promise: this.#sample() };
    const current = await this.#measure.promise;
    const budget = this.options.budget?.() ?? {};
    const capacity = budget.maxTasks === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, budget.maxTasks - agents - commands);
    const blocked = blockedByBudget(current, budget) ?? (capacity === 0 ? "Task limit reached" :
      budget.pauseApps?.length && await applicationRunning(budget.pauseApps) ? "A priority app is running" : undefined);
    return {
      ...current, ...pressureOf(current), agents, commands, slots: blocked ? 0 : capacity,
      ...(blocked && { blocked }), compute, specialties: this.options.specialties?.() ?? [],
    };
  }

  limits(): Promise<MachineLimit[]> {
    const now = performance.now();
    if (!this.#limits || now - this.#limits.at > 120_000) {
      this.#limits = { at: now, promise: fetchUsage({ activity: false, timeoutMs: 5000 }).then((entries) =>
        entries.filter((entry) => entry.installed).map(({ provider, plan, fetchedAt }) =>
          ({ provider, windows: plan.windows, state: plan.state, fetchedAt }))) };
    }
    return this.#limits.promise;
  }
}
