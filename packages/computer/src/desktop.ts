// The Agent Desktop: a private nested Hyprland per chat, running in a window
// on a hidden special workspace of the user's compositor. Apps the agent
// launches live inside it, with their own seat, cursor, focus and clipboard,
// so the agent can work while the user keeps working.
//
// The only write ever made to the user's compositor is the hl.exec_cmd that
// spawns the nested Hyprland, plus moving windows of the desktop between its
// hidden workspaces: the desktop's own window while the user has a special
// workspace open (see keepDrawing), and, defensively, any window of the
// desktop that landed anywhere else (the spawned one, or any later one the
// host watcher catches, leak-watch.ts). Everything else goes to the nested
// instance.

import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readAsset } from "./assets.js";
import { capture } from "./capture.js";
import type { CaptureOptions } from "./capture.js";
import { readClipboard, writeClipboard } from "./clipboard.js";
import { findA11yLauncher, findA11yRegistry } from "./deps.js";
import { DesktopHypr, listInstances } from "./hypr.js";
import type { Hypr, HyprClient, HyprInstance, HyprOptions, ShownWorkspaces } from "./hypr.js";
import { Pointer, pressKeys, typeText } from "./input.js";
import type { KeyboardOptions } from "./input.js";
import { assertLaunchEnv, envCommand, findNoNewPrivs, Isolation, realRuntimeDir } from "./isolation.js";
import type { EnvPlan } from "./isolation.js";
import { hideWindowLua, hostWindowMove, showWindowLua, watchHost } from "./leak-watch.js";
import type { HostEvent, HostLeak, HostWatch, WatchedDesktop } from "./leak-watch.js";
import { luaValue, shellQuote } from "./lua-escape.js";
import { assertDesktopId, DESKTOP_MARKER, LAUNCH_MARKER, OWNER_MARKER, ownerToken, writeDesktopRecord } from "./markers.js";
import { findExecutable, isRunning, processRef, readEnviron, signal, sleep, terminateProcesses } from "./proc.js";
import type { ProcessRef } from "./proc.js";
import { reapOrphans, removeInstanceDir, scanEnv } from "./reaper.js";
import { superviseOwner } from "./supervisor.js";
import { watchResponsive } from "./watchdog.js";
import type { WatchdogOptions } from "./watchdog.js";

export { hostWindowMove } from "./leak-watch.js";

export const DESKTOP_SIZES = ["1280x800", "1440x900", "1920x1080"] as const;
export type DesktopSize = (typeof DESKTOP_SIZES)[number];

export function parseSize(size: DesktopSize): { width: number; height: number } {
  if (!DESKTOP_SIZES.includes(size)) throw new RangeError(`unsupported desktop size ${size}`);
  const [width, height] = size.split("x").map(Number) as [number, number];
  return { width, height };
}

/** Klein's hypr.lua for a desktop of this size. */
export async function desktopConfig(size: DesktopSize): Promise<string> {
  parseSize(size);
  const monitor = `hl.monitor(${luaValue({ output: "", mode: size, position: "0x0", scale: 1 })})`;
  return `${monitor}\n${await readAsset("hypr.lua")}`;
}

// ---------------------------------------------------------------------------
// Spawning a nested Hyprland through a host compositor

export interface NestedSpawnOptions {
  /** The compositor the nested instance runs in (the user's, or a test host). */
  host: Hypr;
  configPath: string;
  /** e.g. "special:kleinagent-3f2a"; the window opens there silently. */
  workspace: string;
  width: number;
  height: number;
  env: EnvPlan;
  /** An env var the plan sets, used to recognise the new instance. */
  marker: { name: string; value: string };
  logPath: string;
  hyprland?: string;
  /** Runs Hyprland with no_new_privs set, e.g. ["/usr/bin/setpriv", "--no-new-privs"] (see findNoNewPrivs). */
  noNewPrivs?: readonly string[];
  timeoutMs?: number;
  hypr?: HyprOptions;
}

export interface NestedInstance {
  pid: number;
  /** The process start time, pinning `pid` to this compositor (see processRef). */
  start: string;
  instance: string;
  socket: string;
}

/**
 * The window rules of the spawn. render_unfocused must be set here: without
 * it grim on the nested socket hangs, and setting it later does not help
 * (measured twice).
 */
export function nestedWindowRules(workspace: string, width: number, height: number) {
  return {
    workspace: `${workspace} silent`,
    no_initial_focus: true,
    focus_on_activate: false,
    no_focus: true,
    float: true,
    size: `${width} ${height}`,
    render_unfocused: true,
  };
}

/** The host-side command line: exec env ... [setpriv --no-new-privs] Hyprland --config <path> >log 2>&1. */
export function nestedCommand(
  options: Pick<NestedSpawnOptions, "env" | "configPath" | "logPath" | "hyprland" | "noNewPrivs">,
): string {
  const argv = [...(options.noNewPrivs ?? []), options.hyprland ?? "Hyprland", "--config", options.configPath];
  const command = envCommand(options.env, argv);
  // `exec` keeps the pid the host recorded for the window, and is how the
  // instance is found again: by pid, never by socket name.
  return `exec ${command} >${shellQuote(options.logPath)} 2>&1`;
}

/**
 * The instance that appeared since `before` and whose process carries the
 * marker. Socket names (wayland-N) are handed out first-free and other
 * agents start nested instances too, so only pid + marker identify ours.
 */
export async function findSpawned(
  before: readonly HyprInstance[],
  after: readonly HyprInstance[],
  isOurs: (pid: number) => Promise<boolean>,
): Promise<HyprInstance | undefined> {
  const known = new Set(before.map((instance) => instance.pid));
  for (const instance of after) {
    if (!known.has(instance.pid) && (await isOurs(instance.pid))) return instance;
  }
  return undefined;
}

export async function spawnNested(options: NestedSpawnOptions): Promise<NestedInstance> {
  const hyprOptions = options.hypr ?? {};
  const before = await listInstances(hyprOptions);
  const isOurs = async (pid: number) => (await readEnviron(pid))?.get(options.marker.name) === options.marker.value;
  try {
    // This can fail after the host already ran the command (hyprctl killed by
    // its timeout while the host was slow to answer), so a failure here is
    // swept like a missed deadline.
    await options.host.exec(nestedCommand(options), nestedWindowRules(options.workspace, options.width, options.height));
    // Measured: listed after 291-335 ms.
    const deadline = Date.now() + (options.timeoutMs ?? 5000);
    while (Date.now() < deadline) {
      // One failed hyprctl is not a failed start: not listed yet.
      const after = await listInstances(hyprOptions).catch(() => []);
      const found = await findSpawned(before, after, isOurs);
      const ref = found && (await processRef(found.pid));
      if (found && ref) return { pid: found.pid, start: ref.start, instance: found.instance, socket: found.wl_socket };
      await sleep(20);
    }
  } catch (error) {
    await sweepSpawn(options.marker);
    throw error;
  }
  await sweepSpawn(options.marker);
  throw new DesktopError(`the nested Hyprland did not come up; see ${options.logPath}`);
}

