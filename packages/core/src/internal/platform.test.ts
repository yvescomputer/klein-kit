import { EventEmitter } from "node:events";
import { constants } from "node:fs";
import type { SpawnOptions } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  claudeBinaryFallbacks,
  codexBinaryFallbacks,
  cursorBinaryFallbacks,
  mergeEnvironment,
  opencodeAuthPath,
  pathsEqual,
  piAgentDirectory,
  type PlatformContext,
} from "./platform.js";
import {
  prepareSpawn,
  spawnAgentProcess,
  spawnPipedAgentProcess,
  terminateProcessTree,
  type ProcessRuntime,
  type TerminableProcess,
} from "./process.js";
import { resolveExecutable, which, type WhichRuntime } from "./which.js";

const windowsContext: PlatformContext = {
  platform: "win32",
  env: {
    USERPROFILE: "C:\\Users\\Ada",
    LOCALAPPDATA: "C:\\Users\\Ada\\AppData\\Local",
    APPDATA: "C:\\Users\\Ada\\AppData\\Roaming",
  },
  home: () => "C:\\fallback",
};

const windowsSpawnRuntime = { platform: "win32" as const, env: {} };

/** A child that stays alive unless the test resolves it. */
function fakeChild(pid: number | undefined): TerminableProcess & EventEmitter {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
}

/** Undo one cmd.exe caret pass, left to right, exactly as cmd does. */
function uncaret(value: string): string {
  return value.replace(/\^(.)/g, "$1");
}

/**
 * Split a command line the way the Windows CRT does, so a test can assert what
 * the spawned program's `argv` ends up being rather than pinning escaped bytes.
 */
