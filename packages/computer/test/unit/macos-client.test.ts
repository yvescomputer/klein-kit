import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findMacHelper, MacHelper, MacHelperError } from "../../src/macos/client.js";
import { isBlockedMacWindow, MAC_ERROR_CODES, MAC_PROTOCOL_VERSION, macSuspension, parseMacResponse } from "../../src/macos/protocol.js";
import type { MacCommands } from "../../src/macos/protocol.js";

const fake = fileURLToPath(new URL("../fixtures/fake-mac-helper.mjs", import.meta.url));
const helpers: MacHelper[] = [];

function start(options: { timeoutMs?: number; cancelGraceMs?: number; kleinPids?: number[]; env?: NodeJS.ProcessEnv } = {}): MacHelper {
  const helper = new MacHelper({ path: process.execPath, args: [fake], ...options });
  helpers.push(helper);
  return helper;
}

/** The fake understands commands the real protocol does not have. */
function raw(helper: MacHelper, command: string, args: Record<string, unknown> = {}, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
  return helper.call(command as "status", args as MacCommands["status"]["args"], {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(signal ? { signal } : {}),
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !check(); ) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A helper that writes every answer to a file, read by `answers`. */
function answering(options: { cancelGraceMs?: number } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), "klein-mac-client-")), "answers.jsonl");
  const helper = start({ ...options, env: { ...process.env, FAKE_MAC_HELPER_ANSWERS: file } });
  const answers = () =>
    (existsSync(file) ? readFileSync(file, "utf8") : "")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id: number; ok: boolean; error?: { message: string } });
  return { helper, answers };
}

async function failure(promise: Promise<unknown>): Promise<MacHelperError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MacHelperError);
    return error as MacHelperError;
  }
  throw new Error("expected a failure");
}

afterEach(() => {
  for (const helper of helpers.splice(0)) helper.close("test over", true);
});

