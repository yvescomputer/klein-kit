// Keeps an agent desktop's apps from reaching the user's session. The nested
// Hyprland already gives them their own seat, cursor, focus and clipboard;
// what is left are the side doors the probes found: the shared session bus
// (single-instance handoff, portals, notifications), the systemd user manager
// and everything else in $XDG_RUNTIME_DIR, DISPLAY, xdg-open and $BROWSER,
// and the user's own app profiles and home. Each gets closed here:
//
// - a private dbus-daemon per desktop whose only activatable service is the
//   accessibility bus, started with a private XDG_RUNTIME_DIR;
// - no system bus: through it, polkit would ask the user's own agent, which
//   shows its password dialog focused on the user's screen (and actions the
//   user's session may take without asking would just succeed);
// - a private XDG_RUNTIME_DIR for every app, holding only the desktop's own
//   Wayland socket: systemd's private socket, the user's bus, uwsm's FIFOs,
//   pipewire, gpg-agent and the user's display are not in it;
// - a private HOME and XDG_{CONFIG,DATA,CACHE,STATE}_HOME per agent profile;
// - a private TMPDIR (and TMUX_TMPDIR) per desktop: Qt's QLocalServer
//   (QtSingleApplication, KDSingleApplication, SingleApplication) and other
//   single-instance locks keep their socket there, so in the user's /tmp an
//   agent's launch would hand its file to the user's running copy, which
//   then shows it in the user's window. Abstract unix sockets, hard-coded
//   /tmp paths and /dev/shm are still shared;
// - no_new_privs on the nested Hyprland and so on every app in it: setuid
//   pkexec, which ignores the bus address and asks polkit over the real
//   system bus socket, never gains root and exits before it asks;
// - xdg-open / $BROWSER shims that never hand a link to the user's session,
//   and a pkexec shim that refuses and records the request;
// - an environment plan that strips the user-session variables.
//
// The nested Hyprland itself keeps the real XDG_RUNTIME_DIR: its sockets must
// stay where hyprctl finds them, and their paths would not fit in a unix
// socket address under the per-desktop dir.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { readAsset } from "./assets.js";
import { shellQuote } from "./lua-escape.js";
import { DESKTOP_MARKER, OWNER_MARKER } from "./markers.js";
import { findExecutable, runFile, stopChild } from "./proc.js";

/**
 * Variables that point a process at the user's session or tune it for the
 * user's monitors. They are removed from the nested Hyprland (and so from
 * every app in it) and from the helpers Klein runs against a desktop.
 *
 * HL_EXEC_RULE_TOKEN is deliberately not here: the host compositor finds the
 * desktop's window rules (hidden workspace, no focus) through it.
 */
export const SESSION_ENV: readonly string[] = [
  "DISPLAY",
  "XAUTHORITY",
  "WAYLAND_SOCKET",
  "HYPRLAND_INSTANCE_SIGNATURE",
  "HYPRLAND_CMD",
  "SWAYSOCK",
  "I3SOCK",
  "DBUS_SESSION_BUS_ADDRESS",
  "AT_SPI_BUS_ADDRESS",
  "NOTIFY_SOCKET",
  "XDG_ACTIVATION_TOKEN",
  "DESKTOP_STARTUP_ID",
  "HL_INITIAL_WORKSPACE_TOKEN",
  "GIO_LAUNCHED_DESKTOP_FILE",
  "GIO_LAUNCHED_DESKTOP_FILE_PID",
  "INVOCATION_ID",
  "JOURNAL_STREAM",
  "MANAGERPID",
  "MANAGERPIDFDID",
  "SYSTEMD_EXEC_PID",
  "MEMORY_PRESSURE_WATCH",
  "MEMORY_PRESSURE_WRITE",
  // logind's handle on the user's session (lock, inhibit) and the user's agents.
  "XDG_SESSION_ID",
  "XDG_SESSION_PATH",
  "XDG_SEAT_PATH",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GPG_AGENT_INFO",
  // The agent desktop is scale 1; the user's HiDPI factors would triple GTK apps.
  "GDK_SCALE",
  "GDK_DPI_SCALE",
  "QT_SCALE_FACTOR",
  "QT_SCREEN_SCALE_FACTORS",
  "QT_AUTO_SCREEN_SCALE_FACTOR",
  "ELECTRON_RUN_AS_NODE",
];