/**
 * Ends a spawn that failed or missed its deadline. It may still be starting,
 * or only now exec'ing Hyprland (the marker appears in its environment with
 * that exec), so it is looked for by the spawn's own marker a few more times.
 */
async function sweepSpawn(marker: { name: string; value: string }, forMs = 1500): Promise<void> {
  const until = Date.now() + forMs;
  do {
    const strays = (await scanEnv(marker.name, marker.value)).filter((entry) => entry.comm === "Hyprland");
    await terminateProcesses(strays, 1000);
    await sleep(100);
  } while (Date.now() < until);
}

// ---------------------------------------------------------------------------
// Drawing while the user has a special workspace open

/**
 * Where a desktop's host window has to be to keep drawing, by workspace name.
 *
 * Its home is its hidden special workspace (`own`), which no workspace
 * switch of the user's (e+1, m+1, a bar) ever reaches. But Hyprland 0.56
 * draws no hidden special workspace while any monitor shows a special
 * workspace: shouldRenderWindow() counts every window on a special
 * workspace as drawn once one is shown, so the render_unfocused timer skips
 * them and the desktop stands still. Meanwhile the window waits on a hidden
 * regular workspace (`parking`, named), which that timer keeps drawing
 * (measured: a fresh frame for every screenshot with a scratchpad open).
 * Regular workspaces are in the user's e+1 cycle, though, so it is used only
 * while needed, and once the user lands on it anyway (`stayHome`) the window
 * goes home and pauses until the special workspace closes.
 */
export function drawingWorkspace(own: string, parking: string, shown: ShownWorkspaces, stayHome = false): string {
  if (shown.special.length === 0 || shown.special.includes(own)) return own;
  if (stayHome || shown.active.includes(parking)) return own;
  return parking;
}

/** Where a desktop's host window goes next (see placement). */
export interface Placement {
  /** The workspace to move it to, when it has to move. */
  target?: string;
  /** Whether it stays home from now on until the special workspace closes. */
  stayHome: boolean;
}

/**
 * Where a desktop's host window, now on `at`, goes as the host's monitors
 * show `shown` (see drawingWorkspace). Once the user lands on its regular
 * workspace while a special one is open it stays home until that closes.
 * `unwatched`: nothing tells the desktop when the user does, so it never
 * waits on the regular one. `mayPark` false: the user did not agree to it,
 * or nobody needs its frames now (AgentDesktopOptions.drawWhileSpecialOpen,
 * wantsFrames), so it stays home. It only moves between its own two hidden
 * workspaces; anywhere else (popped out, or a stray) is not its business.
 */
export function placement(window: {
  at: string;
  own: string;
  parking: string;
  shown: ShownWorkspaces;
  stayHome: boolean;
  unwatched?: boolean;
  mayPark?: boolean;
}): Placement {
  const { at, own, parking, shown } = window;
  let stayHome = window.stayHome;
  if (shown.special.length === 0) stayHome = false;
  else if (shown.active.includes(parking)) stayHome = true;
  const target = drawingWorkspace(own, parking, shown, stayHome || window.unwatched === true || window.mayPark === false);
  return at !== target && (at === own || at === parking) ? { target, stayHome } : { stayHome };
}

/**
 * The special workspaces that keep a desktop's host window on `at` from
 * drawing: all those shown, while it is on a hidden special workspace.
 * None while it draws.
 */
export function blockingWorkspaces(at: string, shown: ShownWorkspaces): string[] {
  return at.startsWith("special:") && !shown.special.includes(at) ? shown.special : [];
}

/** The dispatcher's selector for a workspace name: special:x stays, a named one gets name:. */
function workspaceSelector(name: string): string {
  return name.startsWith("special:") ? name : `name:${name}`;
}

// ---------------------------------------------------------------------------
// Desktop ids

export class DesktopError extends Error {
  override name = "DesktopError";
}

/** The desktop could not draw its first frame because of the special workspaces in `blocking` (see keepDrawing). */
export class DesktopPausedError extends DesktopError {
  override name = "DesktopPausedError";
  constructor(
    readonly blocking: string[],
    message: string,
  ) {
    super(message);
  }
}

/** A desktop id held by this Klein; `stopped` is set once its desktop is being stopped. */
export interface DesktopIdClaim {
  stopped?: Promise<void>;
}

/**
 * Desktop ids in use in this Klein: starting, running or still stopping.
 * Everything of a desktop is keyed by its id (its state and runtime dirs, its
 * bus socket, its marker, which stop() reaps by). A second desktop with the
 * same id would rewrite the first one's files and take over its bus socket,
 * and the first one's stop() would then kill and delete the second.
 */
const desktopIds = new Map<string, DesktopIdClaim>();

/**
 * Takes `id` for a new desktop. A desktop with that id that is still
 * stopping is waited for; one that is running, in this Klein or anywhere
 * else (a live process carries the id as its marker), is refused.
 */
export async function claimDesktopId(id: string, procRoot = "/proc", claim: DesktopIdClaim = {}): Promise<DesktopIdClaim> {
  assertDesktopId(id);
  for (let held = desktopIds.get(id); held?.stopped; held = desktopIds.get(id)) await held.stopped.catch(() => {});
  if (desktopIds.has(id)) throw new DesktopError(`agent desktop ${id} is already running`);
  // Taken before the next await, so two starts cannot both get it.
  desktopIds.set(id, claim);
  try {
    const live = await scanEnv(DESKTOP_MARKER, id, procRoot);
    if (live.length > 0) {
      const owners = [...new Set(live.map((entry) => entry.owner ?? "unknown"))].join(", ");
      throw new DesktopError(`agent desktop ${id} still has running processes (pid ${live[0]!.pid}, owner ${owners})`);
    }
  } catch (error) {
    releaseDesktopId(id, claim);
    throw error;
  }
  return claim;
}

