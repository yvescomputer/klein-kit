// The agent desktop's clipboard: wl-paste and wl-copy on its own Wayland
// socket. The nested seat has a clipboard of its own, so nothing here ever
// reads or changes the user's.

import { spawn } from "node:child_process";
import { helperEnv } from "./isolation.js";
import { runFile } from "./proc.js";
import type { Runner } from "./proc.js";
import { assertAgentSocket } from "./socket.js";

export class ClipboardError extends Error {
  override name = "ClipboardError";
}

export interface ClipboardOptions {
  /** Sockets known to be the user's, refused like Klein's own WAYLAND_DISPLAY. */
  userSockets?: readonly string[];
  /** Added to the helper's environment, e.g. the desktop's markers so its stop() reaps a lingering wl-copy. */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  wlPaste?: string;
  wlCopy?: string;
  run?: Runner;
}

/** Text on the desktop's clipboard; "" when it holds nothing (or nothing textual). */
export async function readClipboard(socket: string, options: ClipboardOptions = {}): Promise<string> {
  assertAgentSocket(socket, options.userSockets);
  const run = options.run ?? runFile;
  const result = await run(options.wlPaste ?? "wl-paste", ["--no-newline", "--type", "text"], {
    env: { ...helperEnv(socket), ...options.env },
    timeoutMs: options.timeoutMs ?? 5000,
  });
  if (result.code === 0) return result.stdout.toString("utf8");
  // wl-paste exits 1 with "Nothing is copied" (or "No suitable type of content copied").
  if (result.code === 1 && /nothing is copied|no suitable type/i.test(result.stderr)) return "";
  throw new ClipboardError(
    result.code === null ? `wl-paste timed out on ${socket}` : `wl-paste failed: ${result.stderr.trim() || `exit ${result.code}`}`,
  );
}

/**
 * Puts text on the desktop's clipboard. wl-copy forks a child that keeps
 * serving the text until something else is copied or the compositor goes
 * away, so its output is not collected (a pipe would stay open with that
 * child); only the parent's exit is awaited.
 */
export async function writeClipboard(socket: string, text: string, options: ClipboardOptions = {}): Promise<void> {
  assertAgentSocket(socket, options.userSockets);
  const child = spawn(options.wlCopy ?? "wl-copy", ["--type", "text/plain;charset=utf-8"], {
    env: { ...helperEnv(socket), ...options.env },
    stdio: ["pipe", "ignore", "ignore"],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new ClipboardError(`wl-copy timed out on ${socket}`));
    }, options.timeoutMs ?? 5000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new ClipboardError(`cannot run wl-copy: ${error.message}`));
    });
    child.once("exit", (code, sig) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new ClipboardError(`wl-copy failed (${sig ?? code})`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(text);
  });
}
