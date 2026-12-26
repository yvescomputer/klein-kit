// GUI test harness. Tests never drive the user's desktop: each file spawns a
// disposable outer "test host" (a nested Hyprland on a hidden special
// workspace of the user's compositor, rendering unfocused) and runs agent
// desktops inside that, with the test host playing the user's compositor.
// The only write to the real compositor is that one hidden spawn.
//
// The test host gets its own stand-in for the user's session bus, carries
// Klein's desktop and owner markers (so a run that is killed leaves nothing
// the next run's sweep does not end), and is watched like an agent desktop:
// it is a client of the user's compositor too, and must never earn a "not
// responding" dialog there.

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import {
  capture,
  DESKTOP_MARKER,
  findExecutable,
  Hypr,
  hostInstance,
  Isolation,
  OWNER_MARKER,
  ownerToken,
  reapOrphans,
  SESSION_ENV,
  spawnNested,
  sweepTmpDirs,
  watchResponsive,
} from "../../src/index.js";
import type { NestedInstance } from "../../src/index.js";
import { isAlive, isRunning, signal, sleep, terminateProcesses } from "../../src/proc.js";
import { removeInstanceDir } from "../../src/reaper.js";
import { realRuntimeDir } from "../../src/isolation.js";

/** Opt-in, Linux + a running Hyprland only. */
export const guiEnabled =
  process.env.KLEIN_GUI_TESTS === "1" && process.platform === "linux" && hostInstance() !== undefined;

/** Test hosts carry DESKTOP_MARKER=kleintest-<tag>, so reapOrphans() treats them like desktops. */
export const TEST_HOST_PREFIX = "kleintest-";

const TEST_HOST_CONFIG = `-- Klein GUI tests: a disposable stand-in for the user's compositor.
hl.monitor({ output = "", mode = "1600x1000", position = "0x0", scale = 1 })
hl.config({
  general = { gaps_in = 0, gaps_out = 0, border_size = 0 },
  decoration = { rounding = 0, shadow = { enabled = false }, blur = { enabled = false } },
  animations = { enabled = false },
  misc = {
    disable_hyprland_logo = true,
    disable_splash_rendering = true,
    force_default_wallpaper = 0,
    disable_watchdog_warning = true,
    disable_hyprland_guiutils_check = true,
    disable_autoreload = true,
  },
  ecosystem = { no_update_news = true, no_donation_nag = true },
  xwayland = { enabled = false },
  cursor = { no_hardware_cursors = true },
})
`;

export interface TestHost extends NestedInstance {
  hypr: Hypr;
  /** The user's real compositor (read-only from here on). */
  realHost: Hypr;
  workspace: string;
  dir: string;
  /** The test host's stand-in for the user's session bus. */
  busAddress: string;
  /** Its desktop marker value (kleintest-<tag>). */
  marker: string;
  stop(): Promise<void>;
}

/**
 * Waits for the user to close any special workspace shown on their screen:
 * meanwhile Hyprland 0.56 draws no hidden special workspace (see
 * Hypr.shownSpecialWorkspaces), so the test host could never render. The
 * tests never close it for them.
 */
async function untilNoSpecialShown(realHost: Hypr, timeoutMs = 40_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let shown = await realHost.shownSpecialWorkspaces();
  if (shown.length > 0) console.warn(`waiting for ${shown.join(", ")} to close on your screen (no hidden workspace renders meanwhile)`);
  while (shown.length > 0) {
    if (Date.now() > deadline) {
      throw new Error(
        `${shown.join(", ")} is shown on your screen; Hyprland 0.56 draws no hidden special workspace meanwhile, so the GUI tests cannot run until it is closed`,
      );
    }
    await sleep(1000);
    shown = await realHost.shownSpecialWorkspaces();
  }
}

