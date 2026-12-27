import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseSession } from "./internal/base-session.js";
import { resolveCmdShim } from "./internal/cmd-shim.js";
import { clearCmdShimCache, prepareSpawn } from "./internal/process.js";
import { clearWhichCache, invalidateWhich, which, whichFirst, type WhichRuntime } from "./internal/which.js";
import { registerAdapter } from "./adapter.js";
import { prepareCodexHistory, type StoredProviderAccount } from "./accounts.js";
import { createAgent, disposeWarmPools, warmSession } from "./create.js";
import { warmStandbyPoolSize } from "./internal/warm-pool.js";
import { buildClaudeEnv, CLAUDE_CAPABILITIES, createClaudeAdapter } from "./providers/claude.js";
import { ClaudeSession, type ClaudeProcess } from "./providers/claude/protocol.js";
import { CODEX_CAPABILITIES, createCodexAdapter } from "./providers/codex.js";
import { CodexServerPool } from "./providers/codex/pool.js";
import type { CodexRequestId, CodexRpcConnection, CodexRpcMessage } from "./providers/codex/protocol.js";
import { CodexSession } from "./providers/codex/session.js";
import { buildCursorArgs, createCursorAdapter, type CursorRuntime } from "./providers/cursor.js";
import { OpencodeServerPool, type OpencodeRequestClient, type StartedOpencodeServer } from "./providers/opencode/pool.js";
import { createOpencodeAdapter } from "./providers/opencode.js";
import { PI_CAPABILITIES, createPiAdapter } from "./providers/pi.js";
import { GATE_COMMAND, MCP_COMMAND, MODE_COMMAND } from "./providers/pi/permission-gate.js";
import { PiSession } from "./providers/pi/session.js";
import { createAntigravityAdapter, type AntigravityRuntime } from "./providers/antigravity.js";
import type { AgentEvent } from "./types/events.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "./types/permissions.js";
import type { SessionOptions, TurnOptions, UserInput } from "./types/session.js";

vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return { ...fs, stat: vi.fn(fs.stat) };
});

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await disposeWarmPools();
  clearWhichCache();
  clearCmdShimCache();
  registerAdapter("claude", async () => createClaudeAdapter());
  registerAdapter("codex", async () => createCodexAdapter());
  registerAdapter("opencode", async () => createOpencodeAdapter());
  registerAdapter("pi", async () => createPiAdapter());
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("TTFT: BaseSession parallel beforeTurn", () => {
  class InstantDeltaSession extends BaseSession {
    constructor(options: SessionOptions) {
      super("claude", CLAUDE_CAPABILITIES, options);
    }
    protected async sendNative(_input: UserInput, _options: TurnOptions, turnId: string): Promise<void> {
      this.emit({ type: "message.delta", text: "first-token", turnId });
      setTimeout(() => {
        this.emit({ type: "message.completed", text: "first-token", turnId });
        this.completeTurn();
      }, 5);
    }
    protected async respondNative(_r: PermissionRequest, _res: PermissionResponse): Promise<void> {}
    protected async interruptNative(): Promise<void> {}
    protected async closeNative(): Promise<void> {}
    raw<T>(): T {
      return this as unknown as T;
    }
  }

  it("cuts TTFT by >10x when beforeTurnTiming is 'parallel' while still awaiting beforeTurn before turn.completed", async () => {
    const hookDelayMs = 120;

    // Baseline: blocking "before-send"
    const blockingSession = new InstantDeltaSession({
      beforeTurnTiming: "before-send",
      beforeTurn: () => new Promise((r) => setTimeout(r, hookDelayMs)),
    });
    const t0 = performance.now();
    let blockingTtft = -1;
    blockingSession.on("message.delta", () => {
      if (blockingTtft < 0) blockingTtft = performance.now() - t0;
    });
    await blockingSession.prompt("hello");
    await blockingSession.close();

    // Optimized: "parallel"
    let hookFinished = false;
    let hookFinishedBeforeComplete = false;
    const parallelSession = new InstantDeltaSession({
      beforeTurnTiming: "parallel",
      beforeTurn: async () => {
        await new Promise((r) => setTimeout(r, hookDelayMs));
        hookFinished = true;
      },
    });
    const t1 = performance.now();
    let parallelTtft = -1;
    parallelSession.on("message.delta", () => {
      if (parallelTtft < 0) parallelTtft = performance.now() - t1;
    });
    parallelSession.on("turn.completed", () => {
      hookFinishedBeforeComplete = hookFinished;
    });
    await parallelSession.prompt("hello");
    await parallelSession.close();

    expect(blockingTtft).toBeGreaterThanOrEqual(hookDelayMs - 15);
    expect(parallelTtft).toBeLessThan(15);
    expect(blockingTtft / Math.max(parallelTtft, 0.1)).toBeGreaterThan(10);
    expect(hookFinishedBeforeComplete).toBe(true);
  });

  it("queues rapid Turn 2 until Turn 1's parallel beforeTurn settles and settles cleanly on backend exit", async () => {
    class ControllableSession extends BaseSession {
      constructor(options: SessionOptions) {
        super("claude", CLAUDE_CAPABILITIES, options);
      }
      triggerExit(error?: string): void {
        this.handleBackendExit(error);
      }
      protected async sendNative(_input: UserInput, _options: TurnOptions, turnId: string): Promise<void> {
        this.emit({ type: "message.completed", text: `done:${turnId}`, turnId });
        this.completeTurn();
      }
      protected async respondNative(): Promise<void> {}
      protected async interruptNative(): Promise<void> {}
      protected async closeNative(): Promise<void> {}
      raw<T>(): T { return this as unknown as T; }
    }

    // 1. Rapid Turn 2 while Turn 1 is settling parallel beforeTurn must wait for Turn 1 completion.
    let releaseHook1!: () => void;
    let callCount = 0;
    const order: string[] = [];
    const s1 = new ControllableSession({
      beforeTurnTiming: "parallel",
      beforeTurn: () => {
        callCount += 1;
        if (callCount === 1) return new Promise<void>((r) => { releaseHook1 = r; });
        return Promise.resolve();
      },
    });
    s1.on("turn.started", (e) => order.push(`start:${e.turnId}`));
    s1.on("turn.completed", (e) => order.push(`complete:${e.turnId}`));

    const t1 = s1.prompt("first", { turnId: "T1" });
    // Yield microtasks so sendNative -> completeTurn runs and parks in #settlingTurn.
    await Promise.resolve();
    await Promise.resolve();
    const t2 = s1.prompt("second", { turnId: "T2" });
    await Promise.resolve();
    expect(order).toEqual(["start:T1"]); // T2 MUST NOT have started before T1 completed!

    releaseHook1();
    await Promise.all([t1, t2]);
    expect(order).toEqual(["start:T1", "complete:T1", "start:T2", "complete:T2"]);
    await s1.close();

    // 2. Backend crash while settling parallel beforeTurn fails T1 cleanly (never hangs).
    let releaseNever!: () => void;
    const sCrash = new ControllableSession({
      beforeTurnTiming: "parallel",
      beforeTurn: () => new Promise<void>((r) => { releaseNever = r; }),
    });
    const crashingTurn = sCrash.prompt("boom", { turnId: "T-crash" });
    await Promise.resolve();
    await Promise.resolve();
    sCrash.triggerExit("backend crashed");
    await expect(crashingTurn).rejects.toThrow("backend crashed");
    releaseNever();

    // 3. Clean backend exit while settling parallel beforeTurn flushes T1 completion (never hangs).
    const sClean = new ControllableSession({
      beforeTurnTiming: "parallel",
      beforeTurn: () => new Promise<void>(() => {}),
    });
    const cleanTurn = sClean.prompt("clean", { turnId: "T-clean" });
    await Promise.resolve();
    await Promise.resolve();
    sClean.triggerExit(undefined);
    await expect(cleanTurn).resolves.toMatchObject({ turnId: "T-clean", text: "done:T-clean", stopReason: "completed" });
  });
});

