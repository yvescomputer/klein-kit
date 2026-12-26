// The agent desktop's clipboard helpers: they never reach the user's
// clipboard, and wl-paste's and wl-copy's ways of failing are mapped. Stub
// runners and stub wl-copy scripts stand in for wl-clipboard.

import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClipboardError, readClipboard, writeClipboard } from "../../src/clipboard.js";
import type { Runner, RunOptions, RunResult } from "../../src/proc.js";
import { runFile } from "../../src/proc.js";

const posix = process.platform !== "win32";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function stub(result: Partial<RunResult>) {
  const calls: Array<{ file: string; args: readonly string[]; options: RunOptions | undefined }> = [];
  const run: Runner = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: Buffer.alloc(0), stderr: "", code: 0, ...result };
  };
  return { run, calls };
}

function withUserDisplay<T>(display: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.WAYLAND_DISPLAY;
  process.env.WAYLAND_DISPLAY = display;
  return fn().finally(() => {
    if (previous === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = previous;
  });
}

async function script(body: string): Promise<{ path: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "klein-clipboard-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "wl-copy");
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return { path, dir };
}

describe("the agent desktop's clipboard", () => {
  it("never reads or writes the user's clipboard", async () => {
    const { run, calls } = stub({ stdout: Buffer.from("secret") });
    await expect(readClipboard("wayland-1", { run, userSockets: ["wayland-1"] })).rejects.toThrow(/user's display/);
    await expect(writeClipboard("wayland-1", "x", { userSockets: ["wayland-1"], wlCopy: "/nonexistent" })).rejects.toThrow(/user's display/);
    // Klein's own WAYLAND_DISPLAY is the user's seat.
    await withUserDisplay("wayland-7", async () => {
      await expect(readClipboard("wayland-7", { run })).rejects.toThrow(/user's display/);
      await expect(writeClipboard("wayland-7", "x", { wlCopy: "/nonexistent" })).rejects.toThrow(/user's display/);
    });
    expect(calls).toEqual([]);
  });

  it("reads text from the agent desktop's socket", async () => {
    const { run, calls } = stub({ stdout: Buffer.from("héllo") });
    expect(await readClipboard("wayland-4", { run, userSockets: ["wayland-1"] })).toBe("héllo");
    expect(calls[0]).toMatchObject({ file: "wl-paste", args: ["--no-newline", "--type", "text"] });
    expect(calls[0]!.options?.env?.WAYLAND_DISPLAY).toBe("wayland-4");
  });

  it("reads an empty clipboard as nothing, and fails on anything else", async () => {
    expect(await readClipboard("wayland-4", { run: stub({ code: 1, stderr: "Nothing is copied\n" }).run })).toBe("");
    expect(await readClipboard("wayland-4", { run: stub({ code: 1, stderr: "No suitable type of content copied\n" }).run })).toBe("");
    await expect(readClipboard("wayland-4", { run: stub({ code: 1, stderr: "Failed to connect to a Wayland server\n" }).run })).rejects.toThrow(
      ClipboardError,
    );
    await expect(readClipboard("wayland-4", { run: stub({ code: null }).run })).rejects.toThrow(/timed out/);
  });

  it.skipIf(!posix)("writes through wl-copy on the agent desktop's socket", async () => {
    const { path, dir } = await script(`printf '%s' "$WAYLAND_DISPLAY" > "$(dirname "$0")/socket"; cat > "$(dirname "$0")/text"`);
    await writeClipboard("wayland-4", "agent-only ✓", { wlCopy: path, userSockets: ["wayland-1"] });
    expect(await readFile(join(dir, "text"), "utf8")).toBe("agent-only ✓");
    expect(await readFile(join(dir, "socket"), "utf8")).toBe("wayland-4");
  });

  it.skipIf(!posix)("rejects when wl-copy fails, cannot run or hangs", async () => {
    await expect(writeClipboard("wayland-4", "x", { wlCopy: (await script("exit 3")).path })).rejects.toThrow(ClipboardError);
    await expect(writeClipboard("wayland-4", "x", { wlCopy: "/nonexistent/wl-copy" })).rejects.toThrow(/cannot run wl-copy/);
    await expect(writeClipboard("wayland-4", "x", { wlCopy: (await script("sleep 10")).path, timeoutMs: 200 })).rejects.toThrow(/timed out/);
  });
});

describe("runFile", () => {
  it.skipIf(!posix)("ends the program at once when its signal aborts (Stop mid-text)", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const running = runFile("sleep", ["10"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const result = await running;
    expect(result.code).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it.skipIf(!posix)("does not run a program whose signal has already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await runFile("sleep", ["10"], { signal: controller.signal })).code).toBeNull();
  });
});