export async function startTestHost(): Promise<TestHost> {
  // Whatever an earlier, killed run left behind (its owner is gone).
  await reapOrphans();
  // Its desktops' TMPDIRs too: their runtime dirs were under its test host's
  // dir, so only a TMPDIR whose desktop runs nowhere (a live Klein's desktops
  // keep their marked processes) and has no runtime dir in $XDG_RUNTIME_DIR.
  await sweepTmpDirs();
  const realHost = new Hypr(hostInstance()!);
  await untilNoSpecialShown(realHost);
  const owner = await ownerToken();
  const dir = await mkdtemp(join(tmpdir(), "klein-gui-"));
  const tag = randomBytes(3).toString("hex");
  const marker = `${TEST_HOST_PREFIX}${tag}`;
  const configPath = join(dir, "test-host.lua");
  await writeFile(configPath, TEST_HOST_CONFIG);
  const workspace = `special:kleintest-${tag}`;
  // Without a session bus address, libdbus and sd-bus would fall back to
  // $XDG_RUNTIME_DIR/bus, the user's real one. A private bus with no services
  // stands in for the user's session instead.
  const bus = await Isolation.start({
    desktopId: marker,
    owner,
    stateDir: join(dir, "host-bus"),
    runtimeDir: join(dir, "hb"),
    homesDir: join(dir, "host-homes"),
    a11yLauncher: null,
  });
  let nested: NestedInstance;
  try {
    nested = await spawnNested({
      host: realHost,
      configPath,
      workspace,
      width: 1600,
      height: 1000,
      env: {
        unset: SESSION_ENV,
        set: {
          LIBSEAT_BACKEND: "seatd",
          HYPRLAND_NO_SD_VARS: "1",
          HYPRLAND_NO_SD_NOTIFY: "1",
          HYPRLAND_NO_CRASHREPORTER: "1",
          DBUS_SESSION_BUS_ADDRESS: bus.busAddress,
          [DESKTOP_MARKER]: marker,
          [OWNER_MARKER]: owner,
        },
      },
      marker: { name: DESKTOP_MARKER, value: marker },
      logPath: join(dir, "test-host.log"),
      hyprland: (await findExecutable("Hyprland")) ?? "/usr/bin/Hyprland",
    });
  } catch (error) {
    await bus.stop();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  const hypr = new Hypr(nested.instance);
  const ref = { pid: nested.pid, start: nested.start };
  const stopWatchdog = watchResponsive(
    (timeoutMs) => hypr.ping(timeoutMs),
    () => void isRunning(ref).then((running) => running && signal(nested.pid, "SIGKILL")),
  );
  const stop = async () => {
    stopWatchdog();
    await terminateProcesses([ref], 3000);
    for (let i = 0; i < 40 && isAlive(nested.pid); i++) await sleep(25);
    await bus.stop();
    await reapOrphans({ desktops: [marker], includeLive: true, graceMs: 1000 });
    await removeInstanceDir(realRuntimeDir(), nested.instance, nested.pid);
    await rm(dir, { recursive: true, force: true });
  };
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      await capture(nested.socket, { format: "ppm", timeoutMs: 1000 });
      break;
    } catch (error) {
      if (Date.now() > deadline) {
        await stop();
        throw error;
      }
      await sleep(20);
    }
  }
  return { ...nested, hypr, realHost, workspace, dir, busAddress: bus.busAddress, marker, stop };
}

/** Builds the native helpers the same way the app build does, into `outDir`; returns klein-input. */
export async function buildHelper(outDir: string): Promise<string | undefined> {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../apps/klein/native/build-native.mjs");
  const { stdout } = await promisify(execFile)(process.execPath, [script, outDir]);
  return stdout.split("\n").find((line) => line.endsWith("/klein-input"));
}

export async function has(binary: string): Promise<boolean> {
  return (await findExecutable(binary)) !== undefined;
}

/** Compositor state a background agent must never change. */
export async function seatState(hypr: Hypr) {
  const [workspace, window, cursor] = await Promise.all([hypr.activeWorkspace(), hypr.activeWindow(), hypr.cursorPos()]);
  return { workspace: workspace.name, window: window?.address ?? null, cursor: [cursor.x, cursor.y] };
}

export async function waitFor<T>(what: string, check: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check().catch(() => undefined);
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