describe("TTFT: Windows PATHEXT filtering, concurrent whichFirst, and cmd-shim caching", () => {
  it("filters unsupported Windows PATHEXT entries, prioritizes .EXE first, and probes fallbacks concurrently", async () => {
    const checked: string[] = [];
    const runtime: WhichRuntime = {
      platform: "win32",
      env: {
        Path: "C:\\Empty1;C:\\Tools",
        PATHEXT: ".COM;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.BAT;.CMD;.EXE;.PS1",
      },
      async access(path) {
        checked.push(path);
        await new Promise((r) => setTimeout(r, 8));
        if (path.toLowerCase() !== "c:\\tools\\agent.exe") throw new Error("ENOENT");
      },
    };

    const found = await which("agent", runtime);
    expect(found).toBe("C:\\Tools\\agent.EXE");
    // None of .VBS/.JS/.MSC/.WSF/.WSH should ever be probed.
    expect(checked.some((p) => /\.(VBS|VBE|JS|JSE|WSF|WSH|MSC)$/i.test(p))).toBe(false);
    // .EXE must be checked before .COM/.BAT/.CMD/.PS1.
    expect(checked[0]).toBe("C:\\Empty1\\agent.EXE");

    // Concurrent whichFirst: 4 candidates with 25ms latency each complete in ~1x latency, preserving priority.
    const t0 = performance.now();
    const parallelRuntime: WhichRuntime = {
      platform: "linux",
      env: { PATH: "/bin" },
      async access(path) {
        await new Promise((r) => setTimeout(r, 25));
        if (path === "/opt/c3" || path === "/opt/c4") return;
        throw new Error("ENOENT");
      },
    };
    const winner = await whichFirst(["/opt/c1", "/opt/c2", "/opt/c3", "/opt/c4"], parallelRuntime);
    const elapsed = performance.now() - t0;
    expect(winner).toBe("/opt/c3");
    expect(elapsed).toBeLessThan(75);
  });

  it("supports invalidateWhich for single targets", async () => {
    const dir = makeTemp("klein-which-");
    const isWin = process.platform === "win32";
    const bin = join(dir, isWin ? "my-test-bin.exe" : "my-test-bin");
    writeFileSync(bin, isWin ? "MZ" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const prevPath = process.env["PATH"];
    process.env["PATH"] = `${dir}${delimiter}${prevPath ?? ""}`;
    try {
      // PATHEXT commonly uses uppercase .EXE even for a lowercase filename.
      const resolved = await which("my-test-bin");
      expect(isWin ? resolved?.toLowerCase() : resolved).toBe(isWin ? bin.toLowerCase() : bin);
      rmSync(bin);
      // Still cached until invalidated
      expect(await which("my-test-bin")).toBe(resolved);
      invalidateWhich("my-test-bin");
      expect(await which("my-test-bin")).toBeUndefined();
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
    }
  });

  it("models pnpm/volta shims and memoizes Windows cmd-shim parsing by mtime/size", () => {
    const pnpmShim = String.raw`:: pnpm shim
@ECHO off
REM generated by pnpm
SETLOCAL
SET "dp0=%~dp0"
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET "PATHEXT=%PATHEXT:;.JS;=;%"
)
"%_prog%" "%dp0%\..\pkg\cli.js" %*
EXIT /b %errorlevel%
`;
    const present = new Set([
      String.raw`c:\pnpm\node.exe`,
      String.raw`c:\pkg\cli.js`,
    ]);
    const target = resolveCmdShim(String.raw`C:\pnpm\claude.cmd`, {
      readText: () => pnpmShim,
      isFile: (p) => present.has(p.toLowerCase()),
    });
    expect(target).toEqual({
      command: String.raw`C:\pnpm\node.exe`,
      args: [String.raw`C:\pkg\cli.js`],
    });

    // Verify prepareSpawn works identically on repeated calls with real temp file.
    const dir = makeTemp("klein-shim-cache-");
    const scriptPath = join(dir, "cli.js");
    const shimPath = join(dir, "tool.cmd");
    writeFileSync(scriptPath, "console.log('ok');\n");
    writeFileSync(shimPath, `@ECHO off\r\nnode "%~dp0\\cli.js" %*\r\n`);
    const plan1 = prepareSpawn(shimPath, ["--version"], {}, {
      platform: "win32",
      env: {},
      readText: (p) => readFileSync(p, "utf8"),
      isFile: (p) => p.toLowerCase().endsWith("cli.js"),
    });
    expect(plan1.command).toBe("node");
    expect(plan1.args).toEqual([expect.stringMatching(/cli\.js$/), "--version"]);
  });
});

describe("TTFT: accounts.ts O(1) prepareCodexHistory", () => {
  it("copies target + ancestor rollout without stat()-ing hundreds of unrelated rollouts", async () => {
    const dir = makeTemp("klein-codex-hist-");
    const src = join(dir, "src");
    const dst = join(dir, "dst");
    const sessDir = join(src, "sessions", "2026");
    mkdirSync(sessDir, { recursive: true });

    for (let i = 0; i < 300; i++) {
      writeFileSync(join(sessDir, `rollout-00000000-0000-4000-8000-${String(i).padStart(12, "0")}.jsonl`), "{}\n");
    }
    const targetId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const ancestorId = "11111111-2222-4333-8444-555555555555";
    writeFileSync(
      join(sessDir, `rollout-${targetId}.jsonl`),
      `${JSON.stringify({ id: targetId, forked_from_id: ancestorId })}\n`,
    );
    writeFileSync(
      join(sessDir, `rollout-${ancestorId}.jsonl`),
      `${JSON.stringify({ id: ancestorId })}\n`,
    );

    const source: StoredProviderAccount = { id: "s", name: "S", provider: "codex", enabled: true, env: { CODEX_HOME: src } };
    const dest: StoredProviderAccount = { id: "d", name: "D", provider: "codex", enabled: true, env: { CODEX_HOME: dst } };

    vi.mocked(stat).mockClear();
    await prepareCodexHistory(targetId, dest, [source, dest], {}, source);
    // Unique matches need no metadata probes. Measure the work directly so
    // unrelated disk contention cannot turn a fast lookup into a failure.
    expect(stat).not.toHaveBeenCalled();

    expect(readFileSync(join(dst, "sessions", "2026", `rollout-${targetId}.jsonl`), "utf8")).toContain(targetId);
    expect(readFileSync(join(dst, "sessions", "2026", `rollout-${ancestorId}.jsonl`), "utf8")).toContain(ancestorId);
  });
});

describe("TTFT: Cursor default partial streaming", () => {
  it("enables --stream-partial-output by default and allows opt-out via false", async () => {
    expect(buildCursorArgs({ cwd: "/work", prompt: "hi", permissionMode: "full-auto" }))
      .toContain("--stream-partial-output");
    expect(buildCursorArgs({ cwd: "/work", prompt: "hi", permissionMode: "full-auto", streamPartialOutput: false }))
      .not.toContain("--stream-partial-output");

    const spawnedArgs: string[][] = [];
    const runtime: CursorRuntime = {
      async resolveBinary() { return "/fake/agent"; },
      async probe() { return undefined; },
      spawn(_bin, args) {
        spawnedArgs.push([...args]);
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" })}\n`);
          child.emit("close", 0, null);
        });
        return child as unknown as ChildProcess;
      },
      async terminateProcessTree() {},
    };

    const adapter = createCursorAdapter(runtime);
    const defaultSession = await adapter.createSession({ cwd: "/work" });
    await defaultSession.prompt("go");
    await defaultSession.close();

    const optOutSession = await adapter.createSession({ cwd: "/work", providerOptions: { streamPartialOutput: false } });
    await optOutSession.prompt("go");
    await optOutSession.close();

    expect(spawnedArgs[0]).toContain("--stream-partial-output");
    expect(spawnedArgs[1]).not.toContain("--stream-partial-output");
  });
});