describe("MacHelper", () => {
  it("says hello first, with Klein's pids, then answers each call by id", async () => {
    const helper = start({ kleinPids: [11, 12] });
    const results = await Promise.all([raw(helper, "slow", { ms: 40 }), raw(helper, "echo", { n: 2 }), raw(helper, "slow", { ms: 1 })]);
    expect(results).toEqual([{ slept: 40 }, { args: { n: 2 }, kleinPids: [11, 12] }, { slept: 1 }]);
    expect((await helper.hello()).version).toBe("fake");
  });

  it("passes the helper's error codes through", async () => {
    const helper = start();
    for (const code of ["BACKGROUND_UNSUPPORTED", "HANDOFF_REQUIRED", "STALE_ELEMENT", "APP_BLOCKED", "PERMISSION_REQUIRED"]) {
      const error = await failure(raw(helper, "fail", { code, message: `because ${code}` }));
      expect([error.code, error.message]).toEqual([code, `because ${code}`]);
    }
    // A code Klein does not know becomes FAILED, with the message kept.
    const unknown = await failure(raw(helper, "fail", { code: "NEW_THING", message: "hm" }));
    expect([unknown.code, unknown.message]).toEqual(["FAILED", "hm"]);
  });

  it("fails the oldest waiting call when the helper answers with id null", async () => {
    const helper = start();
    const first = failure(raw(helper, "null_id"));
    const second = raw(helper, "echo", { n: 1 });
    expect((await first).code).toBe("INVALID_ARGUMENT");
    expect(await second).toEqual({ args: { n: 1 }, kleinPids: [] });
  });

  it("reassembles answers split across reads", async () => {
    const helper = start();
    expect(await raw(helper, "split")).toEqual({ part: 1 });
  });

  it("times out, restarts the stuck helper, and sends what waited behind to the new one", async () => {
    const helper = start({ timeoutMs: 300 });
    const first = (await helper.hello()).pid;
    const stuck = failure(raw(helper, "hang"));
    const behind = raw(helper, "echo", { behind: true });
    expect((await stuck).code).toBe("TIMEOUT");
    expect(await behind).toEqual({ args: { behind: true }, kleinPids: [] });
    expect((await helper.hello()).pid).not.toBe(first);
  });

  it("fails the call under way when the helper crashes, and sends the rest to a new one", async () => {
    const helper = start();
    const crash = failure(raw(helper, "crash"));
    const behind = raw(helper, "echo");
    const error = await crash;
    expect(error.code).toBe("FAILED");
    expect(error.message).toMatch(/exited \(3\): fake helper: crashing on purpose/);
    expect(await behind).toEqual({ args: {}, kleinPids: [] });
  });

  it("writes one request at a time, so a call stopped while queued never reaches the helper", async () => {
    const helper = start();
    const pid = (await helper.hello()).pid;
    const slow = raw(helper, "slow", { ms: 150 });
    const controller = new AbortController();
    const dropped = failure(raw(helper, "echo", { dropped: true }, undefined, controller.signal));
    const after = raw(helper, "echo", { after: true });
    controller.abort();
    expect((await dropped).message).toBe("stopped");
    expect(await slow).toEqual({ slept: 150 });
    expect(await after).toEqual({ args: { after: true }, kleinPids: [] });
    // Same helper: nothing was killed.
    expect((await helper.hello()).pid).toBe(pid);
  });

  it("cancels the call under way in the helper, without killing it or failing other calls", async () => {
    const helper = start({ cancelGraceMs: 5000 });
    const pid = (await helper.hello()).pid;
    const controller = new AbortController();
    const running = failure(raw(helper, "until_cancelled", {}, undefined, controller.signal));
    const other = raw(helper, "echo", { other: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    expect((await running).message).toBe("stopped");
    expect(await other).toEqual({ args: { other: true }, kleinPids: [] });
    expect(await raw(helper, "cancelled")).toEqual({ cancelled: [2] });
    expect((await helper.hello()).pid).toBe(pid);
  });

  it("kills a helper that does not stop a cancelled call in time; what waited goes to the next one", async () => {
    const helper = start({ cancelGraceMs: 200 });
    const pid = (await helper.hello()).pid;
    const controller = new AbortController();
    const running = failure(raw(helper, "hang", {}, undefined, controller.signal));
    const other = raw(helper, "echo", { other: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopped = Date.now();
    controller.abort();
    expect((await running).message).toBe("stopped");
    // The caller hears at once; the call behind it waits for the grace and a new helper.
    expect(Date.now() - stopped).toBeLessThan(100);
    expect(await other).toEqual({ args: { other: true }, kleinPids: [] });
    expect((await helper.hello()).pid).not.toBe(pid);
  });

  it("records a suspension the helper reports after the caller stopped waiting", async () => {
    const helper = start();
    let told = 0;
    helper.onSuspend = () => told++;
    // Running first: on a slow start the abort would otherwise come before the request is sent at all.
    await helper.hello();
    const controller = new AbortController();
    const running = failure(raw(helper, "until_cancelled", { violate: 412 }, undefined, controller.signal));
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    expect((await running).message).toBe("stopped");
    expect((await failure(raw(helper, "act", { pid: 412 }))).code).toBe("APP_SUSPENDED");
    expect(helper.suspended).toEqual([{ pid: 412, app_id: "com.apple.TextEdit", reason: "TextEdit came to the front" }]);
    expect(told).toBeGreaterThanOrEqual(1);
  });

  it("records a suspension from a helper it let go, and the helper after it refuses that app", async () => {
    const helper = start({ cancelGraceMs: 5000 });
    let told = 0;
    helper.onSuspend = () => told++;
    const first = (await helper.hello()).pid;
    const controller = new AbortController();
    const running = failure(raw(helper, "until_cancelled", { violate: 412 }, undefined, controller.signal));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(helper.busy).toBe(true);
    // Stop, then a permission re-check that starts the helper again (MacComputer.support with restart).
    controller.abort();
    helper.close("checking Klein Computer's permissions again");
    expect((await running).message).toBe("stopped");
    expect(helper.busy).toBe(false);
    // The next helper says hello before the old one has answered.
    expect((await helper.hello()).pid).not.toBe(first);
    await until(() => !alive(first));
    expect(helper.suspended).toEqual([{ pid: 412, app_id: "com.apple.TextEdit", reason: "TextEdit came to the front" }]);
    expect(told).toBeGreaterThanOrEqual(1);
    const refused = await failure(raw(helper, "act", { pid: 412 }));
    expect(refused.code).toBe("APP_SUSPENDED");
    expect(refused.suspension?.reason).toBe("TextEdit came to the front");
  });

  it("keeps an app suspended across helper restarts until Klein resumes it", async () => {
    const helper = start({ timeoutMs: 300 });
    const violation = await failure(raw(helper, "violate", { pid: 412 }));
    expect(violation.code).toBe("APP_SUSPENDED");
    expect(violation.suspension).toEqual({ pid: 412, app_id: "com.apple.TextEdit", reason: "TextEdit came to the front" });
    expect(helper.suspended).toEqual([{ pid: 412, app_id: "com.apple.TextEdit", reason: "TextEdit came to the front" }]);
    // A timeout kills the helper; the new one starts with nothing in memory.
    expect((await failure(raw(helper, "hang"))).code).toBe("TIMEOUT");
    const refused = await failure(raw(helper, "act", { pid: 412 }));
    expect(refused.code).toBe("APP_SUSPENDED");
    expect(refused.suspension?.reason).toBe("TextEdit came to the front");
    expect(await raw(helper, "act", { pid: 413 })).toEqual({ route: "accessibility" });
    // So does a crash.
    await failure(raw(helper, "crash"));
    expect((await failure(raw(helper, "act", { pid: 412 }))).code).toBe("APP_SUSPENDED");
    // Resume lifts it, and the next helper no longer gets it.
    await helper.call("resume", { pid: 412 });
    expect(helper.suspended).toEqual([]);
    expect(await raw(helper, "act", { pid: 412 })).toEqual({ route: "accessibility" });
    await failure(raw(helper, "crash"));
    expect(await raw(helper, "act", { pid: 412 })).toEqual({ route: "accessibility" });
  });

  it("stops on output that is not a response", async () => {
    const helper = start();
    expect((await failure(raw(helper, "garbage"))).message).toMatch(/not a response/);
  });

  it("fails cleanly when the helper is missing", async () => {
    const helper = new MacHelper({ path: join(tmpdir(), "no-such-klein-computer-mac") });
    helpers.push(helper);
    const error = await failure(helper.call("status", {}));
    expect(error.code).toBe("FAILED");
    expect(error.message).toMatch(/could not start/);
  });

  it("on Klein's quit, lets the helper finish the call it cancelled, after-check included, and exit by itself", async () => {
    // ComputerService.dispose(): closeChat aborts every call, then the final close comes in the same tick.
    const { helper, answers } = answering({ cancelGraceMs: 5000 });
    const pid = (await helper.hello()).pid;
    const controller = new AbortController();
    const running = failure(raw(helper, "until_cancelled", { violate: 412 }, undefined, controller.signal));
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    helper.close("Klein is quitting", true);
    expect((await running).message).toBe("stopped");
    expect(helper.running).toBe(false);
    // It answered the cancelled request (its after-check found the violation), then exited well before the grace ran out.
    await until(() => !alive(pid));
    expect(answers().find((answer) => answer.id === 2)).toMatchObject({ ok: false, error: { message: "Klein stopped acting on TextEdit" } });
    expect((await failure(raw(helper, "echo"))).message).toMatch(/closed/);
  });

  it("on Klein's quit, cancels a call nobody stopped yet and still lets the helper answer it", async () => {
    const { helper, answers } = answering({ cancelGraceMs: 5000 });
    const pid = (await helper.hello()).pid;
    const running = failure(raw(helper, "until_cancelled"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    helper.close("Klein is quitting", true);
    expect((await running).message).toBe("Klein is quitting");
    await until(() => !alive(pid));
    expect(answers().find((answer) => answer.id === 2)).toMatchObject({ ok: false, error: { message: "stopped" } });
  });

  it("kills a closed helper that is still running after the grace", async () => {
    const helper = start({ cancelGraceMs: 300 });
    const pid = (await helper.hello()).pid;
    const running = failure(raw(helper, "stubborn"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const closed = Date.now();
    helper.close("Klein is quitting", true);
    expect((await running).message).toBe("Klein is quitting");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(alive(pid)).toBe(true);
    await until(() => !alive(pid));
    expect(Date.now() - closed).toBeGreaterThanOrEqual(280);
  });

  it("stops on Klein's Stop and on an aborted call", async () => {
    const helper = start();
    const pending = failure(raw(helper, "hang"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    helper.close("Klein Computer stopped");
    expect((await pending).message).toBe("Klein Computer stopped");
    const controller = new AbortController();
    const aborted = failure(helper.call("status" as "status", {}, { signal: controller.signal }).then(() => raw(helper, "hang", {}, 5000)));
    controller.abort();
    expect((await aborted).code).toBe("FAILED");
  });
});

describe("the macOS wire protocol", () => {
  it("has exactly the Swift helper's error codes", () => {
    const swift = readFileSync(
      new URL("../../../../apps/klein/native/klein-computer-mac/Sources/KleinComputerCore/Protocol.swift", import.meta.url),
      "utf8",
    );
    const codes = [...swift.matchAll(/case \w+ = "([A-Z_]+)"/g)].map((match) => match[1]);
    expect(codes).toEqual([...MAC_ERROR_CODES]);
  });

  it("is the Swift helper's version", () => {
    const swift = readFileSync(
      new URL("../../../../apps/klein/native/klein-computer-mac/Sources/KleinComputerCore/Protocol.swift", import.meta.url),
      "utf8",
    );
    expect(Number(/public let protocolVersion = (\d+)/.exec(swift)?.[1])).toBe(MAC_PROTOCOL_VERSION);
  });

  it("rejects lines that are not responses", () => {
    for (const line of ["", "[]", "{}", '{"id":1}', '{"id":{},"ok":true}']) expect(() => parseMacResponse(line)).toThrow();
    expect(parseMacResponse('{"id":null,"ok":false,"error":{"code":"TIMEOUT","message":"m"}}')).toEqual({
      id: null,
      ok: false,
      error: { code: "TIMEOUT", message: "m" },
    });
    expect(parseMacResponse('{"id":2,"ok":false,"error":{"code":"APP_SUSPENDED","message":"m","data":{"pid":7,"reason":"r"}}}')).toEqual({
      id: 2,
      ok: false,
      error: { code: "APP_SUSPENDED", message: "m", data: { pid: 7, reason: "r" } },
    });
    expect(macSuspension({ pid: 7 })).toEqual({ pid: 7, app_id: null, reason: "an earlier action took the user's focus" });
    for (const data of [undefined, {}, { pid: 0 }, { pid: "7" }, { pid: 1.5 }]) expect(macSuspension(data)).toBeUndefined();
  });
});

describe("findMacHelper", () => {
  it("prefers the copy inside Klein.app, then the development build", () => {
    const root = mkdtempSync(join(tmpdir(), "klein-mac-helper-"));
    const packaged = join(root, "Klein.app", "Contents");
    const dev = join(root, "apps", "klein");
    for (const dir of [join(packaged, "Helpers"), join(dev, "dist", "native")]) {
      mkdirSync(join(dir, "Klein Computer.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(dir, "Klein Computer.app", "Contents", "MacOS", "klein-computer-mac"), "");
    }
    expect(findMacHelper({ resourcesPath: join(packaged, "Resources"), appDir: dev })).toBe(
      join(packaged, "Helpers", "Klein Computer.app", "Contents", "MacOS", "klein-computer-mac"),
    );
    expect(findMacHelper({ appDir: dev })).toBe(join(dev, "dist", "native", "Klein Computer.app", "Contents", "MacOS", "klein-computer-mac"));
    expect(findMacHelper({ resourcesPath: join(root, "nowhere") })).toBeUndefined();
  });
});

describe("list_windows entries", () => {
  it("tells a blocked app's window, which has no title or frame, from a usable one", () => {
    expect(isBlockedMacWindow({ window_id: 1, pid: 2, app_id: "org.keepassxc.keepassxc", app_name: "KeePassXC", block_reason: "password-manager", blocked: "a password manager" })).toBe(true);
    expect(
      isBlockedMacWindow({
        window_id: 3, pid: 4, app_id: "com.apple.finder", app_name: "Finder", app_class: "file-manager", title: "Downloads",
        x: 0, y: 0, width: 800, height: 600, on_screen: true, minimized: false, frontmost_app: false,
      }),
    ).toBe(false);
  });
});