/** Frees `id` if `claim` still holds it; safe to call more than once. */
export function releaseDesktopId(id: string, claim: DesktopIdClaim): void {
  if (desktopIds.get(id) === claim) desktopIds.delete(id);
}

/**
 * Runs `work` holding desktop id `id`, as a desktop of it would: a desktop
 * of this Klein starting with that id meanwhile waits until `work` is done.
 * Undefined, without running `work`, when the id is in use here or anywhere
 * (see claimDesktopId).
 */
export async function withDesktopId<T>(id: string, work: () => Promise<T>, procRoot = "/proc"): Promise<T | undefined> {
  let done!: () => void;
  const claim: DesktopIdClaim = { stopped: new Promise<void>((resolve) => (done = resolve)) };
  try {
    if (!(await claimDesktopId(id, procRoot, claim).then(() => true, () => false))) return undefined;
    try {
      return await work();
    } finally {
      releaseDesktopId(id, claim);
    }
  } finally {
    // After the release: a start waiting on it then finds the id free.
    done();
  }
}

// ---------------------------------------------------------------------------
// AgentDesktop

/** "leaked": a second window of the desktop showed up on its host again (see leak-watch.ts). */
export type DesktopExitReason = "stopped" | "idle" | "crashed" | "leaked";

export interface AgentDesktopOptions {
  /** The user's compositor (or a test host), passed explicitly. */
  host: Hypr;
  /** Default: random. a-z, 0-9 and "-". */
  id?: string;
  /** Klein's data dir for computer use (e.g. <userData>/computer). */
  stateDir: string;
  /** Persistent agent profiles (e.g. ~/.local/share/klein/computer/home). */
  homesDir: string;
  /** Default profile for apps launched here. */
  profile?: string;
  /** Short runtime dir for sockets (default $XDG_RUNTIME_DIR/klein-computer). */
  runtimeDir?: string;
  size?: DesktopSize;
  /** Stop after this long without activity (default 15 min; 0 = never). */
  idleTimeoutMs?: number;
  /**
   * Whether the desktop is in use without anything being done to it (a call
   * waiting for the user's answer or handoff); it is not idle meanwhile.
   */
  busy?: () => boolean;
  /**
   * Whether the user agreed to let agent desktops wait on a hidden regular
   * workspace while they have a special workspace open, where cycling their
   * workspaces can show one (Settings > Computer; see keepDrawing). Default:
   * no, the desktop stays home and pauses meanwhile.
   */
  drawWhileSpecialOpen?: () => boolean;
  /**
   * Whether anyone needs the desktop's frames right now: a call in flight, a
   * card waiting, the user's control, the live pane open. With
   * drawWhileSpecialOpen, only such a desktop leaves home (and for
   * parkLingerMs after); an idle one stays there.
   */
  wantsFrames?: () => boolean;
  /** How long it still waits on its regular workspace after its frames were last wanted (default PARK_LINGER_MS). */
  parkLingerMs?: number;
  /** Bundled klein-input; without it pointer input is unavailable. */
  inputHelper?: string;
  /** Bundled klein-nnp, used when setpriv is not installed (see findNoNewPrivs). */
  noNewPrivsHelper?: string;
  hyprland?: string;
  dbusDaemon?: string;
  /** null: no accessibility bus service. Default: found automatically. */
  a11yLauncher?: string | null;
  /** at-spi2-registryd for the desktop's a11y bus; null for none (default: found on disk). */
  a11yRegistry?: string | null;
  /** The agent browser xdg-open hands links to. */
  browser?: readonly string[];
  /** Owner token (default: this process). */
  owner?: string;
  spawnTimeoutMs?: number;
  /** Kills a desktop that stops answering before the host flags it (see watchdog.ts). */
  watchdog?: WatchdogOptions;
  hypr?: HyprOptions;
  keyboard?: Omit<KeyboardOptions, "userSockets">;
}

export interface LaunchOptions {
  /** Agent profile (private HOME and XDG homes) for this app; default the desktop's. */
  profile?: string;
  /**
   * Extra variables for the app. Names the desktop controls (its display,
   * buses, runtime dir, homes, PATH, BROWSER, Hyprland's and Klein's own) are
   * refused; see isReservedEnv.
   */
  env?: Record<string, string>;
}

export interface Launch {
  /** Marks every process of this launch; see windowsOf(). */
  token: string;
}

const DEFAULT_IDLE_MS = 15 * 60_000;

/**
 * How long a desktop still waits on its regular workspace after its frames
 * were last wanted (see AgentDesktopOptions.wantsFrames), so that an agent's
 * calls in a row, with its thinking in between, do not move it back and
 * forth.
 */
const PARK_LINGER_MS = 30_000;

/** What a desktop holds from start() until its stop() is done: its id, the host watcher and its owner's supervisor. */
interface Held {
  claim: DesktopIdClaim;
  watch: HostWatch;
  unsupervise: () => void;
}

export interface AgentDesktop {
  on(event: "exit", listener: (reason: DesktopExitReason) => void): this;
  once(event: "exit", listener: (reason: DesktopExitReason) => void): this;
  /** A window of the desktop opened on its host and was moved back to the hidden workspace (see leak-watch.ts). */
  on(event: "leak", listener: (leak: HostLeak) => void): this;
  once(event: "leak", listener: (leak: HostLeak) => void): this;
}

