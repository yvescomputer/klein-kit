import { EventEmitter } from "node:events";
import { constants } from "node:fs";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  cursorBinaryFallbacks,
  opencodeAuthPath,
  piAgentDirectory,
  type PlatformContext,
} from "./platform.js";
import { prepareSpawn, terminateProcessTree, type ProcessRuntime } from "./process.js";
import { which, type WhichRuntime } from "./which.js";

const windowsContext: PlatformContext = {
  platform: "win32",
  env: {
    USERPROFILE: "C:\\Users\\Ada",
    LOCALAPPDATA: "C:\\Users\\Ada\\AppData\\Local",
    APPDATA: "C:\\Users\\Ada\\AppData\\Roaming",
  },
  home: () => "C:\\fallback",
};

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
    expect(checked.map((entry) => entry.path)).toContain("C:\\npm\\claude.CMD");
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
    expect(checked.at(-1)?.mode).toBe(constants.X_OK);
  });
});

describe("Windows CLI spawning", () => {
  it("routes cmd shims through cmd.exe with escaped user-controlled arguments", () => {
    const plan = prepareSpawn(
      "C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\claude.cmd",
      ["--model", "name & taskkill /F", "--mcp-config", '{"command":"say \\\"hi\\\""}'],
      { cwd: "C:\\Work Space" },
      { platform: "win32", env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" } },
    );

    expect(plan.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(plan.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(plan.options).toMatchObject({ cwd: "C:\\Work Space", windowsVerbatimArguments: true });
    expect(plan.args[3]).toContain("^^^&");
    expect(plan.args[3]).not.toContain(" name & taskkill");
  });

  it("uses PowerShell -File for ps1 launchers without constructing a shell command", () => {
    const plan = prepareSpawn(
      "C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\agent.ps1",
      ["--model", "model with spaces"],
      {},
      { platform: "win32", env: {} },
    );
    expect(plan.command).toBe("powershell.exe");
    expect(plan.args).toEqual(expect.arrayContaining([
      "-File",
      "C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\agent.ps1",
      "--model",
      "model with spaces",
    ]));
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

describe("Windows process-tree termination", () => {
  it("spawns taskkill with an argv array and no interpolating shell", async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      kill: () => true,
    }) as unknown as ChildProcess;
    const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
    const runtime: ProcessRuntime = {
      platform: "win32",
      env: {},
      spawn(command, args, options) {
        calls.push({ command, args, options });
        const killer = new EventEmitter();
        queueMicrotask(() => killer.emit("close", 0, null));
        return killer as ChildProcess;
      },
      kill() {
        throw new Error("POSIX kill must not run on Windows");
      },
    };

    await terminateProcessTree(child, {}, runtime);
    expect(calls).toEqual([{
      command: "taskkill",
      args: ["/pid", "4242", "/T", "/F"],
      options: { stdio: "ignore", windowsHide: true },
    }]);
  });
});

describe("Windows provider storage paths", () => {
  it("uses LOCALAPPDATA for OpenCode auth and Cursor's native launchers", () => {
    expect(opencodeAuthPath(windowsContext))
      .toBe("C:\\Users\\Ada\\AppData\\Local\\opencode\\auth.json");
    expect(cursorBinaryFallbacks(windowsContext)).toEqual([
      "C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\agent.ps1",
      "C:\\Users\\Ada\\AppData\\Local\\cursor-agent\\cursor-agent.ps1",
    ]);
  });

  it("uses USERPROFILE for Pi and honors explicit XDG/provider overrides", () => {
    expect(piAgentDirectory(windowsContext)).toBe("C:\\Users\\Ada\\.pi\\agent");
    expect(opencodeAuthPath({
      ...windowsContext,
      env: { ...windowsContext.env, XDG_DATA_HOME: "D:\\xdg-data" },
    })).toBe("D:\\xdg-data\\opencode\\auth.json");
    expect(piAgentDirectory({
      ...windowsContext,
      env: { ...windowsContext.env, PI_CODING_AGENT_DIR: "D:\\pi-state" },
    })).toBe("D:\\pi-state");
  });
});
