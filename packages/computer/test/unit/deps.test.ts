import { describe, expect, it } from "vitest";
import { checkDependencies, isSupportedHyprland, parseHyprlandVersion } from "../../src/deps.js";
import type { CheckOptions } from "../../src/deps.js";
import type { Runner } from "../../src/proc.js";

const SIG = "efb5_1791219888_1202466744";

function machine(overrides: { binaryVersion?: string; hostVersion?: string; missing?: string[]; helper?: boolean; env?: NodeJS.ProcessEnv } = {}): CheckOptions {
  const run: Runner = async (file, args) => {
    if (args[0] === "--version") {
      return { stdout: Buffer.from(`Hyprland ${overrides.binaryVersion ?? "0.56.2"} built from branch v0.56.2`), stderr: "", code: 0 };
    }
    if (args.includes("version")) {
      return { stdout: Buffer.from(JSON.stringify({ version: overrides.hostVersion ?? "0.56.2" })), stderr: "", code: 0 };
    }
    // python3 -c "... from gi.repository import Atspi": libatspi's Python bindings.
    if (args[0] === "-c" && args[1]?.includes("Atspi")) {
      return { stdout: Buffer.alloc(0), stderr: "", code: overrides.missing?.includes("python-gobject") ? 1 : 0 };
    }
    throw new Error(`unexpected ${file} ${args.join(" ")}`);
  };
  return {
    platform: "linux",
    env: overrides.env ?? { HYPRLAND_INSTANCE_SIGNATURE: SIG, PATH: "/usr/bin" },
    run,
    which: async (name) => (overrides.missing?.includes(name) ? undefined : `/usr/bin/${name}`),
    a11yLauncher: async () => (overrides.missing?.includes("at-spi-bus-launcher") ? undefined : "/usr/lib/at-spi-bus-launcher"),
    ...(overrides.helper === false ? {} : { inputHelper: process.execPath }),
  };
}

describe("Hyprland versions", () => {
  it("parses --version and hyprctl output", () => {
    expect(parseHyprlandVersion("Hyprland 0.56.2 built from branch v0.56.2 at commit efb5")).toEqual({ major: 0, minor: 56, patch: 2 });
    expect(parseHyprlandVersion("0.57")).toEqual({ major: 0, minor: 57, patch: 0 });
    expect(parseHyprlandVersion("v0.41.2")).toEqual({ major: 0, minor: 41, patch: 2 });
    expect(parseHyprlandVersion("unknown")).toBeUndefined();
  });

  it("supports 0.56+ within 0.x only", () => {
    expect(isSupportedHyprland({ major: 0, minor: 56, patch: 0 })).toBe(true);
    expect(isSupportedHyprland({ major: 0, minor: 60, patch: 1 })).toBe(true);
    expect(isSupportedHyprland({ major: 0, minor: 55, patch: 9 })).toBe(false);
    expect(isSupportedHyprland({ major: 1, minor: 0, patch: 0 })).toBe(false);
  });
});

describe("checkDependencies", () => {
  it("is unavailable off Linux", async () => {
    const support = await checkDependencies({ platform: "darwin" });
    expect(support.available).toBe(false);
    expect(support.reason).toMatch(/Linux/);
  });

  it("is available with everything installed", async () => {
    const support = await checkDependencies(machine());
    expect(support).toMatchObject({ available: true, hostVersion: "0.56.2" });
    expect(support.dependencies.map((dep) => [dep.id, dep.found])).toEqual([
      ["hyprland", true],
      ["grim", true],
      ["wtype", true],
      ["wl-clipboard", true],
      ["dbus", true],
      ["setpriv", true],
      ["at-spi2-core", true],
      ["python-gobject", true],
      ["klein-input", true],
    ]);
  });

  it("lists what is missing with the install command, and stays available for optional pieces", async () => {
    const support = await checkDependencies(machine({ missing: ["grim", "wtype", "at-spi-bus-launcher"], helper: false }));
    expect(support.available).toBe(true);
    const missing = support.dependencies.filter((dep) => !dep.found);
    expect(missing.map((dep) => [dep.id, dep.install])).toEqual([
      ["grim", "sudo pacman -S grim"],
      ["wtype", "sudo pacman -S wtype"],
      ["at-spi2-core", "sudo pacman -S at-spi2-core"],
      ["klein-input", undefined],
    ]);
  });

  it("finds libatspi's Python bindings, which accessibility needs, or says how to install them", async () => {
    for (const missing of [["python-gobject"], ["python3"]]) {
      const support = await checkDependencies(machine({ missing }));
      expect(support.available).toBe(true);
      expect(support.dependencies.find((dep) => dep.id === "python-gobject")).toMatchObject({ found: false, install: "sudo pacman -S python-gobject" });
    }
  });

  it("needs a running, supported Hyprland and dbus-daemon", async () => {
    expect((await checkDependencies(machine({ env: { PATH: "/usr/bin" } }))).reason).toMatch(/not running/);
    expect((await checkDependencies(machine({ hostVersion: "0.55.0" }))).reason).toMatch(/0\.55\.0/);
    expect((await checkDependencies(machine({ hostVersion: "1.0.0" }))).available).toBe(false);
    const old = await checkDependencies(machine({ binaryVersion: "0.54.1" }));
    expect(old.available).toBe(false);
    expect(old.dependencies[0]).toMatchObject({ id: "hyprland", found: false, detail: "0.54.1 is not supported" });
    expect((await checkDependencies(machine({ missing: ["dbus-daemon"] }))).reason).toMatch(/dbus-daemon/);
  });

  it("needs setpriv, or the bundled klein-nnp in its place", async () => {
    const without = await checkDependencies(machine({ missing: ["setpriv"] }));
    expect(without.available).toBe(false);
    expect(without.reason).toMatch(/setpriv/);
    expect(without.dependencies.find((dep) => dep.id === "setpriv")).toMatchObject({ found: false, install: "sudo pacman -S util-linux" });
    const bundled = await checkDependencies({ ...machine({ missing: ["setpriv"] }), noNewPrivsHelper: process.execPath });
    expect(bundled.available).toBe(true);
    expect(bundled.dependencies.find((dep) => dep.id === "setpriv")).toMatchObject({ found: true, path: process.execPath });
  });
});