function parseCrtArguments(commandLine: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let inQuotes = false;
  let index = 0;
  while (index < commandLine.length) {
    const char = commandLine[index];
    if (!inQuotes && (char === " " || char === "\t")) {
      if (started) args.push(current);
      current = "";
      started = false;
      index += 1;
      continue;
    }
    started = true;
    if (char === "\\") {
      let slashes = 0;
      while (commandLine[index] === "\\") {
        slashes += 1;
        index += 1;
      }
      if (commandLine[index] === '"') {
        current += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) current += '"';
        else inQuotes = !inQuotes;
        index += 1;
      } else {
        current += "\\".repeat(slashes);
      }
      continue;
    }
    if (char === '"') {
      inQuotes = !inQuotes;
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  if (started) args.push(current);
  return args;
}

describe("Windows executable discovery", () => {
  it("resolves PATHEXT entries in order and uses existence rather than X_OK", async () => {
    const checked: Array<{ path: string; mode: number | undefined }> = [];
    const runtime: WhichRuntime = {
      platform: "win32",
      env: { Path: "C:\\Tools;C:\\npm", PathExt: ".EXE;.CMD;.BAT;.PS1" },
      async access(path, mode) {
        checked.push({ path, mode });
        if (path.toLowerCase() !== "c:\\npm\\claude.cmd") throw new Error("ENOENT");
      },
    };

    await expect(which("claude", runtime)).resolves.toBe("C:\\npm\\claude.CMD");
    expect(checked.at(-1)?.mode).toBe(constants.F_OK);
    // PATH is walked before PATHEXT: C:\Tools is exhausted before C:\npm starts.
    expect(checked.map((entry) => entry.path)).toEqual([
      "C:\\Tools\\claude.EXE",
      "C:\\Tools\\claude.CMD",
      "C:\\Tools\\claude.BAT",
      "C:\\Tools\\claude.PS1",
      "C:\\npm\\claude.EXE",
      "C:\\npm\\claude.CMD",
    ]);
  });

  it("keeps POSIX discovery extension-free and checks execute permission", async () => {
    const checked: Array<{ path: string; mode: number | undefined }> = [];
    const runtime: WhichRuntime = {
      platform: "linux",
      env: { PATH: "/usr/local/bin:/usr/bin" },
      async access(path, mode) {
        checked.push({ path, mode });
        if (path !== "/usr/bin/codex") throw new Error("ENOENT");
      },
    };
    await expect(which("codex", runtime)).resolves.toBe("/usr/bin/codex");
    expect(checked).toEqual([
      { path: "/usr/local/bin/codex", mode: constants.X_OK },
      { path: "/usr/bin/codex", mode: constants.X_OK },
    ]);
  });

  it("prefers Cursor's native .exe over the .cmd and .ps1 shims beside it", async () => {
    const [agentFallback] = cursorBinaryFallbacks(windowsContext);
    expect(agentFallback).toBe("C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\agent");

    const runtime: WhichRuntime = {
      platform: "win32",
      env: { PATHEXT: ".COM;.EXE;.BAT;.CMD;.PS1" },
      // The installer drops all three next to each other.
      async access(path) {
        if (!/\.(exe|cmd|ps1)$/i.test(path)) throw new Error("ENOENT");
      },
    };
    await expect(resolveExecutable(agentFallback!, runtime))
      .resolves.toBe("C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\agent.EXE");
  });

  it("checks ~/.local/bin and BUN_INSTALL/bin as Claude and Codex binary fallbacks", () => {
    const posixContext: PlatformContext = {
      platform: "darwin",
      env: { HOME: "/Users/ada", BUN_INSTALL: "/opt/bun" },
      home: () => "/Users/fallback",
    };
    expect(claudeBinaryFallbacks(posixContext)).toEqual([
      "/Users/ada/.local/bin/claude",
      "/opt/bun/bin/claude",
    ]);
    expect(codexBinaryFallbacks(posixContext)).toEqual([
      "/Users/ada/.local/bin/codex",
      "/opt/bun/bin/codex",
    ]);
    expect(codexBinaryFallbacks(windowsContext)).toEqual([
      "C:\\Users\\Ada\\.local\\bin\\codex",
      "C:\\Users\\Ada\\.bun\\bin\\codex",
    ]);
  });
});

describe("Windows CLI spawning", () => {
  it("delivers the original argv to a %*-style shim after two cmd parses", () => {
    const binary = "C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\claude.cmd";
    const args = [
      "--model",
      "opus & sonnet",
      "--append-system-prompt",
      'say "hi" 100% of the time; then stop',
      "--mcp-config",
      JSON.stringify({ mcpServers: { fs: { command: "npx", args: ["-y", "a b"] } } }),
      "--add-dir",
      "C:\\Work Space\\repo\\",
    ];

    const plan = prepareSpawn(binary, args, { cwd: "C:\\Work Space" }, windowsSpawnRuntime);
    expect(plan.command).toBe("cmd.exe");
    expect(plan.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(plan.options).toMatchObject({ cwd: "C:\\Work Space", windowsVerbatimArguments: true });

    // cmd strips the quotes around everything after /c, runs one caret pass, and
    // invokes the shim; the shim forwards %* into a second cmd parse.
    const firstPass = uncaret(plan.args[3]!.slice(1, -1));
    expect(firstPass.startsWith(`${binary} `)).toBe(true);
    const forwarded = firstPass.slice(binary.length + 1);
    expect(parseCrtArguments(uncaret(forwarded))).toEqual(args);
  });

  it("never leaves a cmd metacharacter live in the command line", () => {
    const plan = prepareSpawn(
      "C:\\npm\\claude.cmd",
      ["--model", "x & taskkill /F /IM node.exe"],
      {},
      windowsSpawnRuntime,
    );
    // Every & is caret-escaped; none survives as a command separator.
    expect(plan.args[3]).not.toMatch(/(^|[^^])&/);
  });

  it("classifies the shim by win32 rules, whatever host the check runs on", () => {
    // PATHEXT hands back the extension in its own casing, and a version
    // directory puts a dot ahead of the real one.
    for (const binary of ["C:\\npm\\claude.CMD", "C:\\tools\\v1.2\\claude.cmd"]) {
      expect(prepareSpawn(binary, ["--print"], {}, windowsSpawnRuntime).command).toBe("cmd.exe");
    }
    expect(prepareSpawn("C:\\npm\\codex.exe", ["--print"], {}, windowsSpawnRuntime))
      .toMatchObject({ command: "C:\\npm\\codex.exe", args: ["--print"] });
  });

  it("refuses arguments cmd.exe cannot represent instead of truncating them", () => {
    expect(() => prepareSpawn(
      "C:\\npm\\claude.cmd",
      ["--append-system-prompt", "line one\nline two"],
      {},
      windowsSpawnRuntime,
    )).toThrow(/newline or NUL/);

    // POSIX carries them verbatim; the guard must not leak across platforms.
    expect(prepareSpawn(
      "/usr/local/bin/claude",
      ["--append-system-prompt", "line one\nline two"],
      {},
      { platform: "linux", env: {} },
    ).args).toEqual(["--append-system-prompt", "line one\nline two"]);
  });

  it("ignores a COMSPEC that verbatim argument joining would corrupt", () => {
    const spaced = prepareSpawn("C:\\npm\\claude.cmd", [], {}, {
      platform: "win32",
      env: { ComSpec: "C:\\Program Files\\alt\\cmd.exe" },
    });
    expect(spaced.command).toBe("cmd.exe");

    const usable = prepareSpawn("C:\\npm\\claude.cmd", [], {}, {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    expect(usable.command).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("uses PowerShell -File for ps1 launchers without constructing a shell command", () => {
    const plan = prepareSpawn(
      "C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\agent.ps1",
      ["--model", "model with spaces"],
      {},
      windowsSpawnRuntime,
    );
    expect(plan.command).toBe("powershell.exe");
    expect(plan.args).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\agent.ps1",
      "--model",
      "model with spaces",
    ]);
  });

  it("leaves POSIX commands and arguments untouched", () => {
    const options: SpawnOptions = { cwd: "/work space" };
    expect(prepareSpawn(
      "/usr/local/bin/claude",
      ["--model", "name & literal"],
      options,
      { platform: "linux", env: {} },
    )).toEqual({
      command: "/usr/local/bin/claude",
      args: ["--model", "name & literal"],
      options,
    });
  });
});

describe("process-tree termination", () => {
  function windowsRuntime(calls: Array<{ command: string; args: string[] }>): ProcessRuntime {
    return {
      platform: "win32",
      env: {},
      spawn(command, args, options) {
        calls.push({ command, args });
        const killer = Object.assign(new EventEmitter(), { options });
        queueMicrotask(() => killer.emit("close", 0, null));
        return killer as never;
      },
      kill() {
        throw new Error("POSIX kill must not run on Windows");
      },
    };
  }

  it("spawns taskkill with an argv array and no interpolating shell", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    await terminateProcessTree(fakeChild(4242), { graceMs: 0, killGraceMs: 0 }, windowsRuntime(calls));
    expect(calls).toEqual([{ command: "taskkill", args: ["/pid", "4242", "/T", "/F"] }]);
  });

  it("lets a Windows CLI exit on its own before resorting to taskkill /F", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const child = fakeChild(4242);
    queueMicrotask(() => child.emit("exit"));
    await terminateProcessTree(child, { graceMs: 5_000 }, windowsRuntime(calls));
    expect(calls).toEqual([]);
  });

  it("escalates a POSIX process group from SIGTERM to SIGKILL", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const child = fakeChild(777);
    await terminateProcessTree(child, { graceMs: 0, killGraceMs: 0 }, {
      platform: "linux",
      env: {},
      spawn() {
        throw new Error("POSIX termination must not spawn a helper");
      },
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
    });
    // Negative pid: the whole group the detached CLI leads, not just the leader.
    expect(signals).toEqual([
      { pid: -777, signal: "SIGTERM" },
      { pid: -777, signal: "SIGKILL" },
    ]);
  });

  it("falls back to the direct child when it never became a group leader", async () => {
    const signalled: Array<NodeJS.Signals | number | undefined> = [];
    const child = Object.assign(fakeChild(778), {
      kill: (signal?: NodeJS.Signals | number) => {
        signalled.push(signal);
        return true;
      },
    });
    await terminateProcessTree(child, { graceMs: 0, killGraceMs: 0 }, {
      platform: "linux",
      env: {},
      spawn() {
        throw new Error("unused");
      },
      kill() {
        throw new Error("ESRCH");
      },
    });
    expect(signalled).toEqual(["SIGTERM", "SIGKILL"]);
  });

  function posixRuntime(
    signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }>,
    groupAlive: () => boolean,
  ): ProcessRuntime {
    return {
      platform: "linux",
      env: {},
      spawn() {
        throw new Error("POSIX termination must not spawn a helper");
      },
      kill(pid, signal) {
        if (signal === 0) {
          if (!groupAlive()) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          return;
        }
        signals.push({ pid, signal });
      },
    };
  }

  it("kills descendants that outlive a leader which honored SIGTERM", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const child = fakeChild(779);
    child.kill = () => true;
    const runtime = posixRuntime(signals, () => true);
    const original = runtime.kill.bind(runtime);
    runtime.kill = (pid, signal) => {
      original(pid, signal);
      if (signal === "SIGTERM") queueMicrotask(() => child.emit("exit"));
    };
    await terminateProcessTree(child, { graceMs: 30, killGraceMs: 0 }, runtime);
    expect(signals).toEqual([
      { pid: -779, signal: "SIGTERM" },
      { pid: -779, signal: "SIGKILL" },
    ]);
  });

  it("stops at SIGTERM when the leader and its whole group exit in time", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const child = fakeChild(780);
    let alive = true;
    const runtime = posixRuntime(signals, () => alive);
    const original = runtime.kill.bind(runtime);
    runtime.kill = (pid, signal) => {
      original(pid, signal);
      if (signal === "SIGTERM") {
        queueMicrotask(() => child.emit("exit"));
        setTimeout(() => { alive = false; }, 10);
      }
    };
    await terminateProcessTree(child, { graceMs: 1_000, killGraceMs: 0 }, runtime);
    expect(signals).toEqual([{ pid: -780, signal: "SIGTERM" }]);
  });

  it("sweeps a group left behind by a leader that already exited", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const exited = Object.assign(fakeChild(781), { exitCode: 1 });
    await terminateProcessTree(exited, { graceMs: 0 }, posixRuntime(signals, () => true));
    expect(signals).toEqual([
      { pid: -781, signal: "SIGTERM" },
      { pid: -781, signal: "SIGKILL" },
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "kills a real detached process group and resolves only after the leader exited",
    async () => {
      // The shell and both sleeps ignore SIGTERM, so only the group SIGKILL ends them.
      const child = spawnAgentProcess(
        "sh",
        ["-c", "trap '' TERM; sleep 30 & sleep 30 & wait"],
        { stdio: "ignore" },
      );
      const pid = child.pid as number;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(() => process.kill(-pid, 0)).not.toThrow();
      await terminateProcessTree(child, { graceMs: 100, killGraceMs: 2_000 });
      expect(child.signalCode ?? child.exitCode).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(() => process.kill(-pid, 0)).toThrow();
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not leave a SIGTERM-immune grandchild behind when the leader exits",
    async () => {
      const child = spawnAgentProcess(
        "sh",
        ["-c", "(trap '' TERM; sleep 30) & wait"],
        { stdio: "ignore" },
      );
      const pid = child.pid as number;
      await new Promise((resolve) => setTimeout(resolve, 100));
      await terminateProcessTree(child, { graceMs: 200, killGraceMs: 2_000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(() => process.kill(-pid, 0)).toThrow();
    },
  );

  it.skipIf(process.platform === "win32")(
    "survives writing to an agent that has stopped reading",
    async () => {
      // Closing its stdin stands in for a CLI dying with a write on the way.
      const child = spawnPipedAgentProcess("sh", ["-c", "exec 0<&-; sleep 30"], {});
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(child.stdin.writable).toBe(true);
      child.stdin.write("{\"type\":\"user\"}\n");
      // Unheard, the EPIPE would surface as an uncaught error and fail the run.
      await new Promise((resolve) => setTimeout(resolve, 100));
      await terminateProcessTree(child, { graceMs: 100, killGraceMs: 2_000 });
    },
  );

  it("does nothing when the child has already exited", async () => {
    const exited = Object.assign(fakeChild(9), { exitCode: 0 });
    await terminateProcessTree(exited, {}, {
      platform: "win32",
      env: {},
      spawn() {
        throw new Error("must not spawn taskkill for a dead process");
      },
      kill() {
        throw new Error("must not signal a dead process");
      },
    });
  });
});

describe("provider storage paths", () => {
  it("follows OpenCode's xdg-basedir resolution, which has no Windows branch", () => {
    // Verified against the shipped binary: data = join(XDG_DATA_HOME ??
    // ~/.local/share, "opencode"), identical on every platform.
    expect(opencodeAuthPath(windowsContext))
      .toBe("C:\\Users\\Ada\\.local\\share\\opencode\\auth.json");
    expect(opencodeAuthPath({
      ...windowsContext,
      env: { ...windowsContext.env, XDG_DATA_HOME: "D:\\xdg-data" },
    })).toBe("D:\\xdg-data\\opencode\\auth.json");
    expect(opencodeAuthPath({
      platform: "linux",
      env: { HOME: "/home/ada" },
      home: () => "/home/ada",
    })).toBe("/home/ada/.local/share/opencode/auth.json");
  });

  it("resolves Pi's agent directory and tilde-expands its override like Pi does", () => {
    expect(piAgentDirectory(windowsContext)).toBe("C:\\Users\\Ada\\.pi\\agent");
    expect(piAgentDirectory({
      ...windowsContext,
      env: { ...windowsContext.env, PI_CODING_AGENT_DIR: "D:\\pi-state" },
    })).toBe("D:\\pi-state");
    expect(piAgentDirectory({
      ...windowsContext,
      env: { ...windowsContext.env, PI_CODING_AGENT_DIR: "~/pi-state" },
    })).toBe("C:\\Users\\Ada\\pi-state");
  });

  it("points Cursor's fallbacks at the directory its Windows installer uses", () => {
    expect(cursorBinaryFallbacks(windowsContext)).toEqual([
      "C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\agent",
      "C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\cursor-agent",
    ]);
    expect(cursorBinaryFallbacks({
      platform: "darwin",
      env: { HOME: "/Users/ada" },
      home: () => "/Users/ada",
    })).toEqual(["/Users/ada/.local/bin/agent", "/Users/ada/.local/bin/cursor-agent"]);
  });
});

describe("environment merging", () => {
  it("replaces a differently-cased inherited variable on Windows", () => {
    const merged = mergeEnvironment(
      [{ Path: "C:\\Windows", ComSpec: "cmd.exe" }, { PATH: "C:\\Tools" }],
      "win32",
    );
    // One spelling only: libuv would otherwise hand the child both entries.
    expect(merged).toEqual({ ComSpec: "cmd.exe", PATH: "C:\\Tools" });
  });

  it("stays a plain last-wins spread on POSIX, where case is significant", () => {
    expect(mergeEnvironment([{ PATH: "/usr/bin", Path: "decoy" }, { PATH: "/opt/bin" }], "linux"))
      .toEqual({ PATH: "/opt/bin", Path: "decoy" });
    expect(mergeEnvironment([{ HOME: "/home/ada" }, undefined], "linux"))
      .toEqual({ HOME: "/home/ada" });
  });
});

describe("path comparison", () => {
  it("ignores case and separator style on Windows only", () => {
    expect(pathsEqual("C:\\Work\\repo", "c:/work/repo", "win32")).toBe(true);
    expect(pathsEqual("C:\\Work\\.\\repo", "C:\\Work\\repo", "win32")).toBe(true);
    expect(pathsEqual("C:\\Work\\repo", "C:\\Work\\other", "win32")).toBe(false);
    expect(pathsEqual("/work/Repo", "/work/repo", "linux")).toBe(false);
    expect(pathsEqual("/work/./repo", "/work/repo", "linux")).toBe(true);
  });
});
