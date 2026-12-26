// What Klein Computer needs on this machine, and what to install when it is
// missing. Settings shows the result as a checklist; tools that depend on a
// missing piece report MISSING_DEPENDENCY instead of falling back to the
// user's seat.

import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { Hypr, hostInstance } from "./hypr.js";
import { findExecutable, runFile } from "./proc.js";
import type { Runner } from "./proc.js";

export interface HyprlandVersion {
  major: number;
  minor: number;
  patch: number;
}

/** "Hyprland 0.56.2 built from branch ..." or "0.56.2" → {0, 56, 2}. */
export function parseHyprlandVersion(text: string): HyprlandVersion | undefined {
  const match = /(?:^|\s|v)(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) };
}

/**
 * The agent desktop relies on 0.56's Lua API (hl.exec_cmd rules, hl.dsp.*)
 * and its exec-rule behaviour. Older releases lack them; a new major may
 * change them, so it stays disabled until verified.
 */
export function isSupportedHyprland(version: HyprlandVersion): boolean {
  return version.major === 0 && version.minor >= 56;
}

export const MIN_HYPRLAND = "0.56";

export type DependencyId =
  | "hyprland"
  | "grim"
  | "wtype"
  | "wl-clipboard"
  | "dbus"
  | "setpriv"
  | "at-spi2-core"
  | "python-gobject"
  | "klein-input";

export interface DependencyStatus {
  id: DependencyId;
  label: string;
  found: boolean;
  path?: string;
  /** Version or the reason it is unusable. */
  detail?: string;
  /** What stops working without it. */
  needed: string;
  /** e.g. "sudo pacman -S grim"; absent for things only reinstalling Klein fixes. */
  install?: string;
}

export interface ComputerSupport {
  /** The agent desktop can run at all (Linux, Hyprland ≥ 0.56 running, dbus-daemon, setpriv or klein-nnp). */
  available: boolean;
  /** Why not, in one sentence for the settings page. */
  reason?: string;
  hostVersion?: string;
  dependencies: DependencyStatus[];
  /**
   * macOS: the helper (Klein Computer.app) and its permissions, which
   * stand in for the dependencies there. Absent on Linux.
   */
  macos?: {
    /** This build has the helper. */
    helper: boolean;
    accessibility: boolean;
    screenRecording: boolean;
    /** The helper's version. */
    version?: string;
  };
}

const A11Y_LAUNCHERS = [
  "/usr/lib/at-spi-bus-launcher",
  "/usr/libexec/at-spi-bus-launcher",
  "/usr/lib/at-spi2-core/at-spi-bus-launcher",
  "/usr/lib/x86_64-linux-gnu/at-spi2-core/at-spi-bus-launcher",
  "/usr/lib/aarch64-linux-gnu/at-spi2-core/at-spi-bus-launcher",
];

/** at-spi-bus-launcher is not on PATH; it lives in a distro-specific libexec dir. */
const A11Y_REGISTRIES = A11Y_LAUNCHERS.map((launcher) => launcher.replace(/at-spi-bus-launcher$/, "at-spi2-registryd"));

/**
 * at-spi2-registryd, which an agent desktop starts on its own a11y bus: the
 * bus would activate it through the user's systemd (dbus-broker), which a
 * private bus must never reach.
 */
export function findA11yRegistry(candidates: readonly string[] = A11Y_REGISTRIES): Promise<string | undefined> {
  return findA11yLauncher(candidates);
}

export async function findA11yLauncher(candidates: readonly string[] = A11Y_LAUNCHERS): Promise<string | undefined> {
  const results = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        return undefined;
      }
    }),
  );
  return results.find((path) => path !== undefined);
}

export interface CheckOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Path of the bundled klein-input helper (resources/native/klein-input when packaged). */
  inputHelper?: string;
  /** Path of the bundled klein-nnp helper, the stand-in for setpriv (resources/native/klein-nnp). */
  noNewPrivsHelper?: string;
  run?: Runner;
  which?: (name: string) => Promise<string | undefined>;
  a11yLauncher?: () => Promise<string | undefined>;
}

const pacman = (pkg: string) => `sudo pacman -S ${pkg}`;

