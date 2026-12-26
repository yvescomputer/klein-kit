// Builds Klein's native helpers for Klein Computer:
//
// - Linux: klein-input, the agent desktop's virtual pointer
//   (klein-input/klein-input.c). It needs wayland-scanner, libwayland-client
//   (pkg-config) and a C compiler.
// - Linux: klein-screen, which shows and controls the user's own screen for
//   remote control (klein-screen/). It needs the same; the ffmpeg it encodes
//   with is only run, never linked.
// - Linux: klein-nnp, which starts the agent desktop with no_new_privs set
//   where util-linux's setpriv is missing (klein-nnp/klein-nnp.c). A C
//   compiler only.
// - macOS: "Klein Computer.app", the background computer-use helper
//   (klein-computer-mac/, a Swift package). It needs Swift and the macOS SDK:
//   Xcode, or just the Command Line Tools (xcode-select --install).
//
// When something is missing, or on another OS, it warns and skips that
// helper: the app still builds and Klein Computer reports what is unavailable.
//
//   node native/build-native.mjs [outDir]    (default: dist/native)
//
// prints the path of every helper it built, one per line.

import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const cflags = ["-O2", "-std=c11", "-D_POSIX_C_SOURCE=200809L", "-D_DEFAULT_SOURCE", "-Wall", "-Wextra", "-Wno-unused-parameter"];

async function tool(...args) {
  try {
    return (await run(args[0], args.slice(1))).stdout.trim();
  } catch {
    return undefined;
  }
}

/** Compiles a Wayland client from its C sources and the glue for its protocols. */
async function buildWaylandHelper(outDir, name, { protocols, without, flags: extra = [] }) {
  if (process.platform !== "linux") return undefined;
  if (process.env.KLEIN_SKIP_NATIVE === "1") {
    console.warn(`${name}: skipped (KLEIN_SKIP_NATIVE=1)`);
    return undefined;
  }
  const cc = process.env.CC || "cc";
  const missing = [];
  if ((await tool("wayland-scanner", "--version")) === undefined) missing.push("wayland-scanner");
  const flags = await tool("pkg-config", "--cflags", "--libs", "wayland-client");
  if (flags === undefined) missing.push("libwayland-client (pkg-config wayland-client)");
  if ((await tool(cc, "--version")) === undefined) missing.push(`a C compiler (${cc})`);
  if (missing.length > 0) {
    console.warn(`${name}: skipped, missing ${missing.join(", ")}; ${without}`);
    return undefined;
  }

  const source = join(here, name);
  const gen = await mkdtemp(join(tmpdir(), `${name}-`));
  try {
    const glue = await Promise.all(protocols.map(async (xml) => {
      const protocol = basename(xml, ".xml");
      const code = join(gen, `${protocol}-protocol.c`);
      await run("wayland-scanner", ["client-header", xml, join(gen, `${protocol}-client-protocol.h`)]);
      await run("wayland-scanner", ["private-code", xml, code]);
      return code;
    }));
    await mkdir(outDir, { recursive: true });
    const out = join(outDir, name);
    const code = (await readdir(source)).filter((file) => file.endsWith(".c")).sort();
    await run(cc, [
      ...cflags,
      `-I${gen}`,
      "-o",
      out,
      ...code.map((file) => join(source, file)),
      ...glue,
      ...flags.split(/\s+/).filter(Boolean),
      ...extra,
    ]);
    return out;
  } finally {
    await rm(gen, { recursive: true, force: true });
  }
}

const POINTER_PROTOCOL = join(here, "klein-input", "wlr-virtual-pointer-unstable-v1.xml");

/**
 * Returns the built binary's path, or undefined (with the reason on stderr)
 * when the helper is skipped. Never throws for a missing toolchain; a real
 * compile error in klein-input.c does throw.
 */
export function buildKleinInput(outDir) {
  return buildWaylandHelper(outDir, "klein-input", {
    protocols: [POINTER_PROTOCOL],
    without: "Klein Computer pointer input will be unavailable",
  });
}

/** Like buildKleinInput, for klein-screen. */
export async function buildKleinScreen(outDir) {
  const protocols = join(here, "klein-screen", "protocols");
  return buildWaylandHelper(outDir, "klein-screen", {
    protocols: [POINTER_PROTOCOL, ...(await readdir(protocols)).map((file) => join(protocols, file))],
    without: "this computer's screen can't be controlled from other devices",
    flags: ["-D_GNU_SOURCE", "-Wno-missing-field-initializers", "-lpthread", "-lm"],
  });
}

/** Like buildKleinInput, for klein-nnp. */
export async function buildKleinNnp(outDir) {
  if (process.platform !== "linux") return undefined;
  if (process.env.KLEIN_SKIP_NATIVE === "1") {
    console.warn("klein-nnp: skipped (KLEIN_SKIP_NATIVE=1)");
    return undefined;
  }
  const cc = process.env.CC || "cc";
  if ((await tool(cc, "--version")) === undefined) {
    console.warn(`klein-nnp: skipped, missing a C compiler (${cc}); Klein Computer will need setpriv (util-linux)`);
    return undefined;
  }
  await mkdir(outDir, { recursive: true });
  const out = join(outDir, "klein-nnp");
  await run(cc, [...cflags, "-o", out, join(here, "klein-nnp", "klein-nnp.c")]);
  return out;
}

export const MAC_HELPER_BUNDLE = "Klein Computer.app";

/** The architectures to build: KLEIN_MAC_ARCHS ("arm64 x86_64" for releases), else this Mac's own. */
export function macArchs(env = process.env, arch = process.arch) {
  const listed = (env.KLEIN_MAC_ARCHS ?? "").split(/[\s,]+/).filter(Boolean);
  if (listed.length > 0) return [...new Set(listed)];
  return [arch === "arm64" ? "arm64" : "x86_64"];
}

