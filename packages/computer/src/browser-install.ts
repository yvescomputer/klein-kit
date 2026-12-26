// Setting up the Klein extension's native-messaging host for the user's
// browsers on Linux, macOS and Windows, from Settings > Computer > Browser.
//
// - a launcher, ~/.local/share/klein/browser/klein-browser-host, that runs
//   browser-host.mjs with Klein's own binary as Node (a host manifest names
//   one executable and no arguments or environment);
// - the host manifest, dev.klein.browser.json, in the NativeMessagingHosts
//   dir of each Chromium-family browser that has a profile here, allowing
//   only the Klein extension's id;
// - a copy of the extension at ~/.local/share/klein/browser/extension, which
//   the user loads once ("Load unpacked"): a path that outlives Klein's own
//   install dir changing on an update.
//
// Klein refreshes all three at startup once they exist, so the paths follow
// a moved or updated Klein. Nothing is written for a browser the user does
// not have, and removing it all is one call.

import { constants } from "node:fs";
import { access, chmod, cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "./lua-escape.js";
import { BROWSER_EXTENSION_ID, BROWSER_HOST_NAME } from "./browser-hub.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
type Browser = (typeof BROWSERS)[number];

const MAC_CONFIG: Record<string, string> = {
  chromium: "Chromium", chrome: "Google/Chrome", "chrome-beta": "Google/Chrome Beta", "chrome-dev": "Google/Chrome Dev",
  brave: "BraveSoftware/Brave-Browser", edge: "Microsoft Edge", vivaldi: "Vivaldi",
};
const WIN_CONFIG: Record<string, string> = {
  chromium: "Chromium/User Data", chrome: "Google/Chrome/User Data", "chrome-beta": "Google/Chrome Beta/User Data", "chrome-dev": "Google/Chrome Dev/User Data",
  brave: "BraveSoftware/Brave-Browser/User Data", edge: "Microsoft/Edge/User Data", vivaldi: "Vivaldi/User Data",
};
const WIN_REGISTRY: Record<string, string> = {
  chromium: "Chromium", chrome: "Google\\Chrome", "chrome-beta": "Google\\Chrome", "chrome-dev": "Google\\Chrome",
  brave: "BraveSoftware\\Brave-Browser", edge: "Microsoft\\Edge", vivaldi: "Vivaldi",
};
const MAC_APPS: Record<string, string> = {
  chromium: "Chromium", chrome: "Google Chrome", "chrome-beta": "Google Chrome Beta", "chrome-dev": "Google Chrome Dev",
  brave: "Brave Browser", edge: "Microsoft Edge", vivaldi: "Vivaldi",
};

function profilePath(paths: BrowserInstallPaths, browser: Browser): string {
  return join(paths.configHome, (paths.platform === "darwin" ? MAC_CONFIG[browser.id] : paths.platform === "win32" ? WIN_CONFIG[browser.id] : browser.config)!);
}

function registryKey(browser: Browser): string {
  return `HKCU\\Software\\${WIN_REGISTRY[browser.id]}\\NativeMessagingHosts\\${BROWSER_HOST_NAME}`;
}

async function registeredManifest(browser: Browser): Promise<string | undefined> {
  const result = await run("reg.exe", ["query", registryKey(browser), "/ve"], { windowsHide: true }).catch(() => undefined);
  return result?.stdout.match(/\bREG_SZ\s+([^\r\n]+)/)?.[1]?.trim();
}

/** Open extensions in the selected browser without relying on Linux command names. */
export function browserLaunch(browserId: string, platform = process.platform): { command: string; args: string[] } {
  const browser = BROWSERS.find((entry) => entry.id === browserId);
  if (!browser) throw new Error(`unknown browser ${browserId}`);
  if (platform === "darwin") return { command: "/usr/bin/open", args: ["-a", MAC_APPS[browser.id]!, "chrome://extensions/"] };
  if (platform === "win32") {
    const relative: Record<string, string> = {
      chromium: "Chromium/Application/chrome.exe", chrome: "Google/Chrome/Application/chrome.exe", "chrome-beta": "Google/Chrome Beta/Application/chrome.exe",
      "chrome-dev": "Google/Chrome Dev/Application/chrome.exe", brave: "BraveSoftware/Brave-Browser/Application/brave.exe",
      edge: "Microsoft/Edge/Application/msedge.exe", vivaldi: "Vivaldi/Application/vivaldi.exe",
    };
    // Resolved against existing files by the caller; no shell or PATH lookup.
    return { command: relative[browser.id]!, args: ["chrome://extensions/"] };
  }
  return { command: browser.command, args: ["chrome://extensions/"] };
}

/** Chromium-family browsers: their name and config dir under ~/.config. */
export const BROWSERS: ReadonlyArray<{ id: string; name: string; config: string; command: string }> = [
  { id: "chromium", name: "Chromium", config: "chromium", command: "chromium" },
  { id: "chrome", name: "Google Chrome", config: "google-chrome", command: "google-chrome-stable" },
  { id: "chrome-beta", name: "Google Chrome Beta", config: "google-chrome-beta", command: "google-chrome-beta" },
  { id: "chrome-dev", name: "Google Chrome Dev", config: "google-chrome-unstable", command: "google-chrome-unstable" },
  { id: "brave", name: "Brave", config: "BraveSoftware/Brave-Browser", command: "brave" },
  { id: "edge", name: "Microsoft Edge", config: "microsoft-edge", command: "microsoft-edge-stable" },
  { id: "vivaldi", name: "Vivaldi", config: "vivaldi", command: "vivaldi-stable" },
];

export interface BrowserInstallPaths {
  platform?: NodeJS.Platform;
  /** Browser profiles' parent: ~/.config, macOS Application Support, or LOCALAPPDATA. */
  configHome: string;
  /** Klein's per-user connector and extension directory. */
  dataDir: string;
}

export function browserInstallPaths(env: NodeJS.ProcessEnv = process.env, platform = process.platform): BrowserInstallPaths {
  const home = homedir();
  if (platform === "darwin") return { platform, configHome: join(home, "Library", "Application Support"), dataDir: join(home, "Library", "Application Support", "Klein", "browser") };
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return { platform, configHome: local, dataDir: join(local, "Klein", "browser") };
  }
  return {
    platform,
    configHome: env["XDG_CONFIG_HOME"] || join(home, ".config"),
    dataDir: join(env["XDG_DATA_HOME"] || join(home, ".local", "share"), "klein", "browser"),
  };
}