export class AgentDesktop extends EventEmitter {
  readonly id: string;
  /** Its hidden special workspace on the host, special:kleinagent-<id>. */
  readonly workspace: string;
  /** The hidden regular workspace it draws on while the user has a special workspace open (see keepDrawing). */
  readonly parking: string;
  readonly width: number;
  readonly height: number;
  readonly pid: number;
  readonly instance: string;
  /** The nested compositor's Wayland socket (wayland-N). */
  readonly socket: string;
  /** hyprctl for the nested instance (refusing what could open a window on the host). */
  readonly hypr: DesktopHypr;
  readonly host: Hypr;
  readonly isolation: Isolation;
  readonly owner: string;
  readonly stateDir: string;
  readonly #runtimeDir: string;
  readonly #options: AgentDesktopOptions;
  readonly #userSockets: string[];
  /** The nested compositor, pinned by start time so a recycled pid is never mistaken for it. */
  readonly #process: ProcessRef;
  readonly #held: Held;
  /** The desktop's one window on the host. */
  #hostAddress: string | undefined;
  #leaks = 0;
  /** The user's workspace the desktop is popped out to, if it is. */
  #poppedOut: number | undefined;
  #pointer: Promise<Pointer> | undefined;
  #lastActivity = Date.now();
  #timer: NodeJS.Timeout | undefined;
  #stopWatchdog: (() => void) | undefined;
  #stopping: Promise<void> | undefined;
  /** Calls holding the keyboard focus (see holdFocus), and the changes to the hold, in order. */
  #focusHolds = 0;
  #focusChanges: Promise<void> = Promise.resolve();
  /** Moves of the host window, one at a time (keepDrawing, popOut, sendBack). */
  #hostMoves: Promise<unknown> = Promise.resolve();
  /** A keepDrawing() queued behind the move under way, which later calls share. */
  #placing: Promise<string[]> | undefined;
  /** The user went to its regular workspace while a special one was open: it stays home until that closes. */
  #stayHome = false;
  /** The host watcher lost its event socket: nothing would tell it to go home, so it never waits on its regular workspace. */
  #unwatched = false;
  /** When its frames were last wanted (see #mayPark). */
  #framesWantedAt = 0;
  /** What the host's monitors show, read once for every desktop by the host watcher, for the queued keepDrawing(). */
  #nextShown: Promise<ShownWorkspaces> | undefined;
  /** Where its host window was last seen or moved to by this desktop; undefined: not known. */
  #lastAt: string | undefined;

  private constructor(init: {
    id: string;
    options: AgentDesktopOptions;
    nested: NestedInstance;
    isolation: Isolation;
    owner: string;
    stateDir: string;
    runtimeDir: string;
    userSockets: string[];
    held: Held;
  }) {
    super();
    const { width, height } = parseSize(init.options.size ?? "1280x800");
    this.id = init.id;
    this.workspace = `special:kleinagent-${init.id}`;
    this.parking = `kleinagent-${init.id}`;
    this.width = width;
    this.height = height;
    this.pid = init.nested.pid;
    this.instance = init.nested.instance;
    this.socket = init.nested.socket;
    this.hypr = new DesktopHypr(init.nested.instance, init.options.hypr);
    this.host = init.options.host;
    this.isolation = init.isolation;
    this.owner = init.owner;
    this.stateDir = init.stateDir;
    this.#runtimeDir = init.runtimeDir;
    this.#options = init.options;
    this.#userSockets = init.userSockets;
    this.#process = { pid: init.nested.pid, start: init.nested.start };
    this.#held = init.held;
  }

  /**
   * Spawns the desktop and returns once it renders: isolation first (private
   * bus, homes, shims), then the nested Hyprland through the host, found by
   * pid, its window put where it draws (see keepDrawing), then one
   * screenshot as the health check. From then on the host's new windows are
   * watched for any other window of this desktop.
   */
  static async start(options: AgentDesktopOptions): Promise<AgentDesktop> {
    const id = options.id ?? randomBytes(4).toString("hex");
    assertDesktopId(id);
    const owner = options.owner ?? (await ownerToken());
    const claim = await claimDesktopId(id);
    let watch: HostWatch | undefined;
    let unsupervise: (() => void) | undefined;
    try {
      // Before anything of the desktop exists: should this Klein end without
      // stopping it, the supervisor ends it (see supervisor.ts).
      unsupervise = await superviseOwner(owner);
      watch = await watchHost(options.host);
      return await AgentDesktop.#start(id, owner, options, { claim, watch, unsupervise });
    } catch (error) {
      // All no-ops if a stop() already let them go.
      watch?.release();
      releaseDesktopId(id, claim);
      unsupervise?.();
      throw error;
    }
  }

  static async #start(id: string, owner: string, options: AgentDesktopOptions, held: Held): Promise<AgentDesktop> {
    const size = options.size ?? "1280x800";
    const { width, height } = parseSize(size);
    const noNewPrivs = await findNoNewPrivs(options.noNewPrivsHelper);
    if (!noNewPrivs) {
      throw new DesktopError(
        "the agent desktop needs setpriv (util-linux) or Klein's klein-nnp helper, which keep its apps from asking for administrator rights on your screen",
      );
    }
    const stateDir = join(options.stateDir, "desktops", id);
    const runtimeRoot = options.runtimeDir ?? join(realRuntimeDir(), "klein-computer");
    const runtimeDir = join(runtimeRoot, id);
    await mkdir(stateDir, { recursive: true });
    // Whatever an earlier desktop with this id left (its Klein was killed) goes: the id is claimed, nothing runs there.
    await rm(runtimeDir, { recursive: true, force: true });
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    // Klein's own dir in $XDG_RUNTIME_DIR; a caller-provided root is left as is.
    if (options.runtimeDir === undefined) await chmod(runtimeRoot, 0o700);
    // Whose it is, for the sweep of a later Klein should this one be killed (see sweep.ts).
    await writeDesktopRecord(runtimeDir, { owner });

    const hostSocket = (await listInstances(options.hypr)).find((i) => i.instance === options.host.instance)?.wl_socket;
    const userSockets = hostSocket ? [hostSocket] : [];
    const a11yLauncher = options.a11yLauncher === undefined ? await findA11yLauncher() : options.a11yLauncher;
    const a11yRegistry = options.a11yRegistry === undefined ? await findA11yRegistry() : options.a11yRegistry;
    const isolation = await Isolation.start({
      desktopId: id,
      owner,
      stateDir,
      runtimeDir,
      homesDir: options.homesDir,
      ...(options.profile ? { profile: options.profile } : {}),
      ...(options.dbusDaemon ? { dbusDaemon: options.dbusDaemon } : {}),
      a11yLauncher: a11yLauncher ?? null,
      a11yRegistry: a11yRegistry ?? null,
      ...(options.browser ? { browser: options.browser } : {}),
    }).catch(async (error: unknown) => {
      await rm(runtimeDir, { recursive: true, force: true });
      throw error;
    });
    // Its TMPDIR may be under another temp dir than a later Klein's.
    await writeDesktopRecord(runtimeDir, { owner, tmpDir: isolation.tmpDir }).catch(async (error: unknown) => {
      await isolation.stop();
      await rm(runtimeDir, { recursive: true, force: true });
      throw error;
    });

