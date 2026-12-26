import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScreenHost } from "../../src/index.js";

const native = fileURLToPath(new URL("../../../../apps/klein/native/", import.meta.url));
const works = (command: string, ...args: string[]) => {
  try {
    execFileSync(command, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const cc = process.env["CC"] || "cc";
const buildable = process.platform === "linux" && process.env["KLEIN_SKIP_NATIVE"] !== "1" &&
  works(cc, "--version") && works("wayland-scanner", "--version") && works("pkg-config", "wayland-client");

// What klein-screen does with a compositor is in test/gui/remote-screen.gui.test.ts.
describe.skipIf(!buildable)("klein-screen", () => {
  let dir: string;
  let helper: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "klein-screen-"));
    helper = execFileSync(process.execPath, [join(native, "build-native.mjs"), dir], { encoding: "utf8" }).split("\n").find((line) => line.endsWith("/klein-screen"))!;
    expect(helper).toBe(join(dir, "klein-screen"));
  }, 60_000);
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("reads every pixel format and orientation, and knows its keys", () => {
    const out = join(dir, "parts");
    const source = join(native, "klein-screen");
    execFileSync(cc, ["-O2", "-std=c11", "-D_GNU_SOURCE", "-fsanitize=address,undefined", `-I${source}`, "-o", out,
      fileURLToPath(new URL("../fixtures/klein-screen-parts.c", import.meta.url)), join(source, "picture.c"), join(source, "keys.c"), "-lpthread", "-lm"]);
    const { status, stdout, stderr } = spawnSync(out, { encoding: "utf8" });
    expect(stdout + stderr).toBe("");
    expect(status).toBe(0);
  }, 60_000);

  it("says that nobody is signed in where there is no desktop", async () => {
    // Nothing in this runtime dir, so it can't find a real one.
    const env = { XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: "none", DISPLAY: "" };
    const host = createScreenHost({ helper });
    expect(await host.status({ env })).toEqual({ platform: "linux", available: false, unavailable: "no-screen", message: expect.any(String), locked: false, displays: [] });
  });
});