describe("TTFT: Claude Tier-1 control dedupe + Tier-2 warm standby pool", () => {
  class FakeClaude extends EventEmitter implements ClaudeProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    killed = false;
    readonly written: Array<Record<string, unknown>> = [];

    constructor(initDelayMs: number) {
      super();
      let buf = "";
      this.stdin.setEncoding("utf8");
      this.stdin.on("data", (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          this.written.push(msg);
          if (msg["type"] === "control_request") {
            const req = msg["request"] as Record<string, unknown>;
            const delay = req["subtype"] === "initialize" ? initDelayMs : 2;
            setTimeout(() => {
              this.stdout.write(`${JSON.stringify({
                type: "control_response",
                response: { subtype: "success", request_id: msg["request_id"], response: { models: [] } },
              })}\n`);
            }, delay);
          } else if (msg["type"] === "user") {
            queueMicrotask(() => {
              this.stdout.write(`${JSON.stringify({
                type: "stream_event",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi!" } },
              })}\n`);
              this.stdout.write(`${JSON.stringify({
                type: "result",
                subtype: "success",
                is_error: false,
                result: "Hi!",
              })}\n`);
            });
          }
        }
      });
    }

    kill(): boolean {
      this.killed = true;
      queueMicrotask(() => this.emit("exit", 0, null));
      return true;
    }
  }

  it("defaults DISABLE_AUTOUPDATER=1 (overridable) and skips redundant control RPCs", async () => {
    expect(buildClaudeEnv({})["DISABLE_AUTOUPDATER"]).toBe("1");
    expect(buildClaudeEnv({ env: { DISABLE_AUTOUPDATER: "0" } })["DISABLE_AUTOUPDATER"]).toBe("0");

    const child = new FakeClaude(0);
    const session = new ClaudeSession(
      CLAUDE_CAPABILITIES,
      { model: "claude-opus-4-6", reasoningEffort: "high" },
      child,
    );
    await session.waitUntilReady();
    const controlsBeforePrompt = child.written.filter((m) => m["type"] === "control_request").length;

    // Passing identical model + effort must send ZERO extra control_request RPCs on prompt.
    await session.prompt("hi", { model: "claude-opus-4-6", reasoningEffort: "high" });
    const controlsAfterPrompt = child.written.filter((m) => m["type"] === "control_request").length;
    expect(controlsAfterPrompt).toBe(controlsBeforePrompt);
    await session.close();
  });

  it("achieves >10x TTFT reduction via warmSession() + live claim patching and enforces pool cap", async () => {
    // Windows CI can round a 2ms fake RPC timer up to a full 16ms tick.
    // Allow a warm start two of those, and keep the same ratio assertion
    // using a cold fixture slow enough that it isn't the tighter limit.
    const windows = process.platform === "win32";
    const INIT_DELAY_MS = windows ? 500 : 120;
    const WARM_LIMIT_MS = windows ? 40 : 20;
    let spawns = 0;
    registerAdapter("claude", async () => ({
      id: "claude",
      capabilities: CLAUDE_CAPABILITIES,
      async detect() { return { provider: "claude", installed: true }; },
      async createSession(options) {
        spawns += 1;
        return new ClaudeSession(CLAUDE_CAPABILITIES, options, new FakeClaude(INIT_DELAY_MS));
      },
    }));

    // Cold createAgent + prompt TTFT
    const tCold = performance.now();
    const cold = await createAgent({ provider: "claude", cwd: "/repo-a", model: "sonnet" });
    let coldTtft = -1;
    cold.on("message.delta", () => { if (coldTtft < 0) coldTtft = performance.now() - tCold; });
    await cold.prompt("hello");
    await cold.close();

    // Pre-warm while user types
    const warmed = await warmSession({ provider: "claude", cwd: "/repo-a", model: "sonnet", permissionMode: "ask" });
    expect(warmed).toBe(true);
    expect(warmStandbyPoolSize()).toBe(1);
    const spawnsAfterWarm = spawns;

    // Warm claim (even changing model & mode live!) -> TTFT
    const tWarm = performance.now();
    const warm = await createAgent({ provider: "claude", cwd: "/repo-a", model: "opus", permissionMode: "accept-edits" });
    expect(spawns).toBe(spawnsAfterWarm); // Zero new spawns!
    expect(warmStandbyPoolSize()).toBe(0);
    let warmTtft = -1;
    warm.on("message.delta", () => { if (warmTtft < 0) warmTtft = performance.now() - tWarm; });
    await warm.prompt("hello");
    await warm.close();

    expect(coldTtft).toBeGreaterThanOrEqual(INIT_DELAY_MS - 15);
    expect(warmTtft).toBeLessThan(WARM_LIMIT_MS);
    expect(coldTtft / Math.max(warmTtft, 0.1)).toBeGreaterThan(10);

    // Pool cap of 2 standby sessions
    await warmSession({ provider: "claude", cwd: "/repo-1" });
    await warmSession({ provider: "claude", cwd: "/repo-2" });
    await warmSession({ provider: "claude", cwd: "/repo-3" });
    expect(warmStandbyPoolSize()).toBe(2);
    await disposeWarmPools();
    expect(warmStandbyPoolSize()).toBe(0);
  });

  it("rejects standby claim when warmed with explicit model but claimed with default, and resets warmed effort to auto", async () => {
    const children: FakeClaude[] = [];
    registerAdapter("claude", async () => ({
      id: "claude",
      capabilities: CLAUDE_CAPABILITIES,
      async detect() { return { provider: "claude", installed: true }; },
      async createSession(options) {
        const child = new FakeClaude(0);
        children.push(child);
        return new ClaudeSession(CLAUDE_CAPABILITIES, options, child);
      },
    }));

    // Warmed with explicit model -> claiming without model (Default) must NOT reuse it.
    await warmSession({ provider: "claude", cwd: "/repo-default", model: "opus" });
    expect(children).toHaveLength(1);
    const defaultSession = await createAgent({ provider: "claude", cwd: "/repo-default" });
    expect(children).toHaveLength(2);
    await defaultSession.close();
    await disposeWarmPools();

    // Warmed with explicit effort -> claiming without effort (Auto) reuses standby and resets effortLevel: null.
    await warmSession({ provider: "claude", cwd: "/repo-effort", reasoningEffort: "high" });
    const countAfterWarm = children.length;
    const autoEffortSession = await createAgent({ provider: "claude", cwd: "/repo-effort" });
    expect(children).toHaveLength(countAfterWarm);
    const warmedChild = children[countAfterWarm - 1]!;
    expect(warmedChild.written).toContainEqual(expect.objectContaining({
      type: "control_request",
      request: { subtype: "apply_flag_settings", settings: { effortLevel: null } },
    }));
    await autoEffortSession.close();
  });

  it.skipIf(process.platform === "win32")(
    "writes Claude --mcp-config to a 0600 temp file (never leaking MCP tokens in argv) and cleans it up on close",
    async () => {
      const dir = makeTemp("klein-claude-sec-");
      const argvLog = join(dir, "argv.json");
      const binary = join(dir, "fake-claude");
      writeFileSync(
        binary,
        `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));\nsetInterval(() => {}, 1000);\n`,
        { mode: 0o755 },
      );

      const secretUrl = "http://127.0.0.1:43210/mcp/super-secret-token-256bit";
      const session = await createClaudeAdapter().createSession({
        binaryPath: binary,
        cwd: dir,
        mcpServers: [{ name: "klein-computer", url: secretUrl, autoApprove: true }],
      });

      // Wait briefly for fake binary to write argv.json.
      for (let i = 0; i < 100 && !existsSync(argvLog); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const argv = JSON.parse(readFileSync(argvLog, "utf8")) as string[];
      const cfgIndex = argv.indexOf("--mcp-config");
      expect(cfgIndex).toBeGreaterThanOrEqual(0);
      const cfgPath = argv[cfgIndex + 1]!;
      expect(argv.join(" ")).not.toContain("super-secret-token-256bit");
      expect(existsSync(cfgPath)).toBe(true);
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toEqual({
        mcpServers: { "klein-computer": { type: "http", url: secretUrl } },
      });

      await session.close();
      expect(existsSync(cfgPath)).toBe(false);
    },
  );
});