/** Environment changes, rendered either as an `env` command line or applied to an object. */
export interface EnvPlan {
  unset: readonly string[];
  set: Readonly<Record<string, string>>;
  /** Directories put in front of the inherited PATH. */
  prependPath?: readonly string[];
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checkPlan(plan: EnvPlan): void {
  for (const name of [...plan.unset, ...Object.keys(plan.set)]) {
    if (!ENV_NAME.test(name)) throw new TypeError(`invalid environment variable name ${JSON.stringify(name)}`);
  }
  for (const dir of plan.prependPath ?? []) {
    if (dir.includes(":")) throw new TypeError(`PATH entry cannot contain ":": ${dir}`);
  }
}

/**
 * `env -u A -u B K=V PATH=<dirs>:"$PATH" argv...` for hl.exec_cmd, whose
 * command runs in /bin/sh with the compositor's environment, which Klein
 * cannot see. So variables are removed by name rather than by allowlist.
 */
export function envCommand(plan: EnvPlan, argv: readonly string[]): string {
  checkPlan(plan);
  if (argv.length === 0) throw new TypeError("empty command");
  // `env` would take a command name containing "=" for one more assignment.
  if (argv[0]!.includes("=")) throw new TypeError(`command name cannot contain "=": ${argv[0]}`);
  const words = ["env"];
  for (const name of plan.unset) words.push("-u", name);
  words.push("--");
  for (const [name, value] of Object.entries(plan.set)) words.push(`${name}=${shellQuote(value)}`);
  // The one unquoted expansion: PATH keeps whatever the session had after Klein's dirs.
  if (plan.prependPath?.length) words.push(`PATH=${shellQuote(plan.prependPath.join(":"))}:"$PATH"`);
  words.push(...argv.map(shellQuote));
  return words.join(" ");
}

/** The same plan applied to an environment object, for processes Klein spawns itself. */
export function applyEnv(base: NodeJS.ProcessEnv, plan: EnvPlan): NodeJS.ProcessEnv {
  checkPlan(plan);
  const env = { ...base };
  for (const name of plan.unset) delete env[name];
  Object.assign(env, plan.set);
  if (plan.prependPath?.length) env.PATH = [...plan.prependPath, env.PATH].filter(Boolean).join(":");
  return env;
}

/**
 * A session bus address that can never connect (/dev/null is not a
 * directory). Without DBUS_SESSION_BUS_ADDRESS, libdbus and sd-bus fall back
 * to $XDG_RUNTIME_DIR/bus, the user's own bus; this makes them fail instead.
 */
export const NO_SESSION_BUS = "unix:path=/dev/null/klein-computer-no-session-bus";

/**
 * The same for the system bus, whose default is /run/dbus/system_bus_socket.
 * The desktop's processes are not in a logind session of their own, so
 * polkit treats them as the user's display session: an auth_admin action
 * (mounting a disk, pairing a device, setting the time) opens the user's
 * polkit agent, focused, on the user's screen, where it can take the user's
 * keystrokes, and an allow_active one (power off, suspend, network changes)
 * succeeds without asking. GDBus, sd-bus and libdbus all honour this address.
 */
export const NO_SYSTEM_BUS = "unix:path=/dev/null/klein-computer-no-system-bus";

/**
 * The environment for a program Klein itself runs against an agent desktop
 * (grim, wtype, wl-copy, klein-input): Klein's own minus the user-session
 * variables, with WAYLAND_DISPLAY pointing at the desktop and no buses.
 */
export function helperEnv(socket: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return applyEnv(base, {
    unset: SESSION_ENV,
    set: { WAYLAND_DISPLAY: socket, DBUS_SESSION_BUS_ADDRESS: NO_SESSION_BUS, DBUS_SYSTEM_BUS_ADDRESS: NO_SYSTEM_BUS },
  });
}

/**
 * Variables a launch may not set: they would point the app back at the
 * user's display, buses, runtime dir or profile, or take it out of the
 * desktop's marker (and so out of stop() and the reaper).
 */
const RESERVED_ENV = new Set([
  ...SESSION_ENV,
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "DBUS_SYSTEM_BUS_ADDRESS",
  "HOME",
  "PATH",
  "BROWSER",
  "HL_EXEC_RULE_TOKEN",
  "GTK_USE_PORTAL",
  "GSETTINGS_BACKEND",
  "LIBSEAT_BACKEND",
  "TMPDIR",
  "TMUX_TMPDIR",
]);
const RESERVED_ENV_PATTERN = /^(DBUS_|KLEIN_COMPUTER_|HYPRLAND_|XDG_[A-Z]+_HOME$)/;

export function isReservedEnv(name: string): boolean {
  return RESERVED_ENV.has(name) || RESERVED_ENV_PATTERN.test(name);
}

/** Refuses launch variables that would undo the desktop's isolation. */
export function assertLaunchEnv(env: Readonly<Record<string, string>>): void {
  const reserved = Object.keys(env).filter(isReservedEnv);
  if (reserved.length > 0) {
    throw new TypeError(`a launch cannot set ${reserved.join(", ")}: the agent desktop controls ${reserved.length > 1 ? "them" : "it"}`);
  }
}

// ---------------------------------------------------------------------------
// Runtime directories

/** The user's real runtime dir, where the user's own buses and sockets live. */
export function realRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
}