async function executable(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    await access(path, constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}

export async function checkDependencies(options: CheckOptions = {}): Promise<ComputerSupport> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== "linux") {
    return { available: false, reason: "Private agent desktops require Linux with Hyprland. Browser access is available separately through the Klein extension.", dependencies: [] };
  }
  const run = options.run ?? runFile;
  const which = options.which ?? ((name: string) => findExecutable(name, env.PATH ?? ""));
  const tools: Array<[DependencyId, string, string, string]> = [
    ["grim", "grim", "screenshots", "grim"],
    ["wtype", "wtype", "typing and key presses", "wtype"],
    ["wl-clipboard", "wl-copy", "the agent desktop's clipboard", "wl-clipboard"],
    ["dbus", "dbus-daemon", "app isolation (the private session bus)", "dbus"],
  ];
  const signature = hostInstance(env);

  // Run all independent binary, subprocess, and compositor probes concurrently.
  const [hyprland, toolDeps, setpriv, launcher, pythonDep, helper, hostVersion] = await Promise.all([
    (async (): Promise<DependencyStatus> => {
      const hyprlandPath = await which("Hyprland");
      let status: DependencyStatus = {
        id: "hyprland",
        label: `Hyprland ${MIN_HYPRLAND} or newer`,
        found: false,
        needed: "the agent desktop",
        install: pacman("hyprland"),
      };
      if (hyprlandPath) {
        const out = await run(hyprlandPath, ["--version"], { timeoutMs: 5000 }).catch(() => undefined);
        const version = out ? parseHyprlandVersion(out.stdout.toString("utf8")) : undefined;
        const text = version ? `${version.major}.${version.minor}.${version.patch}` : "unknown version";
        status = {
          ...status,
          path: hyprlandPath,
          found: version !== undefined && isSupportedHyprland(version),
          detail: version && !isSupportedHyprland(version) ? `${text} is not supported` : text,
        };
      }
      return status;
    })(),
    Promise.all(
      tools.map(async ([id, binary, needed, pkg]): Promise<DependencyStatus> => {
        const path = await which(binary);
        return { id, label: id, found: !!path, ...(path ? { path } : {}), needed, install: pacman(pkg) };
      }),
    ),
    // no_new_privs for the agent desktop, so nothing in it can ask polkit for
    // administrator rights on the user's screen: setpriv, else klein-nnp.
    Promise.all([which("setpriv"), executable(options.noNewPrivsHelper)]).then(([sys, bundled]) => sys ?? bundled),
    (options.a11yLauncher ?? findA11yLauncher)(),
    // Klein reads the agent's apps through libatspi's Python bindings (assets/atspi-helper.py).
    (async (): Promise<DependencyStatus> => {
      const python = await which("python3");
      const bindings = python
        ? await run(python, ["-c", "import gi; gi.require_version('Atspi', '2.0'); from gi.repository import Atspi"], { timeoutMs: 5000 })
            .then((result) => result.code === 0)
            .catch(() => false)
        : false;
      return {
        id: "python-gobject",
        label: "python-gobject",
        found: bindings,
        ...(python && bindings ? { path: python } : {}),
        needed: "accessibility actions (buttons and fields by name)",
        install: pacman("python-gobject"),
      };
    })(),
    // Not built when wayland-scanner/libwayland-dev was missing at build time.
    executable(options.inputHelper),
    // The compositor actually running matters more than the binary on disk:
    // the desktop is spawned through it.
    signature ? new Hypr(signature, { run }).version().catch(() => undefined) : Promise.resolve(undefined),
  ]);

  const dependencies: DependencyStatus[] = [
    hyprland,
    ...toolDeps,
    {
      id: "setpriv",
      label: "setpriv",
      found: !!setpriv,
      ...(setpriv ? { path: setpriv } : {}),
      needed: "the agent desktop (keeps its apps from asking for administrator rights)",
      install: pacman("util-linux"),
    },
    {
      id: "at-spi2-core",
      label: "at-spi2-core",
      found: !!launcher,
      ...(launcher ? { path: launcher } : {}),
      needed: "accessibility actions (buttons and fields by name)",
      install: pacman("at-spi2-core"),
    },
    pythonDep,
    {
      id: "klein-input",
      label: "klein-input helper",
      found: !!helper,
      ...(helper ? { path: helper } : {}),
      needed: "clicking, scrolling and dragging",
      ...(helper ? {} : { detail: "not bundled with this build of Klein" }),
    },
  ];

  let reason: string | undefined;
  if (!signature) reason = "Hyprland is not running (HYPRLAND_INSTANCE_SIGNATURE is not set).";
  else {
    const parsed = hostVersion ? parseHyprlandVersion(hostVersion) : undefined;
    if (!parsed) reason = "Cannot reach the running Hyprland.";
    else if (!isSupportedHyprland(parsed)) {
      reason = `The running Hyprland is ${hostVersion}; Klein Computer needs ${MIN_HYPRLAND} or newer (0.x).`;
    }
  }
  if (!reason && !hyprland.found) reason = `Hyprland ${MIN_HYPRLAND}+ is needed for the agent desktop.`;
  if (!reason && !dependencies.find((dep) => dep.id === "dbus")?.found) {
    reason = "dbus-daemon is needed to keep agent apps off your session bus.";
  }
  if (!reason && !setpriv) {
    reason = "setpriv (util-linux) is needed to keep agent apps from asking for administrator rights on your screen.";
  }
  return {
    available: reason === undefined,
    ...(reason ? { reason } : {}),
    ...(hostVersion ? { hostVersion } : {}),
    dependencies,
  };
}
