import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DESKTOP_MARKER } from "../markers.js";
import { readEnviron, runFile, type Runner } from "../proc.js";

export interface SessionSearch {
  run?: Runner;
  procRoot?: string;
}

/**
 * What a program needs to reach the user's desktop when Klein was started
 * outside of it (over SSH, or as a service): the desktop's own word for it in
 * the user's systemd, else a Hyprland that isn't inside another one. Undefined
 * when nobody is signed in to a Wayland desktop.
 */
export async function findWaylandSession(env: NodeJS.ProcessEnv = process.env, search: SessionSearch = {}): Promise<Record<string, string> | undefined> {
  const runtime = env["XDG_RUNTIME_DIR"] || `/run/user/${process.getuid?.() ?? 0}`;
  const run = search.run ?? runFile;
  const shown = await run("systemctl", ["--user", "show-environment"], { env: { ...env, XDG_RUNTIME_DIR: runtime }, timeoutMs: 2000 }).catch(() => undefined);
  const known = new Map((shown?.code === 0 ? shown.stdout.toString("utf8") : "").split("\n").flatMap((line) => {
    const eq = line.indexOf("=");
    return eq > 0 ? [[line.slice(0, eq), line.slice(eq + 1)] as const] : [];
  }));
  const display = known.get("WAYLAND_DISPLAY");
  if (display && await isSocket(join(runtime, display))) {
    const signature = known.get("HYPRLAND_INSTANCE_SIGNATURE");
    return { XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: display, ...(signature ? { HYPRLAND_INSTANCE_SIGNATURE: signature } : {}) };
  }
  for (const signature of (await readdir(join(runtime, "hypr")).catch(() => [])).sort()) {
    const [pid, socket] = (await readFile(join(runtime, "hypr", signature, "hyprland.lock"), "utf8").catch(() => "")).split("\n");
    if (!pid || !socket || !await isSocket(join(runtime, socket))) continue;
    const environ = await readEnviron(Number(pid), search.procRoot);
    // One inside another desktop is an agent's, or someone's test.
    if (!environ || environ.has(DESKTOP_MARKER) || environ.has("WAYLAND_DISPLAY")) continue;
    return { XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: socket, HYPRLAND_INSTANCE_SIGNATURE: signature };
  }
  return undefined;
}

const isSocket = (path: string) => stat(path).then((info) => info.isSocket(), () => false);