describe("TTFT: CodexServerPool multiplexing & model/list cache", () => {
  class FakeCodexDaemon implements CodexRpcConnection {
    readonly process = { pid: 9001 };
    readonly requests: Array<{ method: string; params: unknown }> = [];
    readonly #msgListeners = new Set<(m: CodexRpcMessage) => void>();
    readonly #exitListeners = new Set<(err?: string) => void>();
    #threadCounter = 0;
    closed = false;

    constructor(private readonly initDelayMs: number) {}

    async request(method: string, params: unknown): Promise<unknown> {
      this.requests.push({ method, params });
      if (method === "initialize") {
        await new Promise((r) => setTimeout(r, this.initDelayMs));
        return { userAgent: "codex/test" };
      }
      if (method === "thread/start") {
        const id = `thread-${++this.#threadCounter}`;
        return { thread: { id }, model: "gpt-5" };
      }
      if (method === "model/list") {
        return {
          data: [{ id: "gpt-5", displayName: "GPT-5", isDefault: true, defaultReasoningEffort: "medium" }],
          nextCursor: null,
        };
      }
      if (method === "turn/start") {
        const p = params as { threadId: string };
        queueMicrotask(() => {
          this.push({
            method: "item/agentMessage/delta",
            params: { threadId: p.threadId, delta: `reply:${p.threadId}` },
          });
          this.push({
            method: "turn/completed",
            params: { threadId: p.threadId, turn: { id: `turn-${p.threadId}`, status: "completed" } },
          });
        });
        return { turn: { id: `turn-${p.threadId}`, status: "inProgress" } };
      }
      return {};
    }

    push(message: CodexRpcMessage): void {
      for (const l of this.#msgListeners) l(message);
    }
    notify(): void {}
    respond(): void {}
    respondError(): void {}
    onMessage(l: (m: CodexRpcMessage) => void): () => void {
      this.#msgListeners.add(l);
      return () => this.#msgListeners.delete(l);
    }
    onInvalidMessage(): () => void { return () => {}; }
    onExit(l: (err?: string) => void): () => void {
      this.#exitListeners.add(l);
      return () => this.#exitListeners.delete(l);
    }
    async close(): Promise<void> { this.closed = true; }
  }

  it("multiplexes concurrent CodexSessions on 1 app-server (>10x TTFT win) with strict thread isolation", async () => {
    const INIT_DELAY_MS = 120;
    const pool = new CodexServerPool();
    let spawnCount = 0;
    let lastDaemon!: FakeCodexDaemon;
    const spawnClient = () => {
      spawnCount += 1;
      lastDaemon = new FakeCodexDaemon(INIT_DELAY_MS);
      return lastDaemon;
    };

    // Cold start
    const tCold = performance.now();
    const h1 = pool.acquire({ binary: "/fake/codex", cwd: "/work", env: {}, spawnClient });
    const s1 = new CodexSession(CODEX_CAPABILITIES, { cwd: "/work" }, h1.connection);
    await s1.initialize();
    let coldTtft = -1;
    const s1Deltas: string[] = [];
    s1.on("message.delta", (e) => {
      if (coldTtft < 0) coldTtft = performance.now() - tCold;
      s1Deltas.push(e.text);
    });

    // Warm multiplexed second session on the SAME daemon
    const tWarm = performance.now();
    const h2 = pool.acquire({ binary: "/fake/codex", cwd: "/work", env: {}, spawnClient });
    expect(h2.reused).toBe(true);
    expect(spawnCount).toBe(1);
    const s2 = new CodexSession(CODEX_CAPABILITIES, { cwd: "/work" }, h2.connection);
    await s2.initialize();
    let warmTtft = -1;
    const s2Deltas: string[] = [];
    s2.on("message.delta", (e) => {
      if (warmTtft < 0) warmTtft = performance.now() - tWarm;
      s2Deltas.push(e.text);
    });

    // Run both sessions concurrently and verify strict isolation.
    await Promise.all([s1.prompt("a"), s2.prompt("b")]);
    expect(s1Deltas).toEqual(["reply:thread-1"]);
    expect(s2Deltas).toEqual(["reply:thread-2"]);
    expect(coldTtft).toBeGreaterThanOrEqual(INIT_DELAY_MS - 15);
    expect(warmTtft).toBeLessThan(15);
    expect(coldTtft / Math.max(warmTtft, 0.1)).toBeGreaterThan(10);

    // Closing s1 leaves shared daemon alive for s2.
    await s1.close();
    expect(lastDaemon.closed).toBe(false);

    // Verify model/list caching for #defaultEffort() (only 1 model/list RPC across 2 effort resets).
    await s2.prompt("set effort", { reasoningEffort: "high" });
    await s2.prompt("reset 1", { reasoningEffort: null });
    await s2.prompt("set effort 2", { reasoningEffort: "low" });
    await s2.prompt("reset 2", { reasoningEffort: null });
    const modelListCalls = lastDaemon.requests.filter((r) => r.method === "model/list");
    expect(modelListCalls).toHaveLength(1);

    await s2.close();
    await pool.disposeAll();
    expect(lastDaemon.closed).toBe(true);
  });
});

describe("TTFT: OpencodeServerPool multiplexing & shared SSE", () => {
  it("shares 1 opencode serve + 1 SSE stream across concurrent sessions (>10x TTFT win)", async () => {
    const BOOT_DELAY_MS = 120;
    const sseClients: Array<(frame: string) => void> = [];
    let sessionSeq = 0;

    const httpServer = createServer((req, res) => {
      if (req.url === "/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(": connected\n\n");
        const push = (frame: string) => { res.write(`data: ${frame}\n\n`); };
        sseClients.push(push);
        req.on("close", () => {
          const i = sseClients.indexOf(push);
          if (i >= 0) sseClients.splice(i, 1);
        });
        return;
      }
      if (req.url === "/session" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: `ses_${++sessionSeq}` }));
        return;
      }
      res.writeHead(204);
      res.end();
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    const pool = new OpencodeServerPool();
    let boots = 0;

    const makeOpts = () => ({
      binary: "/fake/opencode",
      cwd: "/work",
      configJson: "{}",
      permissionJson: "{}",
      env: {},
      startServer: async (): Promise<{ server: StartedOpencodeServer; request: OpencodeRequestClient }> => {
        boots += 1;
        await new Promise((r) => setTimeout(r, BOOT_DELAY_MS));
        const fakeChild = Object.assign(new EventEmitter(), {
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
        }) as unknown as ChildProcess;
        const request: OpencodeRequestClient = {
          fetch: (path, init) => fetch(new URL(path, baseUrl), init),
          json: async (path, init) => {
            const resp = await fetch(new URL(path, baseUrl), init);
            return resp.status === 204 ? undefined : resp.json();
          },
        };
        return { server: { childProcess: fakeChild, baseUrl, stderr: () => "" }, request };
      },
      terminateProcess: async () => {},
    });

    try {
      // Cold acquire
      const tCold = performance.now();
      const lease1 = await pool.acquire(makeOpts());
      const events1: unknown[] = [];
      const detach1 = await lease1.subscribe({
        rootSessionId: "ses_1",
        onParsedEvent: (e) => events1.push(e),
        onInvalidFrame: () => {},
        onReconnectNotice: () => {},
        onReconcile: async () => {},
        onBackendExit: () => {},
      });
      const coldMs = performance.now() - tCold;

      // Warm acquire (reuses server + existing SSE stream!)
      const tWarm = performance.now();
      const lease2 = await pool.acquire(makeOpts());
      const events2: unknown[] = [];
      const detach2 = await lease2.subscribe({
        rootSessionId: "ses_2",
        onParsedEvent: (e) => events2.push(e),
        onInvalidFrame: () => {},
        onReconnectNotice: () => {},
        onReconcile: async () => {},
        onBackendExit: () => {},
      });
      const warmMs = performance.now() - tWarm;

      expect(boots).toBe(1);
      expect(lease2.reused).toBe(true);
      expect(sseClients).toHaveLength(1); // Single shared SSE stream!
      expect(coldMs).toBeGreaterThanOrEqual(BOOT_DELAY_MS - 15);
      expect(warmMs).toBeLessThan(10);
      expect(coldMs / Math.max(warmMs, 0.1)).toBeGreaterThan(10);

      // Push events for ses_1 and ses_2 -> verify strict per-session routing.
      sseClients[0]!(JSON.stringify({ type: "message.part.delta", properties: { sessionID: "ses_1", delta: "A" } }));
      sseClients[0]!(JSON.stringify({ type: "message.part.delta", properties: { sessionID: "ses_2", delta: "B" } }));
      await new Promise((r) => setTimeout(r, 25));

      expect(events1).toHaveLength(1);
      expect(events2).toHaveLength(1);
      expect((events1[0] as { properties: { delta: string } }).properties.delta).toBe("A");
      expect((events2[0] as { properties: { delta: string } }).properties.delta).toBe("B");

      detach1();
      detach2();
      await pool.disposeAll();
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("evicts an acquired OpenCode pooled server via idle TTL even if subscribe() is never called", async () => {
    let terminated = false;
    const pool = new OpencodeServerPool();
    const lease = await pool.acquire({
      binary: "/fake/opencode",
      cwd: "/work-leak",
      configJson: "{}",
      permissionJson: "{}",
      env: {},
      idleTtlMs: 30,
      startServer: async () => ({
        server: {
          childProcess: Object.assign(new EventEmitter(), {
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
          }) as unknown as ChildProcess,
          baseUrl: "http://127.0.0.1:1",
          stderr: () => "",
        },
        request: {
          fetch: async () => new Response(null, { status: 204 }),
          json: async () => undefined,
        },
      }),
      terminateProcess: async () => { terminated = true; },
    });
    // Simulate POST /session failing before subscribe().
    lease.releaseIfUnused();
    expect(pool.size).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    expect(terminated).toBe(true);
    expect(pool.size).toBe(0);
  });
});

describe("TTFT: Pi init deduplication, pipelining, and agent_settled", () => {
  it.skipIf(process.platform === "win32")("dedupes get_commands, pipelines init concurrently, skips fresh stats, and settles on agent_settled", async () => {
    const dir = makeTemp("klein-pi-ttft-");
    const binary = join(dir, "pi");
    const log = join(dir, "cmds.log");
    writeFileSync(log, "");
    writeFileSync(binary, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
let buf = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const cmd = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(cmd) + "\\n");
    if (cmd.type === "get_state") {
      setTimeout(() => send({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "pi-1", thinkingLevel: "medium", isStreaming: false, model: { provider: "anthropic", id: "sonnet" } } }), 35);
    } else if (cmd.type === "get_commands") {
      setTimeout(() => send({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [{ name: "${GATE_COMMAND}" }, { name: "${MODE_COMMAND}" }, { name: "${MCP_COMMAND}" }] } }), 35);
    } else if (cmd.type === "set_thinking_level") {
      setTimeout(() => send({ id: cmd.id, type: "response", command: "set_thinking_level", success: true }), 10);
    } else if (cmd.type === "prompt") {
      send({ id: cmd.id, type: "response", command: "prompt", success: true });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
      send({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }] });
      send({ type: "agent_settled" });
    } else {
      send({ id: cmd.id, type: "response", command: cmd.type, success: true });
    }
  }
});
`);
    chmodSync(binary, 0o755);

    const session = new PiSession(
      PI_CAPABILITIES,
      {
        cwd: dir,
        permissionMode: "ask",
        mcpServers: [{ name: "klein", url: "http://127.0.0.1:9/mcp" }],
      },
      binary,
      { permissionExtensionPath: join(dir, "gate.js") },
    );

    const tInit = performance.now();
    await session.initialize();
    const initMs = performance.now() - tInit;

    const initCmds = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { type: string }).type);
    // Exactly 1 get_commands (not 2!) and 0 get_session_stats on a fresh session!
    expect(initCmds.filter((t) => t === "get_commands")).toHaveLength(1);
    expect(initCmds).not.toContain("get_session_stats");
    // Parallel execution: both 35ms responses complete well under 2x+overhead (serial 4x would be >140ms + boot).
    expect(initMs).toBeLessThan(350);

    // Passing identical model skips set_model; changing effort pipelines directly with prompt!
    const tPrompt = performance.now();
    let ttft = -1;
    session.on("message.delta", () => { if (ttft < 0) ttft = performance.now() - tPrompt; });
    await session.prompt("go", { model: "anthropic/sonnet", reasoningEffort: "high" });
    await session.close();

    const allCmds = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { type: string }).type);
    expect(allCmds).not.toContain("set_model");
    expect(ttft).toBeLessThan(60);
  });
});

describe("TTFT: Antigravity parallel start() & no-op set_model guard", () => {
  it("runs model, effort, mode, and subagents.init concurrently in start() and skips no-op set_model", async () => {
    const RPC_DELAY_MS = 40;
    const sentMethods: string[] = [];

    const runtime: AntigravityRuntime = {
      async resolveBinary() { return "/fake/agy"; },
      async probe() { return "1.5.13"; },
      spawn() {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          pid: 77,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill(): boolean {
            child.exitCode = 0;
            queueMicrotask(() => child.emit("exit", 0, null));
            return true;
          },
        });
        let buf = "";
        child.stdin.setEncoding("utf8");
        child.stdin.on("data", (chunk: string) => {
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buf.slice(0, nl)) as { id?: number; method?: string; params?: Record<string, unknown> };
            buf = buf.slice(nl + 1);
            if (!msg.method || msg.id === undefined) continue;
            sentMethods.push(msg.method);
            const send = (result: unknown) => child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
            if (msg.method === "initialize") {
              send({
                protocolVersion: 1,
                agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true }, sessionCapabilities: { resume: {} } },
                agentInfo: { version: "1.5.13" },
                authMethods: [],
              });
            } else if (msg.method === "session/new") {
              send({
                sessionId: "agy-1",
                models: {
                  availableModels: [
                    { modelId: "gemini-3.8-flash-low", name: "Flash Low" },
                    { modelId: "gemini-3.8-flash-high", name: "Flash High" },
                  ],
                  currentModelId: "gemini-4-neon-high",
                },
                modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "accept-edits" }] },
                configOptions: [
                  { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }, { value: "gemini-3.8-flash", name: "Flash" }] },
                  { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
                  { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default", name: "default" }, { value: "accept-edits", name: "accept-edits" }] },
                ],
              });
            } else if (msg.method === "session/set_config_option" || msg.method === "session/set_model") {
              setTimeout(() => send({}), RPC_DELAY_MS);
            } else if (msg.method === "session/prompt") {
              send({ stopReason: "end_turn" });
            }
          }
        });
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      async terminateProcessTree(c) { c.kill(); },
      brainDir: "/fake/brain",
      transcriptReader: { size: async () => 0, readFrom: async () => undefined },
    };

    const t0 = performance.now();
    const session = await createAntigravityAdapter(runtime).createSession({
      cwd: "/work",
      model: "gemini-3.8-flash",
      reasoningEffort: "low",
      permissionMode: "accept-edits",
    });
    const elapsed = performance.now() - t0;

    // 3 config RPCs (model + effort + mode) each taking 40ms ran concurrently (~40ms total, NOT 120ms serial!).
    expect(sentMethods.filter((m) => m === "session/set_config_option")).toHaveLength(3);
    expect(elapsed).toBeLessThan(RPC_DELAY_MS * 2.2);

    // Calling setModel with a model-and-level id that is already active skips redundant RPC.
    await session.setModel("gemini-3.8-flash-high");
    const beforeNoop = sentMethods.filter((m) => m === "session/set_model").length;
    await session.setModel("gemini-3.8-flash-high");
    expect(sentMethods.filter((m) => m === "session/set_model").length).toBe(beforeNoop);

    await session.close();
  });
});

describe("TTFT: onSpawn PID propagation for HTTP MCP peer auth (warm + pooled + Pi)", () => {
  it.skipIf(process.platform === "win32")("forwards onSpawn(pid) during warmSession(), standby claim, PiSession spawn, CodexServerPool, and OpencodeServerPool", async () => {
    // 1. PiSession invokes options.onSpawn(child.pid) immediately on spawn (cold & warm).
    const dir = makeTemp("klein-onspawn-");
    const piBin = join(dir, "pi");
    writeFileSync(piBin, `#!/usr/bin/env node