    let nested: NestedInstance;
    try {
      const configPath = join(stateDir, "hypr.lua");
      await writeFile(configPath, await desktopConfig(size));
      nested = await spawnNested({
        host: options.host,
        configPath,
        workspace: `special:kleinagent-${id}`,
        width,
        height,
        env: isolation.desktopEnv(),
        marker: { name: DESKTOP_MARKER, value: id },
        logPath: join(stateDir, "hyprland.log"),
        hyprland: options.hyprland ?? (await findExecutable("Hyprland")) ?? "/usr/bin/Hyprland",
        noNewPrivs,
        ...(options.spawnTimeoutMs ? { timeoutMs: options.spawnTimeoutMs } : {}),
        ...(options.hypr ? { hypr: options.hypr } : {}),
      });
    } catch (error) {
      await isolation.stop();
      await rm(runtimeDir, { recursive: true, force: true });
      throw error;
    }

    const desktop = new AgentDesktop({ id, options, nested, isolation, owner, stateDir, runtimeDir, userSockets, held });
    try {
      await writeDesktopRecord(runtimeDir, { owner, tmpDir: isolation.tmpDir, hyprland: { instance: nested.instance, pid: nested.pid } });
      await isolation.linkDisplay(nested.socket);
      // Before the first frame: while the user has a special workspace open
      // there is none on the spawn's special workspace.
      await desktop.#adoptHostWindow(options.spawnTimeoutMs ?? 5000);
      await desktop.keepHostWindowHidden();
      await desktop.#waitForFirstFrame(options.spawnTimeoutMs ?? 5000).catch(async (error: unknown) => {
        // Paused, not broken: the user went to its regular workspace meanwhile, or it could not move there.
        const blocking = await desktop.keepDrawing().catch(() => [] as string[]);
        if (blocking.length > 0) throw new DesktopPausedError(blocking, (error as Error).message);
        throw error;
      });
    } catch (error) {
      // As after a crash: keep hyprland.log, the only record of why it did not render.
      await desktop.stop("crashed");
      throw error;
    }
    desktop.#startTimer();
    return desktop;
  }

  /** Marks the desktop as in use, postponing the idle shutdown. */
  touch(): void {
    this.#lastActivity = Date.now();
  }

  get stopped(): boolean {
    return this.#stopping !== undefined;
  }

  /**
   * Starts an app inside the desktop with hl.exec_cmd on the nested instance,
   * so it inherits the desktop's environment (its socket, private bus and
   * homes, no DISPLAY) rather than Klein's. `argv` comes from a resolved
   * desktop entry plus the model's args; every word is quoted here and never
   * interpreted by a shell.
   */
  async launch(argv: readonly string[], options: LaunchOptions = {}): Promise<Launch> {
    if (options.env) assertLaunchEnv(options.env);
    await this.#ensureRunning();
    this.touch();
    const token = randomUUID();
    // The isolation and the markers go last, so nothing can override them.
    const env = { ...options.env, ...(await this.isolation.launchEnv(this.socket, options.profile)), [LAUNCH_MARKER]: token };
    await this.hypr.exec(`exec ${envCommand({ unset: [], set: env }, argv)}`);
    return { token };
  }

  async clients(): Promise<HyprClient[]> {
    await this.#ensureRunning();
    return this.hypr.clients();
  }

  /** Windows whose process came from this launch (forked helpers included). */
  async windowsOf(launch: Launch): Promise<HyprClient[]> {
    const clients = await this.clients();
    const owned = await Promise.all(
      clients.map(async (client) => (await readEnviron(client.pid))?.get(LAUNCH_MARKER) === launch.token),
    );
    return clients.filter((_, index) => owned[index]);
  }

  /**
   * The first mapped window of `launch`. A single-instance app (Chromium or
   * Firefox per profile, a GApplication over the desktop's bus) hands a
   * second launch to the process already running, whose windows carry the
   * token of the launch that started it: with `also` (those earlier tokens)
   * and `except` (the windows open before this launch), a new window of
   * theirs counts as this launch's.
   */
  async waitForWindow(
    launch: Launch,
    timeoutMs = 15_000,
    handedOff: { also?: readonly string[]; except?: ReadonlySet<string> } = {},
  ): Promise<HyprClient> {
    const deadline = Date.now() + timeoutMs;
    const also = new Set(handedOff.also ?? []);
    for (;;) {
      const clients = (await this.clients()).filter((client) => client.mapped);
      const tokens = await Promise.all(clients.map(async (client) => (await readEnviron(client.pid))?.get(LAUNCH_MARKER)));
      const window =
        clients.find((_, index) => tokens[index] === launch.token) ??
        clients.find((client, index) => tokens[index] !== undefined && also.has(tokens[index]) && !handedOff.except?.has(client.address));
      if (window) {
        this.touch();
        return window;
      }
      if (Date.now() > deadline) throw new DesktopError("the app did not open a window in time");
      await sleep(50);
    }
  }

  async screenshot(options: Omit<CaptureOptions, "run" | "userSockets"> = {}): Promise<Buffer> {
    await this.#ensureRunning();
    this.touch();
    return capture(this.socket, { ...options, userSockets: this.#userSockets });
  }

  /**
   * A frame for Klein's live view. Unlike screenshot() it is not activity:
   * watching an idle desktop must not keep it from closing.
   */
  async peek(options: Omit<CaptureOptions, "run" | "userSockets"> = {}): Promise<Buffer> {
    await this.#ensureRunning();
    return capture(this.socket, { ...options, userSockets: this.#userSockets });
  }

  /** The desktop's pointer (klein-input), started on first use and restarted if it died. */
  async pointer(): Promise<Pointer> {
    await this.#ensureRunning();
    this.touch();
    const helper = this.#options.inputHelper;
    if (!helper) throw new DesktopError("pointer input is unavailable: the klein-input helper is missing");
    // Chained, so concurrent callers share one helper.
    const next = (this.#pointer ?? Promise.resolve(undefined))
      .catch(() => undefined)
      .then(async (pointer) => {
        if (pointer && !pointer.closed) return pointer;
        // The helper stays connected for the desktop's life, so check once
        // more that the socket name is still this compositor's.
        const listed = (await listInstances(this.#options.hypr)).find((instance) => instance.pid === this.pid);
        if (listed?.wl_socket !== this.socket) throw new DesktopError(`agent desktop ${this.id} no longer serves ${this.socket}`);
        return Pointer.start(helper, this.socket, { userSockets: this.#userSockets });
      });
    this.#pointer = next;
    return next;
  }

  /** Types text into the desktop's focused window. `signal` ends wtype at once (the user pressed Stop). */
  async type(text: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.#ensureRunning();
    this.touch();
    await typeText(this.socket, text, { ...this.#options.keyboard, ...options, userSockets: this.#userSockets });
  }

  /** Presses a chord such as "ctrl+l" in the desktop. */
  async keys(combo: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.#ensureRunning();
    this.touch();
    await pressKeys(this.socket, combo, { ...this.#options.keyboard, ...options, userSockets: this.#userSockets });
  }

  /** Gives a window of the desktop its keyboard focus (the desktop's own seat; the host is not involved). */
  async focus(address: string): Promise<void> {
    await this.#ensureRunning();
    this.touch();
    await this.hypr.dispatch("focus", { window: `address:${address}` });
  }

  /**
   * Keeps the keyboard focus where it is until the returned function is
   * called: a window that opens, or asks for focus, meanwhile does not take it
   * (klein_hold_focus in hypr.lua); a focus Klein dispatches still moves it.
   * Holds of parallel calls overlap; the last release lets go.
   */
  async holdFocus(): Promise<() => Promise<void>> {
    await this.#ensureRunning();
    this.#focusHolds++;
    try {
      await this.#setFocusHold(true);
    } catch (error) {
      this.#focusHolds--;
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      if (--this.#focusHolds === 0 && !this.stopped) await this.#setFocusHold(false).catch(() => {});
    };
  }

  /** One change of the hold at a time, in the order asked: a release must not overtake the next hold. */
  #setFocusHold(held: boolean): Promise<void> {
    const change = this.#focusChanges.then(() => this.hypr.eval(`klein_hold_focus(${held})`));
    this.#focusChanges = change.catch(() => {});
    return change;
  }

  /** Asks a window of the desktop to close, as its close button would. */
  async close(address: string): Promise<void> {
    await this.#ensureRunning();
    this.touch();
    await this.hypr.dispatch("window.close", { window: `address:${address}` });
  }

  /** Text on the desktop's own clipboard (never the user's). */
  async readClipboard(): Promise<string> {
    await this.#ensureRunning();
    this.touch();
    return readClipboard(this.socket, { userSockets: this.#userSockets, env: this.#markers() });
  }

  /** Puts text on the desktop's own clipboard (never the user's). */
  async writeClipboard(text: string): Promise<void> {
    await this.#ensureRunning();
    this.touch();
    // The markers make the wl-copy that keeps serving it part of the desktop, so stop() ends it.
    await writeClipboard(this.socket, text, { userSockets: this.#userSockets, env: this.#markers() });
  }

  /**
   * Ends the pointer helper without stopping the desktop (the user pressed
   * Stop): it releases any held buttons on the way out, and the next pointer
   * call starts a new one.
   */
  async releaseInput(): Promise<void> {
    const current = this.#pointer;
    const pointer = await current?.catch(() => undefined);
    // A pointer() call meanwhile chained a helper of its own onto it: that one stays theirs.
    if (this.#pointer === current) this.#pointer = undefined;
    await pointer?.close().catch(() => {});
  }

  /** Where the agent's pointer was last put, if it has been used. */
  async pointerPosition(): Promise<{ x: number; y: number } | undefined> {
    const pointer = await this.#pointer?.catch(() => undefined);
    return pointer && !pointer.closed ? pointer.position : undefined;
  }

  /** The user's workspace the desktop is popped out to (see popOut), or undefined while it is hidden. */
  get poppedOut(): number | undefined {
    return this.#poppedOut;
  }

  /**
   * Pop out, on the user's request only: the desktop's window moves to their
   * `workspace` (a numbered one; a special workspace shown would stop every
   * other agent desktop from drawing) without following it, so their view
   * stays where it is until they go there, and becomes focusable for their
   * own pointer and keyboard. The host watcher keeps guarding every other
   * window of the desktop. sendBack() hides it again.
   */
  async popOut(workspace: number): Promise<void> {
    await this.#ensureRunning();
    await this.#moveOnHost(async () => {
      const window = await this.hostWindow();
      if (!window) throw new DesktopError(`agent desktop ${this.id} has no window on its host`);
      await this.host.eval(showWindowLua(workspace, window.address));
      this.#poppedOut = workspace;
      this.#lastAt = undefined;
    });
    this.touch();
  }

  /** Back to the hidden workspace, unfocusable, as at spawn (or where it draws meanwhile, see keepDrawing). */
  async sendBack(): Promise<void> {
    if (this.stopped) return;
    await this.#moveOnHost(async () => {
      const window = await this.hostWindow();
      if (!window) throw new DesktopError(`agent desktop ${this.id} has no window on its host`);
      const shown = await this.host.shownWorkspaces().catch(() => ({ active: [], special: [] }));
      const target = drawingWorkspace(this.workspace, this.parking, shown, this.#stayHome || this.#unwatched || !this.#mayPark());
      await this.host.eval(hideWindowLua(workspaceSelector(target), window.address));
      this.#poppedOut = undefined;
      // hyprctl answers "ok" to a move the dispatcher dropped: where it went is read back.
      this.#lastAt = (await this.hostWindow().catch(() => undefined))?.workspace.name;
    });
    this.touch();
  }

  /**
   * Puts the desktop's host window where it keeps drawing (see
   * drawingWorkspace): on its hidden special workspace, or on its hidden
   * regular one while the user has a special workspace open, if they agreed
   * to that and its frames are wanted (see #mayPark). The host watcher calls
   * it whenever what the host's monitors show changes, and Klein whenever
   * whether its frames are wanted does; calls before a screenshot catch up on
   * anything they missed. Resolves to the
   * special workspaces that keep the desktop from drawing all the same
   * (none while it draws): the user is on its regular workspace, or the move
   * failed. A popped out desktop is left where the user put it. Should a
   * monitor show its regular workspace and it cannot go home, it is stopped
   * as leaked. `shown`: the host watcher's read of the monitors.
   */
  keepDrawing(shown?: Promise<ShownWorkspaces>): Promise<string[]> {
    // The latest read wins; without one the check reads for itself.
    this.#nextShown = shown;
    // Events come in bursts: calls meanwhile share the one queued check.
    if (this.#placing) return this.#placing;
    const placing = this.#moveOnHost(async () => {
      this.#placing = undefined;
      const shown = this.#nextShown;
      this.#nextShown = undefined;
      return this.#place(shown);
    });
    this.#placing = placing;
    return placing;
  }

  async #place(watcherRead: Promise<ShownWorkspaces> | undefined): Promise<string[]> {
    if (this.stopped || this.#poppedOut !== undefined) return [];
    // Waiting on its regular workspace where it should not (see placement):
    // home whatever the monitors show, before any read that could fail.
    if ((this.#stayHome || this.#unwatched) && this.#lastAt === this.parking) await this.#sendHome().catch(() => {});
    // stayHome: so that the user's workspace cycle meets it once, not every time round.
    const where = (at: string, shown: ShownWorkspaces) =>
      placement({ at, own: this.workspace, parking: this.parking, shown, stayHome: this.#stayHome, unwatched: this.#unwatched, mayPark: this.#mayPark() });
    // Most events are the user's workspace switches: a window known to be
    // home that stays there needs no read of the clients.
    if (watcherRead && this.#lastAt === this.workspace) {
      const shown = await watcherRead;
      const next = where(this.workspace, shown);
      if (!next.target) {
        this.#stayHome = next.stayHome;
        return blockingWorkspaces(this.workspace, shown);
      }
    }
    const [window, shown] = await Promise.all([this.hostWindow(), watcherRead ?? this.host.shownWorkspaces()]);
    if (!window) return [];
    let at = window.workspace.name;
    const next = where(at, shown);
    this.#stayHome = next.stayHome;
    this.#lastAt = at;
    if (next.target) {
      const moved = await this.host.eval(hideWindowLua(workspaceSelector(next.target), window.address)).then(
        () => true,
        (error: unknown) => {
          console.warn(`klein computer: could not move agent desktop ${this.id} to ${next.target}: ${(error as Error).message}`);
          return false;
        },
      );
      // hyprctl answers "ok" to a move the dispatcher dropped (measured on
      // Hyprland 0.56), so where the window went is read back. Unread, it is
      // taken to be where it was asked to go, but not trusted later on.
      const after = await this.hostWindow().then((client) => ({ client }), () => undefined);
      if (after && !after.client) return [];
      at = after?.client?.workspace.name ?? (moved ? next.target : at);
      this.#lastAt = after ? at : undefined;
    }
    if (at === this.parking && shown.active.includes(at)) {
      // On the user's screen, under their pointer, and it could not go home.
      console.warn(`klein computer: agent desktop ${this.id} is shown on ${at} and could not go home; stopping the desktop`);
      void this.stop("leaked");
      return shown.special;
    }
    return blockingWorkspaces(at, shown);
  }

  /**
   * Whether it may wait on its regular workspace: the user agreed, and its
   * frames are wanted now or were in the last PARK_LINGER_MS.
   */
  #mayPark(): boolean {
    if (this.#options.drawWhileSpecialOpen?.() !== true) return false;
    if (this.#options.wantsFrames?.() === true) this.#framesWantedAt = Date.now();
    return Date.now() - this.#framesWantedAt < (this.#options.parkLingerMs ?? PARK_LINGER_MS);
  }

  /**
   * Moves the host window home by its known address, with no read of the
   * host first: for when it must leave its regular workspace whatever the
   * monitors show. Where it went is not known until the next read.
   */
  async #sendHome(): Promise<void> {
    await this.host.eval(hideWindowLua(this.workspace, this.#hostAddress!));
    this.#lastAt = undefined;
  }

  /** Runs `move` once the host window's previous move is done. */
  #moveOnHost<T>(move: () => Promise<T>): Promise<T> {
    const next = this.#hostMoves.catch(() => {}).then(move);
    this.#hostMoves = next;
    return next;
  }

  #markers(): Record<string, string> {
    return { [DESKTOP_MARKER]: this.id, [OWNER_MARKER]: this.owner };
  }

  /** The nested Hyprland's window in the host compositor. */
  async hostWindow(): Promise<HyprClient | undefined> {
    const address = this.#hostAddress;
    return (await this.host.clients()).find((client) => (address ? client.address === address : client.pid === this.pid));
  }

  /** One frame within `timeoutMs`: the desktop is up and rendering. */
  async healthy(timeoutMs = 2000): Promise<boolean> {
    if (this.stopped || !(await isRunning(this.#process))) return false;
    try {
      await capture(this.socket, { format: "ppm", timeoutMs, userSockets: this.#userSockets });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Ends the desktop: the pointer helper, the compositor (SIGTERM, SIGKILL
   * after 3 s), the private bus, then anything else still carrying this
   * desktop's marker. Its files go too, except after a crash or a leak,
   * when the Hyprland log is worth keeping. Agent profiles stay. The id is
   * free again once this resolves. Safe to call more than once.
   */
  stop(reason: DesktopExitReason = "stopped"): Promise<void> {
    this.#stopping ??= (async () => {
      try {
        clearInterval(this.#timer);
        this.#stopWatchdog?.();
        const pointer = await this.#pointer?.catch(() => undefined);
        await pointer?.close().catch(() => {});
        await terminateProcesses([this.#process], 3000);
        await this.isolation.stop();
        await reapOrphans({ desktops: [this.id], owner: this.owner, includeLive: true, graceMs: 1000 });
        // Again: an app that outlived the bus may have written there since.
        await this.isolation.removeTmpDir();
        await removeInstanceDir(realRuntimeDir(), this.instance, this.pid);
        await rm(this.#runtimeDir, { recursive: true, force: true });
        if (reason !== "crashed" && reason !== "leaked") await rm(this.stateDir, { recursive: true, force: true });
      } finally {
        // Only now may the id be used again: everything above is keyed by it.
        this.#held.watch.release();
        releaseDesktopId(this.id, this.#held.claim);
        // Nothing of it is left for the supervisor to end.
        this.#held.unsupervise();
      }
      this.emit("exit", reason);
    })();
    // A start() with this id waits for it.
    this.#held.claim.stopped ??= this.#stopping;
    return this.#stopping;
  }

  /**
   * Every call that reaches the nested compositor starts here. Helpers find
   * it by socket name (wayland-N), and names are handed out first-free, so a
   * crashed desktop's name may already belong to another compositor. While
   * the very process that was spawned runs, it holds the name; once it is
   * gone the desktop is stopped as crashed, without waiting for the timer.
   */
  async #ensureRunning(): Promise<void> {
    if (this.stopped) throw new DesktopError(`agent desktop ${this.id} has stopped`);
    if (!(await isRunning(this.#process))) {
      void this.stop("crashed");
      throw new DesktopError(`agent desktop ${this.id} has crashed; see ${this.logPath}`);
    }
  }

  /** The nested Hyprland's log (kept after a crash). */
  get logPath(): string {
    return join(this.stateDir, "hyprland.log");
  }

  async #waitForFirstFrame(timeoutMs: number): Promise<void> {
    // Measured: first good screenshot 400-474 ms after spawn.
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await capture(this.socket, { format: "ppm", timeoutMs: 1000, userSockets: this.#userSockets });
        return;
      } catch (error) {
        if (Date.now() > deadline || !(await isRunning(this.#process))) {
          throw new DesktopError(`the agent desktop does not render: ${(error as Error).message}; see ${this.logPath}`);
        }
        await sleep(20);
      }
    }
  }

  /**
   * Finds the desktop's own window on the host (by pid; it is the only one)
   * and hands the desktop to the host watcher, which from now on moves any
   * other window of the desktop off the user's screen and tells it when it
   * may have to move to keep drawing.
   */
  async #adoptHostWindow(timeoutMs: number): Promise<void> {
    // Mapped: the spawn's rules apply on mapping, which would undo an earlier move.
    // That comes after the nested compositor's first commit, so it has the spawn's budget.
    const deadline = Date.now() + timeoutMs;
    let window = await this.hostWindow().catch(() => undefined);
    while (!window?.mapped && Date.now() < deadline) {
      await sleep(20);
      window = await this.hostWindow().catch(() => undefined);
    }
    if (!window?.mapped) throw new DesktopError(`the agent desktop's window did not appear on its host; see ${this.logPath}`);
    this.#hostAddress = window.address;
    this.#lastAt = window.workspace.name;
    this.#held.watch.add(this.#watched(window.address));
  }

  #watched(hostAddress: string): WatchedDesktop {
    return {
      id: this.id,
      owner: this.owner,
      pid: this.pid,
      workspace: this.workspace,
      hostAddress,
      onLeak: (leak) => this.#onLeak(leak),
      onShownChange: (events, shown) => this.#onShownChange(events, shown),
      onWatchLost: () => this.#onWatchLost(),
      onWatchRestored: () => this.#onWatchRestored(),
    };
  }

  #onShownChange(events: readonly HostEvent[], shown: Promise<ShownWorkspaces>): void {
    // The user landed on its regular workspace: home, even if they have left
    // again by the time the monitors are read (holding Super+Tab), and before
    // any read of the host, which could fail. Should the move itself fail,
    // the desktop is on their screen: it is stopped.
    if (events.some((event) => event.name === "workspace" && event.data === this.parking)) {
      this.#stayHome = true;
      void this.#moveOnHost(async () => {
        if (this.stopped || this.#poppedOut !== undefined || this.#lastAt === this.workspace) return;
        await this.#sendHome().catch((error: unknown) => {
          console.warn(`klein computer: agent desktop ${this.id} could not go home from ${this.parking}: ${(error as Error).message}; stopping the desktop`);
          void this.stop("leaked");
        });
      });
    }
    // Reads where the window is: a move home the host dropped is caught there.
    void this.keepDrawing(shown).catch(() => {});
  }

  /**
   * Without the host's events nothing would send its window home when the
   * user lands on its regular workspace, so it goes home and stays there
   * (paused while a special workspace is open) until the host watcher has
   * them again (it connects again by itself, see leak-watch.ts).
   */
  #onWatchLost(): void {
    if (this.stopped) return;
    this.#unwatched = true;
    void this.keepDrawing().catch(() => {});
  }

  /** The host watcher has the host's events again; what it missed meanwhile is read afresh. */
  #onWatchRestored(): void {
    if (this.stopped) return;
    this.#unwatched = false;
    void this.keepDrawing().catch(() => {});
  }

  /**
   * A second window of this desktop opened on its host; the watcher has
   * already moved it to the hidden workspace. Once is logged; a second time
   * the desktop is stopped, since something in it keeps doing so.
   */
  #onLeak(leak: HostLeak): void {
    if (this.stopped) return;
    this.#leaks++;
    console.warn(
      `klein computer: agent desktop ${this.id} opened a window on its host; ` +
        (leak.moved ? `moved it to ${this.workspace}` : "could not move it") +
        (this.#leaks > 1 ? "; stopping the desktop" : ""),
    );
    this.emit("leak", leak);
    if (this.#leaks > 1 || !leak.moved) void this.stop("leaked");
  }

  /**
   * Defense in depth: the spawn rules put the window on the hidden special
   * workspace; if it is anywhere but there or its hidden regular one while
   * no monitor shows that (and not popped out), move it there without
   * following. Returns whether it had to. Either way it then goes where it
   * keeps drawing (keepDrawing; should that fail, the next one catches up).
   */
  async keepHostWindowHidden(): Promise<boolean> {
    const moved = await this.#moveOnHost(async () => {
      const window = await this.hostWindow().catch(() => undefined);
      if (!window || this.#poppedOut !== undefined) return false;
      const at = window.workspace.name;
      this.#lastAt = at;
      if (at === this.workspace) return false;
      if (at === this.parking) {
        const shown = await this.host.shownWorkspaces().catch(() => undefined);
        if (shown && !shown.active.includes(at)) return false;
      }
      await this.host.dispatch("window.move", hostWindowMove(this.workspace, window.address));
      // Not read back here: the keepDrawing() below does.
      this.#lastAt = undefined;
      return true;
    });
    await this.keepDrawing().catch(() => [] as string[]);
    return moved;
  }

  #startTimer(): void {
    const idle = this.#options.idleTimeoutMs ?? DEFAULT_IDLE_MS;
    this.#timer = setInterval(async () => {
      if (this.stopped) return;
      if (!(await isRunning(this.#process))) return void this.stop("crashed");
      // While it waits on its regular workspace, or nobody knows where it is,
      // it is checked again: its frames may no longer be wanted (see
      // #mayPark), so it goes home, out of the user's workspace cycle, and a
      // check that failed or a move the host dropped is caught within 2 s.
      if (this.#lastAt === this.parking || (this.#lastAt === undefined && this.#poppedOut === undefined)) {
        void this.keepDrawing().catch(() => {});
      }
      if (this.#options.busy?.()) this.touch();
      else if (idle > 0 && Date.now() - this.#lastActivity > idle) void this.stop("idle");
    }, Math.min(2000, idle > 0 ? idle : 2000));
    this.#timer.unref();
    this.#stopWatchdog = watchResponsive(
      (timeoutMs) => this.hypr.ping(timeoutMs),
      () => void this.#killHung(),
      this.#options.watchdog,
    );
  }

  /** The compositor stopped answering: SIGKILL works even on a stopped process. */
  async #killHung(): Promise<void> {
    if (this.stopped) return;
    if (await isRunning(this.#process)) signal(this.pid, "SIGKILL");
    await this.stop("crashed");
  }
}
