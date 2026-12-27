import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandThread, type Command, type CommandOptions } from "../src/command-thread.js";

const posix = process.platform !== "win32";
let dir: string;
let threads: CommandThread[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "klein-commands-"));
  threads = [];
});
afterEach(async () => {
  await Promise.all(threads.map((thread) => thread.stop()));
  await rm(dir, { recursive: true, force: true });
});

function open(enabled: boolean): CommandThread {
  const thread = new CommandThread(enabled);
  threads.push(thread);
  return thread;
}

const options = (more: Partial<CommandOptions> = {}): CommandOptions => ({ cwd: dir, env: process.env, ...more });

async function finished(command: Command) {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  command.on("stdout", (chunk) => out.push(chunk));
  command.on("stderr", (chunk) => err.push(chunk));
  return new Promise<{ out: string; err: string; code?: number | null; signal?: string | null; error?: NodeJS.ErrnoException }>((resolve) => {
    const result = () => ({ out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    command.on("error", (error) => resolve({ ...result(), error }));
    command.on("close", (code, signal) => resolve({ ...result(), code, signal }));
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Resolves with a pid the script writes to `file` once it is running. */
async function pidIn(file: string): Promise<number> {
  for (;;) {
    const pid = Number(await readFile(join(dir, file), "utf8").catch(() => ""));
    if (pid > 0) return pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// Every promise holds on the thread and without it (macOS, Windows, a lost thread).
describe.runIf(posix).each([["on its thread", true], ["on this thread", false]])("a command %s", (_name, enabled) => {
  it("passes on its output, input, folder, environment and exit code", async () => {
    const script = 'cat; pwd; printf %s "$WORD" >&2; exit 7';
    const result = await finished(open(enabled).start("sh", ["-c", script], options({ input: "in ", env: { ...process.env, WORD: "élan" } })));
    expect(result).toMatchObject({ err: "élan", code: 7, signal: null });
    expect(result.out).toMatch(new RegExp(`^in .*${dir.split("/").pop()}\n$`));
  });

  it("uses the environment of the moment, not the one the thread began with", async () => {
    const thread = open(enabled);
    await finished(thread.start("true", [], options()));
    process.env.KLEIN_LATER = "yes";
    try {
      expect((await finished(thread.start("sh", ["-c", "printf %s $KLEIN_LATER"], options()))).out).toBe("yes");
    } finally {
      delete process.env.KLEIN_LATER;
    }
  });

  it("keeps the bytes of a large output in order", async () => {
    const result = await finished(open(enabled).start("seq", ["1", "200000"], options()));
    expect(result.out).toBe(Array.from({ length: 200000 }, (_, i) => `${i + 1}\n`).join(""));
  });

  it("reports a missing program and a missing folder as ENOENT", async () => {
    const thread = open(enabled);
    expect((await finished(thread.start("klein-no-such-program", [], options()))).error?.code).toBe("ENOENT");
    expect((await finished(thread.start("true", [], options({ cwd: join(dir, "gone") })))).error?.code).toBe("ENOENT");
  });

  it("survives a command that never reads its input", async () => {
    const result = await finished(open(enabled).start("true", [], options({ input: "x".repeat(4 << 20) })));
    expect(result.code).toBe(0);
  });

  it("kills a command, and everything a detached one started", async () => {
    const thread = open(enabled);
    const plain = thread.start("sh", ["-c", "echo $$ > plain; exec sleep 30"], options());
    const plainDone = finished(plain);
    await pidIn("plain");
    plain.kill();
    expect(await plainDone).toMatchObject({ code: null, signal: "SIGTERM" });

    const group = thread.start("sh", ["-c", "sleep 30 & echo $! > child; wait"], options({ detached: true }));
    const groupDone = finished(group);
    const child = await pidIn("child");
    group.kill();
    expect((await groupDone).signal).toBe("SIGTERM");
    await expect.poll(() => alive(child)).toBe(false);
  });

  it("gives exec the same results and errors as execFile", async () => {
    const thread = open(enabled);
    const limits = { cwd: dir, env: process.env, timeout: 300, maxBuffer: 1000 };
    for (const [file, args] of [
      ["sh", ["-c", "echo out; echo err >&2"]],
      ["sh", ["-c", "echo out; echo err >&2; exit 3"]],
      ["sleep", ["30"]],
      ["seq", ["1", "5000"]],
      ["klein-no-such-program", []],
    ] as Array<[string, string[]]>) {
      const plain = (error: unknown) => error && { ...(error as object), message: (error as Error).message, errno: undefined, path: undefined, spawnargs: undefined, syscall: undefined };
      const expected = await new Promise((resolve) => execFile(file, args, limits, (error, out, err) => resolve([plain(error), out, err])));
      const actual = await new Promise((resolve) => thread.exec(file, args, limits, (error, out, err) => resolve([plain(error), out, err])));
      expect(actual).toEqual(expected);
    }
  });
});

describe.runIf(posix)("the command thread", () => {
  it("starts commands off the calling thread, even while that one is busy", async () => {
    const thread = open(true);
    const first = finished(thread.start("true", [], options()));
    await finished(thread.start("sleep", ["0.05"], options()));
    expect(process.getActiveResourcesInfo()).not.toContain("ProcessWrap");
    await first;
    const command = thread.start(process.execPath, ["-e", 'require("node:fs").writeFileSync("began", String(Date.now()))'], options());
    const done = finished(command);
    const until = Date.now() + 400;
    while (Date.now() < until);
    await done;
    expect(Number(await readFile(join(dir, "began"), "utf8"))).toBeLessThan(until);
  });

  it("stops passing on output past the limit while the command runs on", async () => {
    const result = await finished(open(true).start("sh", ["-c", "head -c 3000000 /dev/zero; touch end"], options({ maxStdout: 10 })));
    expect(result.code).toBe(0);
    expect(result.out.length).toBeGreaterThanOrEqual(10);
    expect(result.out.length).toBeLessThan(1_000_000);
  });

  it("never starts a command that was killed while it waited", async () => {
    const thread = open(true);
    const first = Array.from({ length: 20 }, () => finished(thread.start("true", [], options())));
    const last = thread.start("touch", ["ran"], options());
    last.kill();
    expect(await finished(last)).toMatchObject({ code: null, signal: "SIGTERM" });
    await Promise.all(first);
    await expect(readFile(join(dir, "ran"))).rejects.toThrow();
  });

  it("runs each command exactly once when the thread is lost, and says which failed", async () => {
    const thread = open(true);
    const running = thread.start("sh", ["-c", "echo $$ > running; exec sleep 2"], options());
    const failed = finished(running);
    await pidIn("running");
    // None of these can have begun: this thread has not let go yet.
    const waiting = Array.from({ length: 5 }, (_, i) => finished(thread.start("sh", ["-c", `echo ${i} >> ran; echo ${i}`], options())));
    const viaExec = new Promise<string>((resolve) => thread.exec("echo", ["exec"], { cwd: dir, env: process.env, timeout: 5000 }, (_error, out) => resolve(out)));
    await thread.stop();
    expect((await failed).error?.message).toContain("stopped");
    const results = await Promise.all(waiting);
    expect(await viaExec).toBe("exec\n");
    const ran = (await readFile(join(dir, "ran"), "utf8")).trim().split("\n").sort();
    expect(new Set(ran).size).toBe(ran.length);
    results.forEach((result, i) => expect(result.error === undefined ? result.out : "failed").toMatch(new RegExp(`^(${i}\n|failed)$`)));
    // And the next ones still work.
    expect((await finished(thread.start("echo", ["after"], options()))).out).toBe("after\n");
  });

  it("holds the process open for a command, and no longer", async () => {
    const source = new URL("../dist/command-thread.js", import.meta.url).href;
    const script = `const { commands } = await import(${JSON.stringify(source)});
      commands.start("sh", ["-c", "sleep 0.2; echo done"], { cwd: "/", env: process.env }).on("stdout", (c) => process.stdout.write(c));`;
    const began = Date.now();
    const out = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ["--input-type=module", "-e", script], { timeout: 10_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    expect(out).toBe("done\n");
    expect(Date.now() - began).toBeLessThan(9000);
  });
});