/**
 * Refuses an environment for the private bus (and the accessibility launcher
 * it activates) that would use the user's runtime dir. at-spi-bus-launcher
 * creates $XDG_RUNTIME_DIR/at-spi/bus_0; doing that in the real dir replaced
 * the user's accessibility bus in an earlier probe.
 */
export function assertPrivateRuntimeDir(env: NodeJS.ProcessEnv, realDir: string = realRuntimeDir()): void {
  const dir = env.XDG_RUNTIME_DIR;
  if (!dir) throw new Error("refusing to start the private bus without a private XDG_RUNTIME_DIR");
  const forbidden = new Set([resolve(realDir), `/run/user/${process.getuid?.() ?? 0}`]);
  if (forbidden.has(resolve(dir))) {
    throw new Error(`refusing to start the private bus with the user's own XDG_RUNTIME_DIR (${dir})`);
  }
}

/** Environment of the private dbus-daemon, and so of every service it activates. */
export function busDaemonEnv(
  base: NodeJS.ProcessEnv,
  options: { runtimeDir: string; desktopId: string; owner: string },
): NodeJS.ProcessEnv {
  const env = applyEnv(base, {
    // Klein's WAYLAND_DISPLAY is the user's; the bus starts before the desktop's socket exists.
    unset: [...SESSION_ENV, "WAYLAND_DISPLAY"],
    set: {
      XDG_RUNTIME_DIR: options.runtimeDir,
      // The a11y launcher reads (and may write) GSettings; keep that off the user's dconf.
      GSETTINGS_BACKEND: "memory",
      DBUS_SYSTEM_BUS_ADDRESS: NO_SYSTEM_BUS,
      [DESKTOP_MARKER]: options.desktopId,
      [OWNER_MARKER]: options.owner,
    },
  });
  assertPrivateRuntimeDir(env);
  return env;
}

// ---------------------------------------------------------------------------
// Files

const xmlEscape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Klein's dbus-daemon config: one listen address and one service dir, nothing else. */
export async function privateBusConfig(options: { socketPath: string; serviceDir: string }): Promise<string> {
  const template = await readAsset("privbus.conf");
  return template
    .replaceAll("{{LISTEN}}", xmlEscape(`unix:path=${options.socketPath}`))
    .replaceAll("{{SERVICE_DIR}}", xmlEscape(options.serviceDir));
}

/** org.a11y.Bus without SystemdService=, so activation runs the launcher directly (with our env). */
export function a11yServiceFile(launcher: string): string {
  return `[D-BUS Service]\nName=org.a11y.Bus\nExec=${desktopExecQuote([launcher])}\n`;
}

