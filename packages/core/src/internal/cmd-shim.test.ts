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

/**
 * Fixtures below are byte-for-byte what `cmd-shim` writes for the corresponding
 * shebang; they were regenerated from the package rather than hand-written.
 */
describe("resolveCmdShim against generated cmd-shim output", () => {
  it("keeps interpreter flags the shebang asked for, ahead of the script", () => {
    // Written for `#!/usr/bin/env node --harmony --max-old-space-size=4096`.
    const shim = MODERN_SHIM.replace(
      String.raw`"%_prog%"  "%dp0%\..\pkg\bin.js"`,
      String.raw`"%_prog%" --harmony --max-old-space-size=4096 "%dp0%\..\pkg\bin.js"`,
    );
    const target = resolveCmdShim(String.raw`C:\bin\.bin\tool.cmd`, files(
      { [String.raw`C:\bin\.bin\tool.cmd`]: shim },
      [String.raw`C:\bin\.bin\node.exe`, String.raw`C:\bin\pkg\bin.js`],
    ));

    expect(target).toEqual({
      command: String.raw`C:\bin\.bin\node.exe`,
      args: ["--harmony", "--max-old-space-size=4096", String.raw`C:\bin\pkg\bin.js`],
    });
  });

  it("runs a no-shebang shim's target directly, with no script argument", () => {
    // cmd-shim emits this when the bin is a compiled executable, not a script.
    const shim = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\..\pkg\tool.exe"   %*
`;
    const target = resolveCmdShim(String.raw`C:\bin\.bin\tool.cmd`, files(
      { [String.raw`C:\bin\.bin\tool.cmd`]: shim },
      [String.raw`C:\bin\pkg\tool.exe`],
    ));

    expect(target).toEqual({ command: String.raw`C:\bin\pkg\tool.exe`, args: [] });
  });

  it("declines the env-var shebang form, whose SET lines bypassing would drop", () => {
    // Written for `#!/usr/bin/env FOO=bar BAZ=qux node`.
    const shim = MODERN_SHIM.replace(
      "CALL :find_dp0\n",
      "CALL :find_dp0\n@SET FOO=bar\n@SET BAZ=qux\n",
    );
    expect(shim).toContain("@SET FOO=bar");
    expect(resolveCmdShim(String.raw`C:\bin\.bin\tool.cmd`, files(
      { [String.raw`C:\bin\.bin\tool.cmd`]: shim },
      [String.raw`C:\bin\.bin\node.exe`, String.raw`C:\bin\pkg\bin.js`],
    ))).toBeUndefined();
  });

  it("reads the newer template that moves the PATHEXT edit onto the run line", () => {
    // cmd-shim main emits `... & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%" ...`.
    const shim = MODERN_SHIM
      .replace("  SET PATHEXT=%PATHEXT:;.JS;=;%\n", "")
      .replace(
        String.raw`title %COMSPEC% & "%_prog%"`,
        String.raw`title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"`,
      );
    const target = resolveCmdShim(String.raw`C:\bin\.bin\tool.cmd`, files(
      { [String.raw`C:\bin\.bin\tool.cmd`]: shim },
      [String.raw`C:\bin\.bin\node.exe`, String.raw`C:\bin\pkg\bin.js`],
    ));

    expect(target).toEqual({
      command: String.raw`C:\bin\.bin\node.exe`,
      args: [String.raw`C:\bin\pkg\bin.js`],
    });
  });

  it("declines a wrapper that does work beyond locating the interpreter", () => {
    // Bypassing would silently skip the setup call.
    const shim = MODERN_SHIM.replace("CALL :find_dp0\n", "CALL :find_dp0\ncall setup.cmd\n");
    expect(resolveCmdShim(String.raw`C:\bin\.bin\tool.cmd`, files(
      { [String.raw`C:\bin\.bin\tool.cmd`]: shim },
      [String.raw`C:\bin\.bin\node.exe`, String.raw`C:\bin\pkg\bin.js`],
    ))).toBeUndefined();
  });

  it("declines interpreter indirection through a variable it cannot resolve", () => {
    // The npm_config_prefix / NODE_EXE family: guessing here would be wrong.
    const shim = String.raw`@ECHO off
"%NODE_EXE%" "%~dp0\..\pkg\cli.js" %*
`;
    expect(resolveCmdShim(String.raw`C:\bin\.bin\tool.cmd`, files(
      { [String.raw`C:\bin\.bin\tool.cmd`]: shim },
      [String.raw`C:\bin\pkg\cli.js`],
    ))).toBeUndefined();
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