export interface BrowserSetup {
  /** Browsers with a profile here, and whether the host is set up for each. */
  browsers: Array<{ id: string; name: string; command: string; installed: boolean }>;
  /** The folder to load in the browser (Load unpacked), once copied. */
  extensionDir: string;
  /** The extension copy's version, once copied. */
  extensionVersion?: string;
  /** Whether the host is set up for any browser. */
  setUp: boolean;
}

export interface InstallOptions {
  /** Standalone macOS relay; never runs Klein.app as Node (its fuse is off). */
  nativeHost?: string;
  /** What runs browser-host.mjs as Node: Klein's own binary. */
  runtime: string;
  /** browser-host.mjs (outside the asar when packaged). */
  hostScript: string;
  /** The extension's source folder (resources/browser-extension). */
  extensionSource: string;
  paths?: BrowserInstallPaths;
}

async function exists(path: string): Promise<boolean> {
  return access(path, constants.F_OK).then(
    () => true,
    () => false,
  );
}

function manifestPath(paths: BrowserInstallPaths, config: string): string {
  if (paths.platform === "win32") return join(paths.dataDir, `${BROWSER_HOST_NAME}.json`);
  return join(paths.configHome, config, "NativeMessagingHosts", `${BROWSER_HOST_NAME}.json`);
}

function launcherPath(paths: BrowserInstallPaths): string {
  return join(paths.dataDir, paths.platform === "win32" ? "klein-browser-host.cmd" : "klein-browser-host");
}