/**
 * Quotes argv for an Exec= key (Desktop Entry spec): each argument in double
 * quotes with ", `, $ and \ escaped, then backslashes doubled again for the
 * key's string escaping, and % doubled for field codes.
 */
export function desktopExecQuote(argv: readonly string[]): string {
  return argv
    .map((arg) => {
      if (/[\0\n\r]/.test(arg)) throw new TypeError("Exec arguments cannot contain NUL or newlines");
      const quoted = `"${arg.replace(/["`$\\]/g, (c) => `\\${c}`)}"`;
      return quoted.replaceAll("\\", "\\\\").replaceAll("%", "%%");
    })
    .join(" ");
}

/**
 * xdg-open and $BROWSER inside the desktop. It records only the time of the request
 * and opens it only with the agent desktop's own browser (when one is set up);
 * it never calls the real xdg-open, which could hand the link to a browser
 * already running in the user's session.
 */
export function openShim(options: { logPath: string; browser?: readonly string[] }): string {
  const lines = [
    "#!/bin/sh",
    "# Klein Computer: xdg-open / $BROWSER inside an agent desktop. Generated; do not edit.",
    `printf '%s\\n' "$(date +%s)" >> ${shellQuote(options.logPath)}`,
  ];
  if (options.browser?.length) lines.push(`exec ${options.browser.map(shellQuote).join(" ")} "$@"`);
  else {
    lines.push(`echo "klein: links open only in the agent desktop's browser, and none is set up; recorded the request" >&2`);
    lines.push("exit 3");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * pkexec inside the desktop. Through the user's polkit agent it would open a
 * password dialog on the user's screen, and being setuid it ignores
 * DBUS_SYSTEM_BUS_ADDRESS. A call by name is refused here and recorded; one
 * by absolute path (/usr/bin/pkexec) gets past this shim, but no_new_privs
 * (see findNoNewPrivs) keeps it from becoming root, and pkexec then exits
 * before it contacts polkit.
 */
export function pkexecShim(options: { logPath: string }): string {
  return [
    "#!/bin/sh",
    "# Klein Computer: pkexec inside an agent desktop. Generated; do not edit.",
    `printf '%s\\n' "$(date +%s)" >> ${shellQuote(options.logPath)}`,
    `echo "klein: administrator actions are not available in the agent desktop; recorded the request" >&2`,
    // pkexec's own code for "not authorized".
    "exit 127",
    "",
  ].join("\n");
}

const OPEN_TYPES = [
  "x-scheme-handler/http",
  "x-scheme-handler/https",
  "x-scheme-handler/about",
  "x-scheme-handler/mailto",
  "text/html",
  "application/xhtml+xml",
];

/** A hidden desktop entry for the shim, so GIO's "open URI" lands there too. */
export function openDesktopEntry(shimPath: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Open in the agent desktop",
    `Exec=${desktopExecQuote([shimPath])} %u`,
    "NoDisplay=true",
    `MimeType=${OPEN_TYPES.join(";")};`,
    "",
  ].join("\n");
}

export function mimeappsList(): string {
  return `[Default Applications]\n${OPEN_TYPES.map((type) => `${type}=klein-open.desktop`).join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// no_new_privs

/**
 * The command prefix that runs the nested Hyprland with no_new_privs set,
 * which every process started in the desktop inherits and none can clear.
 * Setuid and file-capability binaries there never gain privileges, so
 * pkexec, sudo and su fail at once, however they are called, and nothing in
 * the desktop can get the user's polkit agent to show a password dialog on
 * the user's screen. util-linux's setpriv when installed, else Klein's
 * bundled klein-nnp; undefined when neither is there.
 */
export async function findNoNewPrivs(helper?: string, path = process.env.PATH ?? ""): Promise<string[] | undefined> {
  const setpriv = await findExecutable("setpriv", path);
  if (setpriv) return [setpriv, "--no-new-privs"];
  const bundled = helper ? await findExecutable(helper) : undefined;
  return bundled ? [bundled] : undefined;
}

// ---------------------------------------------------------------------------
// Agent profiles

const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface ProfileHome {
  root: string;
  /** HOME: apps that ignore XDG (~/.mozilla, ~/.ssh, ~/.gitconfig) look here, not in the user's home. */
  home: string;
  config: string;
  data: string;
  cache: string;
  state: string;
}

/** An agent profile's private XDG homes (persistent until Klein resets it). */
export function profileHome(homesDir: string, profile: string): ProfileHome {
  if (!PROFILE.test(profile) || profile.includes("..")) throw new TypeError(`invalid profile name ${JSON.stringify(profile)}`);
  const root = join(homesDir, profile);
  return {
    root,
    home: join(root, "home"),
    config: join(root, "config"),
    data: join(root, "data"),
    cache: join(root, "cache"),
    state: join(root, "state"),
  };
}

/**
 * In a throwaway profile's root: the Klein whose chat made it ("<pid>:<start
 * time>", see ownerToken). The agent profiles are shared by every Klein of
 * the user, and that one removes it when the chat closes; another Klein's
 * startup sweep leaves it alone while that one lives.
 */
const PROFILE_OWNER = "klein-owner";

export async function writeProfileOwner(homesDir: string, profile: string, owner: string): Promise<void> {
  const { root } = profileHome(homesDir, profile);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(join(root, PROFILE_OWNER), `${owner}\n`, { mode: 0o600 });
}

/** The owner a profile's root records, if any (see writeProfileOwner). */
export async function readProfileOwner(root: string): Promise<string | undefined> {
  const owner = (await readFile(join(root, PROFILE_OWNER), "utf8").catch(() => "")).trim();
  return owner || undefined;
}

export function profileEnv(home: ProfileHome): Record<string, string> {
  return {
    HOME: home.home,
    XDG_CONFIG_HOME: home.config,
    XDG_DATA_HOME: home.data,
    XDG_CACHE_HOME: home.cache,
    XDG_STATE_HOME: home.state,
  };
}

// ---------------------------------------------------------------------------
// The per-desktop isolation

export interface IsolationOptions {
  desktopId: string;
  owner: string;
  /** Per-desktop files (config, shims, logs). */
  stateDir: string;
  /** Per-desktop runtime dir (bus socket, private XDG_RUNTIME_DIR). Must be short: it holds a socket. */
  runtimeDir: string;
  /** Root of the persistent agent profiles. */
  homesDir: string;
  /** Where the desktop's private TMPDIR is made (default: Klein's temp dir, usually /tmp). */
  tmpRoot?: string;
  profile?: string;
  dbusDaemon?: string;
  /** at-spi-bus-launcher; null leaves the private bus with no services at all. */
  a11yLauncher?: string | null;
  /**
   * at-spi2-registryd, started on the desktop's own a11y bus so its apps'
   * accessibility trees can be read (findA11yRegistry). Without it, or the
   * launcher, the desktop has no accessibility and tools work by coordinates.
   */
  a11yRegistry?: string | null;
  /** The agent browser the open shim hands links to. */
  browser?: readonly string[];
  /** Klein's environment, the base for the private bus. */
  env?: NodeJS.ProcessEnv;
}

// sockaddr_un.sun_path is 108 bytes including the NUL.
const MAX_SOCKET_PATH = 107;

export class Isolation {
  readonly busAddress: string;
  readonly shimDir: string;
  readonly openLog: string;
  /** pkexec requests the shim refused. */
  readonly pkexecLog: string;
  readonly privateRuntimeDir: string;
  /** TMPDIR of the desktop and every app in it (see privateTmpDir). */
  readonly tmpDir: string;
  readonly #options: IsolationOptions;
  readonly #bus: ChildProcess;
  #registry: ChildProcess | undefined;
  /** The desktop's own a11y bus, once accessibility is on for it. */
  a11yAddress: string | undefined;

  private constructor(options: IsolationOptions, bus: ChildProcess, busAddress: string, tmpDir: string) {
    this.#options = options;
    this.#bus = bus;
    this.busAddress = busAddress;
    this.tmpDir = tmpDir;
    this.shimDir = join(options.stateDir, "bin");
    this.openLog = join(options.stateDir, "open-requests.log");
    this.pkexecLog = join(options.stateDir, "pkexec-requests.log");
    this.privateRuntimeDir = join(options.runtimeDir, "rt");
  }

  static async start(options: IsolationOptions): Promise<Isolation> {
    const socketPath = join(options.runtimeDir, "bus");
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
      throw new Error(`private bus socket path is too long for a unix socket: ${socketPath}`);
    }
    const serviceDir = join(options.stateDir, "services");
    const shimDir = join(options.stateDir, "bin");
    const privateRuntime = join(options.runtimeDir, "rt");
    await rm(serviceDir, { recursive: true, force: true });
    await mkdir(serviceDir, { recursive: true });
    await mkdir(shimDir, { recursive: true });
    await mkdir(privateRuntime, { recursive: true, mode: 0o700 });
    await chmod(options.runtimeDir, 0o700);
    await chmod(privateRuntime, 0o700);

    const configPath = join(options.stateDir, "privbus.conf");
    await writeFile(configPath, await privateBusConfig({ socketPath, serviceDir }));
    if (options.a11yLauncher) {
      await writeFile(join(serviceDir, "org.a11y.Bus.service"), a11yServiceFile(options.a11yLauncher));
    }
    const shim = openShim({
      logPath: join(options.stateDir, "open-requests.log"),
      ...(options.browser ? { browser: options.browser } : {}),
    });
    for (const name of ["xdg-open", "klein-browser"]) {
      await writeFile(join(shimDir, name), shim, { mode: 0o755 });
    }
    const pkexec = pkexecShim({ logPath: join(options.stateDir, "pkexec-requests.log") });
    await writeFile(join(shimDir, "pkexec"), pkexec, { mode: 0o755 });
    await prepareProfile(options.homesDir, options.profile ?? "default", join(shimDir, "klein-browser"));

    const env = busDaemonEnv(options.env ?? process.env, {
      runtimeDir: privateRuntime,
      desktopId: options.desktopId,
      owner: options.owner,
    });
    // The daemon prints its address on fd 3. Its own output, and that of every
    // service it activates (which inherit its stdout and stderr), goes to a
    // log file: a pipe nobody reads would fill up and block them.
    const logPath = join(options.stateDir, "dbus.log");
    // Synchronous from spawn() to readAddress(): a daemon that dies at once
    // (it cannot bind its socket) must find the exit listener already there.
    const log = openSync(logPath, "a");
    let bus: ChildProcess;
    let address: Promise<string>;
    try {
      bus = spawn(
        options.dbusDaemon ?? "dbus-daemon",
        ["--nofork", "--nopidfile", "--nosyslog", `--config-file=${configPath}`, "--print-address=3"],
        { env, stdio: ["ignore", log, log, "pipe"] },
      );
      address = readAddress(bus, 5000);
    } finally {
      closeSync(log);
    }
    const busAddress = await address.catch(async (error: Error) => {
      await stopChild(bus, 1000);
      const tail = (await readFile(logPath, "utf8").catch(() => "")).trim().slice(-500);
      throw new Error(`private dbus-daemon did not start: ${error.message}${tail ? `: ${tail}` : ""}`);
    });
    const tmpDir = await privateTmpDir(options.tmpRoot ?? tmpdir(), options.desktopId).catch(async (error: unknown) => {
      await stopChild(bus, 1000);
      throw error;
    });
    const isolation = new Isolation(options, bus, busAddress, tmpDir);
    if (options.a11yLauncher && options.a11yRegistry) {
      // Without it the desktop still works, by coordinates alone.
      await isolation.#startA11y(options.a11yRegistry, env).catch((error: unknown) => {
        console.warn(`klein computer: no accessibility in desktop ${options.desktopId}: ${(error as Error).message}`);
      });
    }
    return isolation;
  }

  /**
   * Accessibility for the desktop's apps, on its own buses only: turns it on
   * for the private bus (activating at-spi-bus-launcher there, with the
   * private runtime dir), and starts at-spi2-registryd on the a11y bus that
   * launcher made. Nothing here touches the user's own a11y bus or dconf.
   */
  async #startA11y(registry: string, env: NodeJS.ProcessEnv): Promise<void> {
    assertPrivateRuntimeDir(env);
    const call = async (args: readonly string[]) => {
      const result = await runFile("dbus-send", ["--session", "--print-reply", "--dest=org.a11y.Bus", "/org/a11y/bus", ...args], {
        env: { ...env, DBUS_SESSION_BUS_ADDRESS: this.busAddress },
        timeoutMs: 5000,
      });
      if (result.code !== 0) throw new Error(`dbus-send ${args[0]} failed: ${result.stderr.trim().slice(0, 200)}`);
      return result;
    };
    await call(["org.freedesktop.DBus.Properties.Set", "string:org.a11y.Status", "string:IsEnabled", "variant:boolean:true"]);
    const reply = (await call(["org.a11y.Bus.GetAddress"])).stdout.toString();
    const address = /string "([^"]+)"/.exec(reply)?.[1];
    if (!address) throw new Error(`the a11y bus gave no address: ${reply.trim().slice(0, 200)}`);
    const logPath = join(this.#options.stateDir, "a11y.log");
    const log = openSync(logPath, "a");
    try {
      this.#registry = spawn(registry, [], {
        env: { ...env, DBUS_SESSION_BUS_ADDRESS: this.busAddress, AT_SPI_BUS_ADDRESS: address },
        stdio: ["ignore", log, log],
      });
    } finally {
      closeSync(log);
    }
    this.#registry.on("error", () => undefined);
    this.a11yAddress = address;
  }

  get busPid(): number | undefined {
    return this.#bus.pid;
  }

  /** What the nested Hyprland, and so every app in the desktop, runs with. */
  desktopEnv(profile = this.#options.profile ?? "default"): EnvPlan {
    return {
      unset: SESSION_ENV,
      set: {
        LIBSEAT_BACKEND: "seatd",
        HYPRLAND_NO_SD_VARS: "1",
        HYPRLAND_NO_SD_NOTIFY: "1",
        HYPRLAND_NO_CRASHREPORTER: "1",
        [DESKTOP_MARKER]: this.#options.desktopId,
        [OWNER_MARKER]: this.#options.owner,
        DBUS_SESSION_BUS_ADDRESS: this.busAddress,
        DBUS_SYSTEM_BUS_ADDRESS: NO_SYSTEM_BUS,
        BROWSER: join(this.shimDir, "klein-browser"),
        GTK_USE_PORTAL: "0",
        // AppImages mount themselves with setuid fusermount, which no_new_privs stops.
        APPIMAGE_EXTRACT_AND_RUN: "1",
        TMPDIR: this.tmpDir,
        TMUX_TMPDIR: this.tmpDir,
        ...profileEnv(profileHome(this.#options.homesDir, profile)),
      },
      prependPath: [this.shimDir],
    };
  }

  /**
   * What every app launched in the desktop runs with, on top of the nested
   * Hyprland's environment: the private runtime dir (see linkDisplay), the
   * desktop's display and bus, the shims and markers, and its agent profile.
   */
  async launchEnv(socket: string, profile = this.#options.profile ?? "default"): Promise<Record<string, string>> {
    const home = await prepareProfile(this.#options.homesDir, profile, join(this.shimDir, "klein-browser"));
    return {
      XDG_RUNTIME_DIR: this.privateRuntimeDir,
      TMPDIR: this.tmpDir,
      TMUX_TMPDIR: this.tmpDir,
      WAYLAND_DISPLAY: socket,
      DBUS_SESSION_BUS_ADDRESS: this.busAddress,
      DBUS_SYSTEM_BUS_ADDRESS: NO_SYSTEM_BUS,
      BROWSER: join(this.shimDir, "klein-browser"),
      [DESKTOP_MARKER]: this.#options.desktopId,
      [OWNER_MARKER]: this.#options.owner,
      // Qt and Chromium/Electron build their accessibility trees only when told to.
      ...(this.a11yAddress !== undefined ? { QT_LINUX_ACCESSIBILITY_ALWAYS_ON: "1", ACCESSIBILITY_ENABLED: "1" } : {}),
      ...profileEnv(home),
    };
  }

  /**
   * Makes the desktop's Wayland socket (in the user's runtime dir, where the
   * nested Hyprland creates it) reachable by name from the private runtime
   * dir, so apps that build $XDG_RUNTIME_DIR/$WAYLAND_DISPLAY themselves find
   * it. It is the only way out of that dir.
   */
  async linkDisplay(socket: string, realDir: string = realRuntimeDir()): Promise<void> {
    if (!/^wayland-[0-9]+$/.test(socket)) throw new TypeError(`not a Wayland socket name: ${socket}`);
    const link = join(this.privateRuntimeDir, socket);
    await rm(link, { force: true });
    await symlink(join(realDir, socket), link);
  }

  /** Ends the private bus (the services it started go with the desktop's marker sweep) and removes the TMPDIR. */
  async stop(): Promise<void> {
    if (this.#registry) await stopChild(this.#registry, 1000);
    await stopChild(this.#bus, 2000);
    await this.removeTmpDir();
  }

  async removeTmpDir(): Promise<void> {
    await rm(this.tmpDir, { recursive: true, force: true });
  }
}

/**
 * A new, empty TMPDIR for a desktop: mkdtemp's 0700 klein-computer-<id>-XXXXXX
 * under `root`. Not in the desktop's runtime dir, which lives in the user's
 * small $XDG_RUNTIME_DIR tmpfs: an agent app unpacking a large archive there
 * could fill it and break the user's session. Ones that an earlier desktop
 * with this id left behind (its Klein crashed) go first; the id is claimed,
 * so nothing runs in them any more.
 */
export async function privateTmpDir(root: string, desktopId: string): Promise<string> {
  await removeTmpDirs(root, desktopId);
  return mkdtemp(join(root, `klein-computer-${desktopId}-`));
}

/**
 * Removes the TMPDIRs of desktop `desktopId` under `root` (see
 * privateTmpDir): exactly this id's ("a" must not take "a-b"'s), and only
 * this user's directories, since anyone can make names in /tmp.
 */
export async function removeTmpDirs(root: string, desktopId: string): Promise<void> {
  const prefix = `klein-computer-${desktopId}-`;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith(prefix) || !/^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length))) continue;
    const info = await lstat(join(root, name)).catch(() => undefined);
    if (info?.isDirectory() && info.uid === process.getuid?.()) await rm(join(root, name), { recursive: true, force: true });
  }
}

async function prepareProfile(homesDir: string, profile: string, shim: string): Promise<ProfileHome> {
  const home = profileHome(homesDir, profile);
  for (const dir of [home.home, home.config, home.data, home.cache, home.state]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await mkdir(join(home.data, "applications"), { recursive: true });
  await writeFile(join(home.data, "applications", "klein-open.desktop"), openDesktopEntry(shim));
  await writeFile(join(home.config, "mimeapps.list"), mimeappsList());
  return home;
}

/**
 * The address dbus-daemon prints on fd 3 (--print-address=3). Call it right
 * after spawn(), with no await in between, or an early exit goes unseen.
 */
function readAddress(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const pipe = child.stdio[3] as Readable | null | undefined;
    if (!pipe) return reject(new Error("no address pipe"));
    const exitError = () => new Error(`exited (${child.signalCode ?? child.exitCode})`);
    if (child.exitCode !== null || child.signalCode !== null) {
      pipe.destroy();
      return reject(exitError());
    }
    const lines = createInterface({ input: pipe });
    let done = false;
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => finish(new Error("timed out")), timeoutMs);
    const finish = (error?: Error, line?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      lines.close();
      // Nothing else is ever written there; close our end for good.
      pipe.destroy();
      child.off("exit", onExit);
      child.off("error", onError);
      if (error) reject(error);
      else resolve(line!);
    };
    const onExit = () => finish(exitError());
    const onError = (error: Error) => finish(error);
    child.once("exit", onExit);
    child.once("error", onError);
    lines.once("line", (line) => finish(undefined, line.trim()));
    // The pipe closed without an address. That is usually the daemon exiting,
    // whose 'exit' may come a moment later and says more; wait for it briefly.
    lines.once("close", () => {
      if (done) return;
      if (child.exitCode !== null || child.signalCode !== null) return finish(exitError());
      grace = setTimeout(() => finish(new Error("closed its address pipe without printing an address")), 1000);
    });
  });
}
