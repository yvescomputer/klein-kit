import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { capture, grimArgs, imageSize } from "../../src/capture.js";
import { keyComboArgs, Pointer, pointerLine, pressKeys, typeText } from "../../src/input.js";
import type { Runner, RunOptions } from "../../src/proc.js";
import { assertAgentSocket } from "../../src/socket.js";

const posix = process.platform !== "win32";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function recorder(stdout: Buffer = Buffer.alloc(0), code = 0) {
  const calls: Array<{ file: string; args: readonly string[]; options: RunOptions | undefined }> = [];
  const run: Runner = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout, stderr: code === 0 ? "" : "boom", code };
  };
  return { run, calls };
}

function withUserDisplay<T>(display: string, fn: () => T): T {
  const previous = process.env.WAYLAND_DISPLAY;
  process.env.WAYLAND_DISPLAY = display;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = previous;
  }
}

describe("assertAgentSocket", () => {
  it("refuses the user's own display and anything that is not a socket name", () => {
    withUserDisplay("wayland-1", () => {
      expect(() => assertAgentSocket("wayland-1")).toThrow(/user's display/);
      expect(() => assertAgentSocket("wayland-4")).not.toThrow();
      expect(() => assertAgentSocket("wayland-4", ["wayland-4"])).toThrow(/user's display/);
      for (const bad of ["", "-o", "wayland", "../x", "wayland-1;id"]) expect(() => assertAgentSocket(bad)).toThrow(TypeError);
    });
  });

  it("treats the user's runtime dir path as the same socket, but not a private dir's", () => {
    const previous = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = "/run/user/1000";
    try {
      withUserDisplay("wayland-1", () => {
        expect(() => assertAgentSocket("/run/user/1000/wayland-1")).toThrow(/user's display/);
        expect(() => assertAgentSocket("/run/user/1000/klein-computer/ab/rt/wayland-1")).not.toThrow();
      });
    } finally {
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
    }
  });
});

describe("capture", () => {
  it("builds grim arguments per format", () => {
    expect(grimArgs()).toEqual(["-t", "jpeg", "-q", "75", "-"]);
    expect(grimArgs({ format: "ppm" })).toEqual(["-t", "ppm", "-"]);
    expect(grimArgs({ format: "png", scale: 0.5, cursor: true })).toEqual(["-t", "png", "-l", "1", "-s", "0.5", "-c", "-"]);
    expect(grimArgs({ region: { x: 10, y: 20, width: 300, height: 200 }, quality: 90 })).toEqual([
      "-t", "jpeg", "-q", "90", "-g", "10,20 300x200", "-",
    ]);
    expect(() => grimArgs({ quality: 0 })).toThrow();
    expect(() => grimArgs({ region: { x: -1, y: 0, width: 1, height: 1 } })).toThrow();
    expect(() => grimArgs({ scale: 0 })).toThrow();
  });

  it("runs grim on the desktop's socket with a clean environment", async () => {
    const { run, calls } = recorder(Buffer.from("img"));
    await withUserDisplay("wayland-1", async () => {
      const previous = process.env.DISPLAY;
      process.env.DISPLAY = ":0";
      try {
        expect((await capture("wayland-5", { run })).toString()).toBe("img");
      } finally {
        if (previous === undefined) delete process.env.DISPLAY;
        else process.env.DISPLAY = previous;
      }
    });
    expect(calls[0]!.options?.env?.WAYLAND_DISPLAY).toBe("wayland-5");
    expect(calls[0]!.options?.env?.DISPLAY).toBeUndefined();
    await withUserDisplay("wayland-1", () => expect(capture("wayland-1", { run })).rejects.toThrow(/user's display/));
    // The host instance's socket, as the desktop passes it, is refused the same way.
    await withUserDisplay("wayland-1", () =>
      expect(capture("wayland-2", { run, userSockets: ["wayland-2"] })).rejects.toThrow(/user's display/),
    );
    expect(calls).toHaveLength(1);
  });

  it("explains timeouts and failures", async () => {
    await expect(capture("wayland-9", { run: recorder(Buffer.alloc(0), 1).run })).rejects.toThrow(/boom/);
    const timedOut: Runner = async () => ({ stdout: Buffer.alloc(0), stderr: "", code: null });
    await expect(capture("wayland-9", { run: timedOut })).rejects.toThrow(/timed out/);
  });

  it("reads image sizes from PNG, JPEG and PPM headers", () => {
    const png = Buffer.alloc(33);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(0x0d0a1a0a, 4);
    png.write("IHDR", 12, "latin1");
    png.writeUInt32BE(1280, 16);
    png.writeUInt32BE(800, 20);
    expect(imageSize(png)).toEqual({ width: 1280, height: 800 });

    // SOI, APP0 (len 16), DHT stub (len 4), SOF0 with 800x1280.
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0), 0xff, 0xc4, 0x00, 0x04, 0x00, 0x00,
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x05, 0x00, 0x03, ...new Array(9).fill(0),
    ]);
    expect(imageSize(jpeg)).toEqual({ width: 1280, height: 800 });

    expect(imageSize(Buffer.from("P6\n1440 900\n255\n\0\0\0"))).toEqual({ width: 1440, height: 900 });
    expect(imageSize(Buffer.from("P6\n# comment\n1920 1080\n255\n"))).toEqual({ width: 1920, height: 1080 });
    expect(imageSize(Buffer.from("nope"))).toBeUndefined();
  });
});

describe("pointer protocol", () => {
  it("formats validated commands", () => {
    expect(pointerLine({ type: "move", x: 10, y: 20 })).toBe("move 10 20");
    expect(pointerLine({ type: "click" })).toBe("click left 1");
    expect(pointerLine({ type: "click", button: "right", count: 2 })).toBe("click right 2");
    expect(pointerLine({ type: "down", button: "middle" })).toBe("down middle");
    expect(pointerLine({ type: "up" })).toBe("up left");
    expect(pointerLine({ type: "scroll", dx: 0, dy: -3 })).toBe("scroll 0 -3");
    expect(pointerLine({ type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } })).toBe("drag 1 2 3 4 left");
  });

  it("rejects out-of-desktop points and odd values", () => {
    expect(() => pointerLine({ type: "move", x: 1280, y: 0 }, 1280, 800)).toThrow(RangeError);
    expect(() => pointerLine({ type: "move", x: -1, y: 0 })).toThrow(RangeError);
    expect(() => pointerLine({ type: "move", x: 1.5, y: 0 })).toThrow(RangeError);
    expect(() => pointerLine({ type: "click", count: 4 })).toThrow(RangeError);
    expect(() => pointerLine({ type: "click", button: "left\nmove 0 0" as never })).toThrow(RangeError);
    expect(() => pointerLine({ type: "scroll", dx: 0, dy: 1000 })).toThrow(RangeError);
  });

  it.skipIf(!posix)("talks to a helper line by line and tracks the agent's cursor", async () => {
    const dir = await mkdtemp(join(tmpdir(), "klein-input-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const log = join(dir, "log");
    const helper = join(dir, "fake-input");
    await writeFile(
      helper,
      [
        "#!/bin/sh",
        `[ "$WAYLAND_DISPLAY" = wayland-9 ] || { echo "err wrong display"; exit 1; }`,
        "echo 'ready 1280 800'",
        "while read -r line; do",
        `  echo "$line" >> '${log}'`,
        '  case "$line" in click\\ right*) echo "err no right clicks here" ;; *) echo ok ;; esac',
        "done",
      ].join("\n"),
    );
    await chmod(helper, 0o755);
    const pointer = await withUserDisplay("wayland-1", () => Pointer.start(helper, "wayland-9"));
    expect([pointer.width, pointer.height]).toEqual([1280, 800]);
    await pointer.click({ x: 100, y: 200 });
    await expect(pointer.click(undefined, { button: "right" })).rejects.toThrow(/no right clicks/);
    await pointer.drag({ x: 1, y: 1 }, { x: 50, y: 60 });
    await expect(pointer.move(1280, 0)).rejects.toThrow(RangeError);
    expect(pointer.position).toEqual({ x: 50, y: 60 });
    await pointer.close();
    expect(pointer.closed).toBe(true);
    await expect(pointer.move(1, 1)).rejects.toThrow(/exited/);
    expect(await readFile(log, "utf8")).toBe("move 100 200\nclick left 1\nclick right 1\ndrag 1 1 50 60 left\n");
    await withUserDisplay("wayland-9", () => expect(Pointer.start(helper, "wayland-9")).rejects.toThrow(/user's display/));
  });
});

describe.skipIf(!posix)("the pointer helper's lifecycle", () => {
  async function fakeHelper(body: string): Promise<{ helper: string; log: string }> {
    const dir = await mkdtemp(join(tmpdir(), "klein-input-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const helper = join(dir, "fake-input");
    const log = join(dir, "log");
    await writeFile(helper, `#!/bin/sh\nLOG='${log}'\n${body}\n`);
    await chmod(helper, 0o755);
    return { helper, log };
  }

  it("reports the helper's own last words when it exits before ready", async () => {
    const { helper } = await fakeHelper('echo "err compositor has no zwlr_virtual_pointer_manager_v1"; exit 1');
    // Its stdout may still be unread when "exit" fires; this used to lose the message.
    for (let i = 0; i < 20; i++) {
      await expect(Pointer.start(helper, "wayland-9")).rejects.toThrow("klein-input: compositor has no zwlr_virtual_pointer_manager_v1");
    }
  });

  it("names stderr when the helper dies without a word", async () => {
    const { helper } = await fakeHelper('echo "wl_display: protocol error" >&2; exit 2');
    await expect(Pointer.start(helper, "wayland-9")).rejects.toThrow(/exited \(2\) before it was ready: wl_display: protocol error/);
  });

  it("keeps an answer the helper gave just before exiting", async () => {
    const { helper } = await fakeHelper("echo 'ready 100 100'; read -r line; echo ok; exit 0");
    for (let i = 0; i < 10; i++) {
      const pointer = await Pointer.start(helper, "wayland-9");
      await expect(pointer.move(1, 1)).resolves.toBeUndefined();
      await pointer.close();
    }
  });

  it("gives up on a command the helper never answers, and ends the helper", async () => {
    const { helper } = await fakeHelper("echo 'ready 100 100'; exec sleep 300");
    const pointer = await Pointer.start(helper, "wayland-9", { commandTimeoutMs: 100 });
    const pid = pointer.pid!;
    const first = pointer.move(2, 2);
    const queued = pointer.move(1, 1);
    await expect(first).rejects.toThrow(/did not answer "move 2 2" within 100 ms/);
    // Everything queued behind it fails too, rather than waiting forever.
    await expect(queued).rejects.toThrow(/did not answer/);
    expect(pointer.closed).toBe(true);
    await pointer.close();
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("never splits a move-and-click between callers", async () => {
    // Answers slowly, so a second caller has every chance to cut in.
    const { helper, log } = await fakeHelper(
      "echo 'ready 100 100'; while read -r line; do echo \"$line\" >> \"$LOG\"; sleep 0.03; echo ok; done",
    );
    const pointer = await Pointer.start(helper, "wayland-9");
    await Promise.all([pointer.click({ x: 10, y: 10 }), pointer.move(50, 50), pointer.scroll(0, 1, { x: 20, y: 20 }), pointer.move(60, 60)]);
    expect(await readFile(log, "utf8")).toBe("move 10 10\nclick left 1\nmove 50 50\nmove 20 20\nscroll 0 1\nmove 60 60\n");
    expect(pointer.position).toEqual({ x: 60, y: 60 });
    await pointer.close();
  });
});

describe("keyboard", () => {
  it("turns chords into wtype modifier sequences", () => {
    expect(keyComboArgs("Return")).toEqual(["-k", "Return"]);
    expect(keyComboArgs("enter")).toEqual(["-k", "Return"]);
    expect(keyComboArgs("ctrl+l")).toEqual(["-M", "ctrl", "-k", "l", "-m", "ctrl"]);
    expect(keyComboArgs("ctrl+shift+t")).toEqual(["-M", "ctrl", "-M", "shift", "-k", "t", "-m", "shift", "-m", "ctrl"]);
    expect(keyComboArgs("cmd+f5")).toEqual(["-M", "logo", "-k", "F5", "-m", "logo"]);
    expect(keyComboArgs("ctrl++")).toEqual(["-M", "ctrl", "-k", "plus", "-m", "ctrl"]);
    expect(keyComboArgs("ctrl+/")).toEqual(["-M", "ctrl", "-k", "slash", "-m", "ctrl"]);
    expect(keyComboArgs("alt+Page_Down")).toEqual(["-M", "alt", "-k", "Page_Down", "-m", "alt"]);
  });

  it("rejects unknown modifiers and keys that could become options", () => {
    expect(() => keyComboArgs("hyper+x")).toThrow(/modifier/);
    expect(() => keyComboArgs("-M")).toThrow(/key/);
    expect(() => keyComboArgs("")).toThrow();
    expect(() => keyComboArgs("ctrl+a b")).toThrow();
  });

  it("types text through stdin so it is never parsed as options", async () => {
    const { run, calls } = recorder();
    await withUserDisplay("wayland-1", () => typeText("wayland-3", "-M ctrl héllo ✓", { run }));
    expect(calls[0]!.args).toEqual(["-"]);
    expect(calls[0]!.options?.input).toBe("-M ctrl héllo ✓");
    expect(calls[0]!.options?.env?.WAYLAND_DISPLAY).toBe("wayland-3");
    await withUserDisplay("wayland-1", () => pressKeys("wayland-3", "ctrl+c", { run }));
    expect(calls[1]!.args).toEqual(["-M", "ctrl", "-k", "c", "-m", "ctrl"]);
    await withUserDisplay("wayland-3", () => expect(typeText("wayland-3", "x", { run })).rejects.toThrow(/user's display/));
  });
});
