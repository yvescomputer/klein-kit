import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hypr } from "../../src/hypr.js";
import { watchResponsive } from "../../src/watchdog.js";

const posix = process.platform !== "win32";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("watchResponsive", () => {
  it("leaves a desktop that answers alone", async () => {
    let probes = 0;
    let hung = false;
    const stop = watchResponsive(
      async () => {
        probes++;
      },
      () => (hung = true),
      { intervalMs: 10, timeoutMs: 50 },
    );
    cleanups.push(stop);
    await sleep(120);
    expect(probes).toBeGreaterThan(3);
    expect(hung).toBe(false);
  });

  it("calls a desktop hung after consecutive failures, retrying at once", async () => {
    const times: number[] = [];
    const start = Date.now();
    const hung = await new Promise<number>((resolve) => {
      const stop = watchResponsive(
        async () => {
          times.push(Date.now() - start);
          throw new Error("no reply");
        },
        () => resolve(Date.now() - start),
        { intervalMs: 100, timeoutMs: 50, failures: 2 },
      );
      cleanups.push(stop);
    });
    expect(times).toHaveLength(2);
    // The retry does not wait another interval.
    expect(times[1]! - times[0]!).toBeLessThan(80);
    expect(hung).toBeLessThan(250);
  });

  it("counts a probe that never settles as a failure", async () => {
    const hung = await new Promise<boolean>((resolve) => {
      const stop = watchResponsive(() => new Promise<void>(() => {}), () => resolve(true), { intervalMs: 10, timeoutMs: 20 });
      cleanups.push(stop);
    });
    expect(hung).toBe(true);
  });

  it("recovers after a single failure", async () => {
    let n = 0;
    let hung = false;
    const stop = watchResponsive(
      async () => {
        if (++n === 2) throw new Error("blip");
      },
      () => (hung = true),
      { intervalMs: 10, timeoutMs: 20, failures: 2 },
    );
    cleanups.push(stop);
    await sleep(100);
    expect(n).toBeGreaterThan(3);
    expect(hung).toBe(false);
  });
});

describe.skipIf(!posix)("Hypr.ping", () => {
  async function fakeInstance(reply: (request: string) => string | undefined): Promise<{ hypr: Hypr; server: Server }> {
    const dir = await mkdtemp(join(tmpdir(), "klein-ping-"));
    const instance = "efb5_1_2";
    await mkdir(join(dir, "hypr", instance), { recursive: true });
    // Half-open, like Hyprland: it reads the whole request, then answers and closes.
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      socket.setEncoding("utf8");
      let request = "";
      socket.on("data", (chunk: string) => (request += chunk));
      socket.on("end", () => {
        const answer = reply(request);
        if (answer !== undefined) socket.end(answer);
      });
    });
    await new Promise<void>((resolve) => server.listen(join(dir, "hypr", instance, ".socket.sock"), resolve));
    cleanups.push(async () => {
      server.close();
      await rm(dir, { recursive: true, force: true });
    });
    return { hypr: new Hypr(instance, { runtimeDir: dir }), server };
  }

  it("asks for the version on the command socket", async () => {
    const requests: string[] = [];
    const { hypr } = await fakeInstance((request) => {
      requests.push(request);
      return "Hyprland 0.56.2 built from branch v0.56.2";
    });
    await hypr.ping(500);
    expect(requests).toEqual(["version"]);
  });

  it("fails when the compositor does not answer, or is gone", async () => {
    const { hypr } = await fakeInstance(() => undefined);
    await expect(hypr.ping(50)).rejects.toThrow(/no reply within 50 ms/);
    await expect(new Hypr("efb5_1_3", { runtimeDir: "/nonexistent" }).ping(50)).rejects.toThrow(/ping failed/);
  });
});
