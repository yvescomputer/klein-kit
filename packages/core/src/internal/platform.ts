import { homedir } from "node:os";
import { posix, win32, type PlatformPath } from "node:path";

export interface PlatformContext {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home(): string;
}

export const currentPlatform: PlatformContext = {
  platform: process.platform,
  env: process.env,
  home: homedir,
};

export function isWindows(platform: NodeJS.Platform): boolean {
  return platform === "win32";
}

export function pathForPlatform(platform: NodeJS.Platform): PlatformPath {
  return isWindows(platform) ? win32 : posix;
}

/** Windows environment names are case-insensitive, including in injected test environments. */
export function environmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (!isWindows(platform)) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

export function userHome(context: PlatformContext = currentPlatform): string {
  // `os.homedir()` already prefers USERPROFILE on Windows and HOME on POSIX;
  // reading them here only exists so an injected context can override it.
  const name = isWindows(context.platform) ? "USERPROFILE" : "HOME";
  return environmentValue(context.env, name, context.platform) || context.home();
}

/**
 * OpenCode resolves its data directory through `xdg-basedir`, which has no
 * Windows branch: XDG_DATA_HOME, else `~/.local/share` on every platform. A
 * LOCALAPPDATA guess here would report every logged-in Windows user as unknown.
 */
export function opencodeAuthPath(context: PlatformContext = currentPlatform): string {
  const path = pathForPlatform(context.platform);
  const dataHome = environmentValue(context.env, "XDG_DATA_HOME", context.platform)
    || path.join(userHome(context), ".local", "share");
  return path.join(dataHome, "opencode", "auth.json");
}

/** Pi defaults to ~/.pi/agent on every OS and tilde-expands PI_CODING_AGENT_DIR. */
export function piAgentDirectory(context: PlatformContext = currentPlatform): string {
  const path = pathForPlatform(context.platform);
  const configured = environmentValue(context.env, "PI_CODING_AGENT_DIR", context.platform);
  if (!configured) return path.join(userHome(context), ".pi", "agent");
  if (configured === "~") return userHome(context);
  if (configured.startsWith("~/")) return path.join(userHome(context), configured.slice(2));
  return configured;
}

/**
 * Cursor's Windows installer unpacks into %LOCALAPPDATA%\cursor-agent and puts
 * it on PATH, shipping agent.exe next to .cmd and .ps1 shims. Candidates stay
 * extension-less so PATHEXT ordering prefers the native .exe over a shim.
 */
export function cursorBinaryFallbacks(context: PlatformContext = currentPlatform): string[] {
  const path = pathForPlatform(context.platform);
  if (isWindows(context.platform)) {
    const installRoot = environmentValue(context.env, "LOCALAPPDATA", context.platform)
      || path.join(userHome(context), "AppData", "Local");
    return [
      path.join(installRoot, "cursor-agent", "agent"),
      path.join(installRoot, "cursor-agent", "cursor-agent"),
    ];
  }
  return [
    path.join(userHome(context), ".local", "bin", "agent"),
    path.join(userHome(context), ".local", "bin", "cursor-agent"),
  ];
}

/** Where Antigravity's installer puts `agy` when that folder isn't on PATH. */
export function antigravityBinaryFallbacks(context: PlatformContext = currentPlatform): string[] {
  if (isWindows(context.platform)) return [];
  return [pathForPlatform(context.platform).join(userHome(context), ".local", "bin", "agy")];
}

/** Where Claude Code's native installer or Bun puts `claude` when those folders aren't on PATH. */
export function claudeBinaryFallbacks(context: PlatformContext = currentPlatform): string[] {
  const path = pathForPlatform(context.platform);
  const home = userHome(context);
  const bunInstall = environmentValue(context.env, "BUN_INSTALL", context.platform)
    || path.join(home, ".bun");
  return [
    path.join(home, ".local", "bin", "claude"),
    path.join(bunInstall, "bin", "claude"),
  ];
}

/** Where Codex's installer or Bun puts `codex` when those folders aren't on PATH. */
export function codexBinaryFallbacks(context: PlatformContext = currentPlatform): string[] {
  const path = pathForPlatform(context.platform);
  const home = userHome(context);
  const bunInstall = environmentValue(context.env, "BUN_INSTALL", context.platform)
    || path.join(home, ".bun");
  return [
    path.join(home, ".local", "bin", "codex"),
    path.join(bunInstall, "bin", "codex"),
  ];
}

/**
 * Layer environment objects, later layers winning. Windows variable names are
 * case-insensitive but a spread of `process.env` is not, so `{ PATH }` over an
 * inherited `Path` would reach the child as two entries — and libuv sorts the
 * block without deduplicating, leaving which one wins up to an unstable sort.
 */
export function mergeEnvironment(
  layers: ReadonlyArray<NodeJS.ProcessEnv | undefined>,
  platform: NodeJS.Platform = currentPlatform.platform,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  if (!isWindows(platform)) {
    for (const layer of layers) Object.assign(merged, layer);
    return merged;
  }
  const spellings = new Map<string, string>();
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer ?? {})) {
      const previous = spellings.get(name.toLowerCase());
      if (previous !== undefined && previous !== name) delete merged[previous];
      spellings.set(name.toLowerCase(), name);
      merged[name] = value;
    }
  }
  return merged;
}

export function pathsEqual(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const path = pathForPlatform(platform);
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  return isWindows(platform)
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

/**
 * Where a file packed into an Electron app's app.asar sits on disk. Electron's
 * fs reads inside the archive, but a separate process (an agent CLI loading
 * one of our files) can't, so the app unpacks such files next to it.
 */
export function asarUnpackedPath(path: string): string {
  return path.replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2");
}