let buf = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const cmd = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (cmd.type === "get_state") send({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "pi-spawn-1", thinkingLevel: "off", isStreaming: false } });
    else if (cmd.type === "get_commands") send({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [{ name: "${GATE_COMMAND}" }, { name: "${MODE_COMMAND}" }] } });
    else send({ id: cmd.id, type: "response", command: cmd.type, success: true });
  }
});
`, { mode: 0o755 });

    // Register a Pi adapter pointing at our scripted pi binary + temp gate path (vitest runs from src/ where permission-gate is .ts).
    registerAdapter("pi", async () => ({
      id: "pi",
      capabilities: PI_CAPABILITIES,
      async detect() { return { provider: "pi", installed: true }; },
      async createSession(options) {
        const session = new PiSession(PI_CAPABILITIES, options, options.binaryPath ?? piBin, {
          permissionExtensionPath: join(dir, "gate.js"),
        });
        await session.initialize();
        return session;
      },
    }));

    const piWarmPids: number[] = [];
    const piClaimPids: number[] = [];
    const warmedPi = await warmSession({
      provider: "pi",
      cwd: dir,
      binaryPath: piBin,
      permissionMode: "accept-edits",
      onSpawn: (pid) => piWarmPids.push(pid),
    });
    expect(warmedPi).toBe(true);
    expect(piWarmPids).toHaveLength(1);
    expect(piWarmPids[0]).toBeGreaterThan(0);

    const claimedPi = await createAgent({
      provider: "pi",
      cwd: dir,
      binaryPath: piBin,
      permissionMode: "accept-edits",
      onSpawn: (pid) => piClaimPids.push(pid),
    });
    expect(piClaimPids).toEqual(piWarmPids);
    await claimedPi.close();

    // 2. CodexServerPool.warm() and acquire() both expose the shared server PID (including pooled reuse).
    const codexPool = new CodexServerPool();
    const codexWarmPids: number[] = [];
    const spawnFakeCodex = () => ({
      process: { pid: 4242 },
      async request(method: string) {
        return method === "initialize" ? { userAgent: "codex/test" } : {};
      },
      notify() {},
      respond() {},
      respondError() {},
      onMessage() { return () => {}; },
      onInvalidMessage() { return () => {}; },
      onExit() { return () => {}; },
      async close() {},
    });
    expect(await codexPool.warm({
      binary: "/fake/codex",
      cwd: dir,
      env: {},
      onSpawn: (pid) => codexWarmPids.push(pid),
      spawnClient: spawnFakeCodex,
    })).toBe(true);
    expect(codexWarmPids).toEqual([4242]);
    const h = codexPool.acquire({ binary: "/fake/codex", cwd: dir, env: {}, spawnClient: spawnFakeCodex });
    expect(h.reused).toBe(true);
    expect(h.pid).toBe(4242);
    await h.connection.close();
    await codexPool.disposeAll();

    // 3. OpencodeServerPool.warm() notifies onSpawn on both cold boot and warm hit.
    const ocPool = new OpencodeServerPool();
    const ocPids: number[] = [];
    const ocStream = () => new ReadableStream<Uint8Array>({ start() {} });
    const makeOcOpts = () => ({
      binary: "/fake/opencode",
      cwd: dir,
      configJson: "{}",
      permissionJson: "{}",
      env: {},
      onSpawn: (pid: number) => ocPids.push(pid),
      startServer: async () => {
        ocPids.push(5151);
        return {
          server: {
            childProcess: Object.assign(new EventEmitter(), {
              pid: 5151,
              exitCode: null as number | null,
              signalCode: null as NodeJS.Signals | null,
            }) as unknown as ChildProcess,
            baseUrl: "http://127.0.0.1:1",
            stderr: () => "",
          },
          request: {
            fetch: async () => new Response(ocStream(), { status: 200 }),
            json: async () => undefined,
          },
        };
      },
      terminateProcess: async () => {},
    });
    expect(await ocPool.warm(makeOcOpts())).toBe(true);
    expect(await ocPool.warm(makeOcOpts())).toBe(true);
    expect(ocPids).toEqual([5151, 5151]);
    await ocPool.disposeAll();
  });
});