async function extensionVersion(dir: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

/** What is set up now. */
export async function browserSetup(paths = browserInstallPaths()): Promise<BrowserSetup> {
  const browsers: BrowserSetup["browsers"] = [];
  for (const browser of BROWSERS) {
    if (!(await exists(profilePath(paths, browser)))) continue;
    let installed = await exists(manifestPath(paths, paths.platform === "darwin" ? MAC_CONFIG[browser.id]! : browser.config));
    if (installed && paths.platform === "win32") {
      installed = (await registeredManifest(browser))?.toLowerCase() === manifestPath(paths, browser.config).toLowerCase();
    }
    browsers.push({ id: browser.id, name: browser.name, command: browser.command, installed });
  }
  const extensionDir = join(paths.dataDir, "extension");
  const version = await extensionVersion(extensionDir);
  return {
    browsers,
    extensionDir,
    ...(version ? { extensionVersion: version } : {}),
    setUp: browsers.some((browser) => browser.installed),
  };
}

/**
 * Writes the launcher, the extension copy and a host manifest for every
 * browser with a profile here. Idempotent; returns what is set up after.
 */
export async function installBrowserHost(options: InstallOptions): Promise<BrowserSetup> {
  const paths = options.paths ?? browserInstallPaths();
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  const launcher = launcherPath(paths);
  if (paths.platform === "darwin") {
    if (!options.nativeHost) throw new Error("This build is missing the macOS browser host. Rebuild Klein with the macOS Command Line Tools.");
    // Keep the signed binary inside Klein.app; only the launcher lives in user data.
    await access(options.nativeHost, constants.X_OK);
    await writeFile(launcher, `#!/bin/sh\nexec ${shellQuote(options.nativeHost)}\n`, { mode: 0o755 });
  } else if (paths.platform === "win32") {
    const quote = (value: string) => {
      if (/[\r\n"\0]/.test(value)) throw new Error("Invalid native host path");
      return `"${value.replace(/%/g, "%%")}"`;
    };
    await writeFile(launcher, `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n${quote(options.runtime)} ${quote(options.hostScript)}\r\n`);
  } else {
    await writeFile(launcher, `#!/bin/sh\n# Written by Klein: the Klein browser extension's native-messaging host.\nELECTRON_RUN_AS_NODE=1 exec ${shellQuote(options.runtime)} ${shellQuote(options.hostScript)} "$@"\n`, { mode: 0o755 });
  }
  if (paths.platform !== "win32") await chmod(launcher, 0o755);
  await copyExtension(options.extensionSource, join(paths.dataDir, "extension"));
  const manifest = `${JSON.stringify(
    {
      name: BROWSER_HOST_NAME,
      description: "Klein: lets Klein's agents use this browser through the Klein extension",
      path: launcher,
      type: "stdio",
      allowed_origins: [`chrome-extension://${BROWSER_EXTENSION_ID}/`],
    },
    null,
    2,
  )}\n`;
  for (const browser of BROWSERS) {
    if (!(await exists(profilePath(paths, browser)))) continue;
    const path = manifestPath(paths, paths.platform === "darwin" ? MAC_CONFIG[browser.id]! : browser.config);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, manifest);
    if (paths.platform === "win32") await run("reg.exe", ["add", registryKey(browser), "/ve", "/t", "REG_SZ", "/d", path, "/f"], { windowsHide: true });
  }
  return browserSetup(paths);
}

/** Refreshes an existing setup (Klein moved or updated); does nothing when the user never set it up. */
export async function refreshBrowserHost(options: InstallOptions): Promise<BrowserSetup> {
  const paths = options.paths ?? browserInstallPaths();
  const setup = await browserSetup(paths);
  return setup.setUp ? installBrowserHost({ ...options, paths }) : setup;
}

/** Removes the host manifests, the launcher and the extension copy. */
export async function uninstallBrowserHost(paths = browserInstallPaths()): Promise<BrowserSetup> {
  for (const browser of BROWSERS) {
    if (paths.platform === "win32") {
      const registered = await registeredManifest(browser);
      if (registered?.toLowerCase() === manifestPath(paths, browser.config).toLowerCase()) {
        await run("reg.exe", ["delete", registryKey(browser), "/f"], { windowsHide: true });
      }
    } else await rm(manifestPath(paths, paths.platform === "darwin" ? MAC_CONFIG[browser.id]! : browser.config), { force: true });
  }
  await rm(paths.dataDir, { recursive: true, force: true });
  return browserSetup(paths);
}

/** Replaces the copy when the source differs (its version, or any file being newer). */
async function copyExtension(source: string, target: string): Promise<void> {
  const [from, to] = await Promise.all([extensionVersion(source), extensionVersion(target)]);
  if (from !== undefined && from === to && !(await newerFiles(source, target))) return;
  await rm(target, { recursive: true, force: true });
  await cp(source, target, { recursive: true });
}

async function newerFiles(source: string, target: string): Promise<boolean> {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      if (await newerFiles(from, to)) return true;
      continue;
    }
    const [a, b] = await Promise.all([stat(from), stat(to).catch(() => undefined)]);
    if (!b || a.size !== b.size || a.mtimeMs > b.mtimeMs) return true;
  }
  return false;
}
