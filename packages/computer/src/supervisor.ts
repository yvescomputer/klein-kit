// Ends a Klein's agent desktops when that Klein goes away without stopping
// them. The nested Hyprland is a child of the user's compositor, so a Klein
// that crashes, is SIGKILLed or quits early would leave its desktops running
// hidden, rendering, unwatched by the leak watcher and the watchdog (both live
// in Klein), until some later Klein's reaper found them. Instead each owner
// gets a small supervisor process (assets/supervisor.cjs), run from Klein's
// own binary as plain Node, that blocks on a pipe from Klein. The kernel
// closes Klein's end whenever Klein ends, and the supervisor then ends every
// process carrying the owner's token, within a second or two.
//
// A desktop holds its owner's supervisor from before anything of it starts
// until its stop() has ended everything; the last one lets it go.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { Socket } from "node:net";
import { createInterface } from "node:readline";
import { readAsset } from "./assets.js";
import { DESKTOP_MARKER, OWNER_MARKER } from "./markers.js";
import { stopChild } from "./proc.js";

export interface SupervisorConfig {
  owner: string;
  procRoot?: string;
  /** How long the desktop's processes get between SIGTERM and SIGKILL (default 2 s). */
  graceMs?: number;
}

/**
 * Starts a supervisor for `config.owner` and resolves once it is armed. The
 * caller holds its stdin: closing it ends the owner's desktops, writing
 * "release" first does not.
 */
export async function spawnSupervisor(config: SupervisorConfig, timeoutMs = 10_000): Promise<ChildProcess> {
  const source = await readAsset("supervisor.cjs");
  // Not part of any desktop itself, so no reaper ever takes it for one.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[DESKTOP_MARKER];
  delete env[OWNER_MARKER];
  // Klein's own binary, which Electron runs as plain Node with this set. Not
  // detached: a Ctrl-C to Klein's process group is ignored there, and nothing
  // but Klein holds the pipe.
  env.ELECTRON_RUN_AS_NODE = "1";
  const child = spawn(process.execPath, ["-e", source], { env, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin!.on("error", () => {});
  child.stdin!.write(`${JSON.stringify(config)}\n`);
  try {
    await new Promise<void>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout! });
      const timer = setTimeout(() => finish(new Error("timed out")), timeoutMs);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        lines.close();
        child.off("exit", onExit);
        child.off("error", onError);
        if (error) reject(error);
        else resolve();
      };
      const onExit = (code: number | null, sig: NodeJS.Signals | null) => finish(new Error(`exited (${sig ?? code})`));
      const onError = (error: Error) => finish(error);
      child.once("exit", onExit);
      child.once("error", onError);
      lines.on("line", (line) => line === "ready" && finish());
    });
  } catch (error) {
    await stopChild(child, 1000);
    throw new Error(`the agent desktop supervisor did not start: ${(error as Error).message}`);
  }
  // Armed; from here on it must not keep Klein's event loop alive.
  child.stdout!.destroy();
  child.unref();
  (child.stdin as Socket).unref();
  return child;
}

/** The supervisor of one owner, shared by all of its desktops. */
class OwnerSupervisor {
  users = 0;
  #child: ChildProcess | undefined;
  #ready: Promise<void> | undefined;

  constructor(readonly config: SupervisorConfig) {}

  get child(): ChildProcess | undefined {
    return this.#child;
  }

  /** Holds the supervisor (starting it if needed); call the result to let go. */
  async acquire(): Promise<() => void> {
    this.users++;
    try {
      await this.#ensure();
    } catch (error) {
      this.#release();
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#release();
    };
  }

  #ensure(): Promise<void> {
    this.#ready ??= (async () => {
      const ready = spawnSupervisor(this.config);
      const child = await ready.catch((error: unknown) => {
        this.#ready = undefined;
        throw error;
      });
      if (this.users === 0) {
        // Every holder let go while it started.
        child.stdin!.end("release\n");
        this.#ready = undefined;
        return;
      }
      this.#child = child;
      child.once("exit", (code, sig) => {
        if (this.#child !== child) return;
        this.#child = undefined;
        this.#ready = undefined;
        if (this.users === 0) return;
        // Killed from outside (SIGTERM made it end the desktops first). Desktops
        // still running would be unguarded, so it is replaced.
        console.warn(`klein computer: the agent desktop supervisor exited (${sig ?? code}); starting a new one`);
        void this.#ensure().catch((error: Error) => console.warn(`klein computer: ${error.message}`));
      });
    })();
    return this.#ready;
  }

  #release(): void {
    if (--this.users > 0) return;
    const child = this.#child;
    if (!child) return;
    this.#child = undefined;
    this.#ready = undefined;
    // All of the owner's desktops have stopped: let it go without ending anything.
    child.stdin!.end("release\n");
  }
}

const supervisors = new Map<string, OwnerSupervisor>();

/**
 * Holds the supervisor of `owner` while one of its desktops exists, starting
 * it if needed. Resolves once it is armed; the returned function lets go.
 */
export function superviseOwner(owner: string): Promise<() => void> {
  let supervisor = supervisors.get(owner);
  if (!supervisor) {
    supervisor = new OwnerSupervisor({ owner });
    supervisors.set(owner, supervisor);
  }
  return supervisor.acquire();
}

/** The running supervisor of `owner`, if any (for tests). */
export function supervisorOf(owner: string): ChildProcess | undefined {
  return supervisors.get(owner)?.child;
}
