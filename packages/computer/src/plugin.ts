// klein-hypr, Klein Computer's optional Hyprland plugin (apps/klein/native/
// klein-hypr): clicks, scrolls and keys in one of the user's own windows,
// sent to that app alone, without the user's cursor or focus.
//
// A plugin runs inside the user's compositor, so a bug in it can take the
// whole session down. Hence:
// - It is built on the user's machine against their Hyprland's headers, and
//   named after that build's commit; it refuses to start on any other build.
// - Before it is ever loaded into the user's Hyprland it passes a self-test in
//   a throwaway nested Hyprland (selfTest), for each build of Hyprland.
// - It is loaded only while the user has it turned on, and unloaded when they
//   turn it off or Klein quits.

import { execFile } from "node:child_process";
import { mkdir, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Hypr } from "./hypr.js";

const exec = promisify(execFile);

/** What a build is for: the Hyprland commit its headers came from. */
export interface PluginBuild {
  path: string;
  /** GIT_COMMIT_HASH of the headers it was built against. */
  hash: string;
}

export class PluginError extends Error {
  override name = "PluginError";
}

/** The compiler flags for the user's Hyprland headers, and which build they are. */
export async function hyprlandHeaders(): Promise<{ cflags: string[]; hash: string; version: string }> {
  const pkg = async (...args: string[]) => (await exec("pkg-config", args)).stdout.trim();
  let cflags: string;
  let version: string;
  try {
    cflags = await pkg("--cflags", "hyprland", "pixman-1", "libdrm");
    version = await pkg("--modversion", "hyprland");
  } catch {
    throw new PluginError("Hyprland's development headers aren't installed (pkg-config hyprland).");
  }
  const includes = cflags.split(/\s+/).filter((flag) => flag.startsWith("-I")).map((flag) => flag.slice(2));
  for (const dir of includes) {
    const header = await readFile(join(dir, "src", "version.h"), "utf8").catch(() => undefined);
    const hash = header && /GIT_COMMIT_HASH\s+"([0-9a-f]+)"/.exec(header)?.[1];
    if (hash) return { cflags: cflags.split(/\s+/).filter(Boolean), hash, version };
  }
  throw new PluginError("Hyprland's version.h wasn't found among its headers.");
}

/**
 * Builds the plugin for the installed Hyprland, into outDir, unless a build
 * for that commit is already there and newer than the source.
 */
export async function buildPlugin(options: { source: string; outDir: string; cxx?: string }): Promise<PluginBuild> {
  const { cflags, hash } = await hyprlandHeaders();
  const path = join(options.outDir, `klein-hypr-${hash.slice(0, 12)}.so`);
  const [built, source] = await Promise.all([stat(path).catch(() => undefined), stat(options.source)]);
  if (built && built.mtimeMs >= source.mtimeMs) return { path, hash };
  await mkdir(options.outDir, { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await exec(options.cxx ?? "g++", ["-std=c++2b", "-O2", "-shared", "-fPIC", "-o", temp, options.source, ...cflags], { maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    const detail = `${(error as { stderr?: string }).stderr ?? (error as Error).message}`.trim().split("\n").slice(-3).join(" ");
    throw new PluginError(`building klein-hypr failed: ${detail}`);
  }
  // Atomic: a Hyprland never loads a half-written file.
  await rename(temp, path);
  return { path, hash };
}

/** The plugin in one Hyprland: load, call, unload. */
export class HyprPlugin {
  constructor(
    readonly hypr: Hypr,
    readonly build: PluginBuild,
  ) {}

  async loaded(): Promise<boolean> {
    return (await this.hypr.request(["plugin", "list"]).catch(() => "")).includes("klein-hypr");
  }

  async load(): Promise<void> {
    if (await this.loaded()) return;
    const out = (await this.hypr.request(["plugin", "load", this.build.path])).trim();
    if (!(await this.loaded())) throw new PluginError(`Hyprland didn't load klein-hypr: ${out || "no reason given"}`);
    const version = await this.version();
    if (!version.endsWith(this.build.hash)) throw new PluginError(`klein-hypr answered "${version}", not the build for ${this.build.hash}`);
  }

  async unload(): Promise<void> {
    if (!(await this.loaded())) return;
    await this.hypr.request(["plugin", "unload", this.build.path]);
  }

  async version(): Promise<string> {
    return (await this.hypr.request(["kleinhypr", "version"])).trim();
  }

  /** A click at a point of the window's surface (logical px). */
  click(address: string, x: number, y: number, button: "left" | "right" | "middle" = "left", count = 1): Promise<void> {
    const code = { left: 272, right: 273, middle: 274 }[button];
    return this.#call(["click", address, String(Math.floor(x)), String(Math.floor(y)), String(code), String(count)]);
  }

  scroll(address: string, x: number, y: number, dx: number, dy: number): Promise<void> {
    return this.#call(["scroll", address, String(Math.floor(x)), String(Math.floor(y)), String(dx), String(dy)]);
  }

  /** Key presses: [xkb modifier mask, evdev key code] each. */
  keys(address: string, chords: ReadonlyArray<readonly [number, number]>): Promise<void> {
    return this.#call(["keys", address, ...chords.map(([mods, code]) => `${mods}:${code}`)]);
  }

  async #call(args: string[]): Promise<void> {
    // hyprctl exits non-zero on a reply that starts with "error", so the plugin's refusals come back as failures.
    const out = await this.hypr.request(["kleinhypr", ...args]).then(
      (reply) => reply.trim(),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        throw new PluginError((/failed: ([\s\S]*)$/.exec(message)?.[1] ?? message).trim().replace(/^error: /, ""));
      },
    );
    if (out !== "ok") throw new PluginError(out.replace(/^error: /, ""));
  }
}

/**
 * Loads the build into a throwaway nested Hyprland and runs it there: it
 * must load, answer for the right build, refuse a window that isn't there,
 * and unload. Only a build that passed is ever loaded into the user's.
 */
export async function selfTest(build: PluginBuild, nested: { hypr: Hypr }): Promise<void> {
  const plugin = new HyprPlugin(nested.hypr, build);
  await plugin.load();
  try {
    await plugin.click("0x1", 1, 1).then(
      () => {
        throw new PluginError("klein-hypr clicked a window that doesn't exist");
      },
      (error: unknown) => {
        if (!(error instanceof PluginError) || !/no such window/.test(error.message)) throw error;
      },
    );
    // Still answering after that: it didn't take the compositor down.
    await nested.hypr.request(["version"]);
  } finally {
    await plugin.unload();
  }
}
