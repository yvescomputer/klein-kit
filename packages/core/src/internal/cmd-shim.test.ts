import { describe, expect, it } from "vitest";
import { resolveCmdShim } from "./cmd-shim.js";
import type { ShimFiles } from "./cmd-shim.js";
import { prepareSpawn } from "./process.js";

/** The shim npm writes today: locate node beside the shim, else fall back to PATH. */
const MODERN_SHIM = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\..\pkg\bin.js" %*
`;

/** The older inline form, still found in the wild. */
const LEGACY_SHIM = String.raw`@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\..\pkg\cli.js" %*
) ELSE (
  @SETLOCAL
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\..\pkg\cli.js" %*
)
`;

function files(contents: Record<string, string>, present: string[] = []): ShimFiles {
  const existing = new Set([...Object.keys(contents), ...present].map((p) => p.toLowerCase()));
  return {
    readText: (path) => contents[path],
    isFile: (path) => existing.has(path.toLowerCase()),
  };
}

describe("resolveCmdShim", () => {
  it("resolves the modern npm shim to the node binary beside it", () => {
    const target = resolveCmdShim(String.raw`C:\tools\node_modules\.bin\claude.cmd`, files(
      { [String.raw`C:\tools\node_modules\.bin\claude.cmd`]: MODERN_SHIM },
      [
        String.raw`C:\tools\node_modules\.bin\node.exe`,
        String.raw`C:\tools\node_modules\pkg\bin.js`,
      ],
    ));

    expect(target).toEqual({
      command: String.raw`C:\tools\node_modules\.bin\node.exe`,
      args: [String.raw`C:\tools\node_modules\pkg\bin.js`],
    });
  });

  it("falls back to a PATH-resolved interpreter when none sits beside the shim", () => {
    const target = resolveCmdShim(String.raw`C:\tools\.bin\claude.cmd`, files(
      { [String.raw`C:\tools\.bin\claude.cmd`]: MODERN_SHIM },
      [String.raw`C:\tools\pkg\bin.js`],
    ));

    expect(target).toEqual({
      command: "node",
      args: [String.raw`C:\tools\pkg\bin.js`],
    });
  });

  it("resolves the legacy inline shim form", () => {
    const target = resolveCmdShim(String.raw`C:\bin\codex.cmd`, files(
      { [String.raw`C:\bin\codex.cmd`]: LEGACY_SHIM },
      [String.raw`C:\bin\node.exe`, String.raw`C:\pkg\cli.js`],
    ));

    expect(target).toEqual({
      command: String.raw`C:\bin\node.exe`,
      args: [String.raw`C:\pkg\cli.js`],
    });
  });

  it("declines shims it cannot fully model, so the caller keeps using cmd.exe", () => {
    const cases: Record<string, string> = {
      "hand-written batch without %*": '@echo off\nnode "C:\\pkg\\cli.js" %1\n',
      "environment change that bypassing would lose":
        MODERN_SHIM.replace("SET PATHEXT=", "SET NODE_OPTIONS=--trace-warnings\r\nSET PATHEXT="),
      "branches disagreeing on the script":
        LEGACY_SHIM.replace(String.raw`node  "%~dp0\..\pkg\cli.js" %*`, String.raw`node  "%~dp0\..\pkg\other.js" %*`),
      "unreadable file": "",
    };

    for (const [reason, text] of Object.entries(cases)) {
      const shim = String.raw`C:\bin\tool.cmd`;
      const target = resolveCmdShim(shim, files(
        text ? { [shim]: text } : {},
        [String.raw`C:\bin\node.exe`, String.raw`C:\pkg\cli.js`, String.raw`C:\pkg\other.js`],
      ));
      expect(target, reason).toBeUndefined();
    }
  });

  it("declines when the script the shim names is missing", () => {
    const target = resolveCmdShim(String.raw`C:\bin\tool.cmd`, files(
      { [String.raw`C:\bin\tool.cmd`]: LEGACY_SHIM },
      [String.raw`C:\bin\node.exe`],
    ));
    expect(target).toBeUndefined();
  });
});

describe("prepareSpawn shim bypass", () => {
  const shimPath = String.raw`C:\tools\node_modules\.bin\claude.cmd`;
  const windows = {
    platform: "win32" as const,
    env: { COMSPEC: String.raw`C:\Windows\System32\cmd.exe` },
    readText: (path: string) => (path === shimPath ? MODERN_SHIM : undefined),
    isFile: (path: string) =>
      [
        String.raw`C:\tools\node_modules\.bin\node.exe`,
        String.raw`C:\tools\node_modules\pkg\bin.js`,
      ].includes(path),
  };

  it("spawns the interpreter directly, passing multi-line arguments through untouched", () => {
    const systemPrompt = "You are precise.\nAlways cite files.\n";
    const plan = prepareSpawn(shimPath, ["--append-system-prompt", systemPrompt], {}, windows);

    expect(plan.command).toBe(String.raw`C:\tools\node_modules\.bin\node.exe`);
    expect(plan.args).toEqual([
      String.raw`C:\tools\node_modules\pkg\bin.js`,
      "--append-system-prompt",
      systemPrompt,
    ]);
    // Bypassing cmd.exe means no shell and no escaping.
    expect(plan.options.shell).toBeFalsy();
    expect(plan.options.windowsVerbatimArguments).toBeFalsy();
  });

  it("still routes an unmodellable shim through cmd.exe and rejects newlines there", () => {
    const opaque = { ...windows, readText: () => "@echo off\r\nnode C:\\pkg\\cli.js %1\r\n" };
    const plan = prepareSpawn(shimPath, ["--flag", "value"], {}, opaque);
    expect(plan.command).toBe(String.raw`C:\Windows\System32\cmd.exe`);

    expect(() => prepareSpawn(shimPath, ["--prompt", "line one\nline two"], {}, opaque)).toThrow(
      /newline/i,
    );
  });

  it("leaves POSIX spawning untouched", () => {
    const plan = prepareSpawn("/usr/local/bin/claude", ["--prompt", "line one\nline two"], {}, {
      platform: "darwin",
      env: {},
    });
    expect(plan).toMatchObject({
      command: "/usr/local/bin/claude",
      args: ["--prompt", "line one\nline two"],
    });
  });
});