/**
 * Whether a failed `swift build` is a compile error in the helper's own
 * sources or manifest (which must fail the build), rather than a missing or
 * broken toolchain or SDK (which skips the helper with a warning).
 */
export function isSwiftCompileError(output) {
  return /\.swift:\d+:\d+: error:/.test(output);
}

/**
 * Builds klein-computer-mac for each of macArchs() and wraps it in
 * outDir/Klein Computer.app, a background-only bundle (LSUIElement) with its
 * own identifier, com.yvescomputer.klein.computer, so macOS lists
 * Accessibility and Screen Recording under "Klein Computer". Each
 * architecture is a plain `swift build --arch`, which works with the Command
 * Line Tools alone (several --arch flags in one build need Xcode's build
 * system); several are joined with lipo. The bundle is ad-hoc signed with that
 * identifier; electron-builder re-signs it with Klein's identity and hardened
 * runtime when it packages Klein.app (mac.extraFiles puts it in
 * Contents/Helpers).
 *
 * Returns the bundle's path, or undefined off macOS or without a usable
 * toolchain. A compile error in the helper throws.
 */
export async function buildKleinComputerMac(outDir) {
  if (process.platform !== "darwin") return undefined;
  if (process.env.KLEIN_SKIP_NATIVE === "1") {
    console.warn("klein-computer-mac: skipped (KLEIN_SKIP_NATIVE=1)");
    return undefined;
  }
  const skip = (why) => {
    console.warn(`klein-computer-mac: skipped, ${why}; Klein Computer will be unavailable on this Mac`);
    return undefined;
  };
  if ((await tool("swift", "--version")) === undefined) {
    return skip("missing Swift (install Xcode or the Command Line Tools: xcode-select --install)");
  }
  const pkg = join(here, "klein-computer-mac");
  // Each slice is copied out as it is built: SwiftPM's newer build system puts
  // every architecture's product in the same place (.build/out/Products/Release).
  const slicesDir = join(outDir, ".klein-computer-mac-slices");
  await rm(slicesDir, { recursive: true, force: true });
  await mkdir(slicesDir, { recursive: true });
  const slices = [];
  for (const arch of macArchs()) {
    const args = ["build", "-c", "release", "--package-path", pkg, "--product", "klein-computer-mac", "--arch", arch];
    try {
      await run("swift", args, { maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      const output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
      if (isSwiftCompileError(output)) throw error;
      return skip(`swift build --arch ${arch} failed (${output.trim().split("\n").pop() || error.message})`);
    }
    // Where this toolchain put it (.build/<arch>-apple-macosx/release before SwiftPM 6.2's build system).
    const { stdout } = await run("swift", [...args, "--show-bin-path"]);
    const slice = join(slicesDir, arch);
    await copyFile(join(stdout.toString().trim(), "klein-computer-mac"), slice);
    slices.push(slice);
  }
  const bundle = join(outDir, MAC_HELPER_BUNDLE);
  const binary = join(bundle, "Contents", "MacOS", "klein-computer-mac");
  await rm(bundle, { recursive: true, force: true });
  await mkdir(dirname(binary), { recursive: true });
  await copyFile(join(pkg, "Info.plist"), join(bundle, "Contents", "Info.plist"));
  if (slices.length === 1) await copyFile(slices[0], binary);
  else await run("lipo", ["-create", "-output", binary, ...slices]);
  await rm(slicesDir, { recursive: true, force: true });
  await run("codesign", ["--force", "--sign", "-", "--identifier", "com.yvescomputer.klein.computer", bundle]);
  return bundle;
}

/** Every helper; returns the paths of those built. */
export async function buildBrowserHost(outDir) {
  if (process.platform !== "darwin") return undefined;
  // Required for browser support in packaged Macs; fail the build if missing.
  await mkdir(outDir, { recursive: true });
  const binary = join(outDir, "klein-browser-host");
  await run("xcrun", ["clang", "-O2", "-Wall", "-Wextra", ...macArchs().flatMap((arch) => ["-arch", arch]), "-o", binary, join(here, "browser-host", "host.c")]);
  await run("codesign", ["--force", "--sign", "-", "--identifier", "com.yvescomputer.klein.browser-host", binary]);
  return binary;
}

/**
 * Builds island-blur.node, the blur behind the island's pills on macOS
 * (island-blur/island-blur.mm), to `outFile`. It ships inside dist/ (asar
 * unpacked, as every .node is) since main.js loads it. Returns its path, or
 * undefined off macOS; a compile error throws.
 */
export async function buildIslandBlur(outFile) {
  if (process.platform !== "darwin") return undefined;
  await mkdir(dirname(outFile), { recursive: true });
  await run("xcrun", [
    "clang++",
    "-std=c++17",
    "-fobjc-arc",
    "-O2",
    "-Wall",
    "-Wextra",
    "-bundle",
    "-undefined",
    "dynamic_lookup",
    "-framework",
    "AppKit",
    "-framework",
    "QuartzCore",
    ...macArchs().flatMap((arch) => ["-arch", arch]),
    "-o",
    outFile,
    join(here, "island-blur", "island-blur.mm"),
  ]);
  return outFile;
}

export async function buildNative(outDir) {
  const built = await Promise.all([buildKleinInput(outDir), buildKleinScreen(outDir), buildKleinNnp(outDir), buildKleinComputerMac(outDir), buildBrowserHost(outDir)]);
  return built.filter(Boolean);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  for (const out of await buildNative(resolve(process.argv[2] ?? "dist/native"))) console.log(out);
}
