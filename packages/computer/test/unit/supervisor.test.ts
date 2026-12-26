import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markedProcess } from "../fixtures/marked-process.js";
import { DESKTOP_MARKER, OWNER_MARKER } from "../../src/markers.js";
import { processRef, sleep } from "../../src/proc.js";
import { superviseOwner, supervisorOf } from "../../src/supervisor.js";

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** An owner token no real Klein has. */
const freshOwner = () => `${process.pid}:${randomInt(1e9, 2e9)}`;

async function marked(env: Record<string, string>, name = "sleep"): Promise<number> {
  const child = await markedProcess(env, name);
  children.push(child);
  return child.pid!;
}

const gone = async (pid: number) => (await processRef(pid)) === undefined;

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await gone(pid)) return true;
    await sleep(25);
  }
  return gone(pid);
}

describe.skipIf(process.platform !== "linux")("the owner's supervisor", () => {
  it("ends the owner's desktops when its Klein is SIGKILLed, and nothing else", async () => {
    const owner = freshOwner();
    const compositor = await marked({ [DESKTOP_MARKER]: "t-sup", [OWNER_MARKER]: owner }, "Hyprland");
    const app = await marked({ [DESKTOP_MARKER]: "t-sup", [OWNER_MARKER]: owner });
    const otherOwner = await marked({ [DESKTOP_MARKER]: "t-sup", [OWNER_MARKER]: freshOwner() });
    const unmarked = await marked({ [OWNER_MARKER]: owner });

    // A stand-in for Klein: it starts the supervisor exactly as Klein does, then is killed.
    const source = await readFile(new URL("../../assets/supervisor.cjs", import.meta.url), "utf8");
    const klein = spawn(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process");
         const sup = spawn(process.execPath, ["-e", process.argv[1]], { stdio: ["pipe", "pipe", "inherit"] });
         sup.stdin.write(JSON.stringify({ owner: process.argv[2], graceMs: 500 }) + "\\n");
         sup.stdout.once("data", () => console.log("armed " + sup.pid));
         setInterval(() => {}, 1000);`,
        source,
        owner,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    children.push(klein);
    const armed = await new Promise<string>((resolve) => createInterface({ input: klein.stdout! }).once("line", resolve));
    const supervisor = Number(armed.split(" ")[1]);
    expect(armed).toMatch(/^armed \d+$/);
    await sleep(100);
    expect(await gone(compositor)).toBe(false);

    klein.kill("SIGKILL");
    expect(await waitGone(compositor, 3000)).toBe(true);
    expect(await waitGone(app, 3000)).toBe(true);
    expect(await waitGone(supervisor, 3000)).toBe(true);
    expect(await gone(otherOwner)).toBe(false);
    expect(await gone(unmarked)).toBe(false);
  }, 15_000);

  it("is shared by an owner's desktops and let go, without ending anything, by the last", async () => {
    const owner = freshOwner();
    const app = await marked({ [DESKTOP_MARKER]: "t-sup", [OWNER_MARKER]: owner });
    const first = await superviseOwner(owner);
    const second = await superviseOwner(owner);
    const child = supervisorOf(owner)!;
    expect(child.pid).toBeGreaterThan(0);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    first();
    first();
    expect(supervisorOf(owner)).toBe(child);
    second();
    expect(await exited).toBe(0);
    expect(supervisorOf(owner)).toBeUndefined();
    expect(await gone(app)).toBe(false);
  });

  it("ends them when the pipe from Klein closes without a release", async () => {
    const owner = freshOwner();
    const app = await marked({ [DESKTOP_MARKER]: "t-sup", [OWNER_MARKER]: owner });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const release = await superviseOwner(owner);
    try {
      // What the kernel does to the pipe when Klein dies.
      supervisorOf(owner)!.stdin!.destroy();
      expect(await waitGone(app, 4000)).toBe(true);
    } finally {
      release();
      warn.mockRestore();
    }
  }, 10_000);
});
