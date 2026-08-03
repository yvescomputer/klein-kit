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
  if (isWindows(context.platform)) {
    return environmentValue(context.env, "USERPROFILE", context.platform) ?? context.home();
  }
  return context.env["HOME"] ?? context.home();
}

/** OpenCode follows XDG_DATA_HOME, then LOCALAPPDATA on native Windows. */
export function opencodeAuthPath(context: PlatformContext = currentPlatform): string {
  const path = pathForPlatform(context.platform);
  const xdgData = environmentValue(context.env, "XDG_DATA_HOME", context.platform);
  if (xdgData) return path.join(xdgData, "opencode", "auth.json");
  if (isWindows(context.platform)) {
    const localAppData = environmentValue(context.env, "LOCALAPPDATA", context.platform)
      ?? environmentValue(context.env, "APPDATA", context.platform)
      ?? path.join(userHome(context), "AppData", "Local");
    return path.join(localAppData, "opencode", "auth.json");
  }
  return path.join(userHome(context), ".local", "share", "opencode", "auth.json");
}

/** Pi documents its default as ~/.pi/agent on every OS; USERPROFILE is Windows' home. */
export function piAgentDirectory(context: PlatformContext = currentPlatform): string {
  const configured = environmentValue(context.env, "PI_CODING_AGENT_DIR", context.platform);
  return configured
    ?? pathForPlatform(context.platform).join(userHome(context), ".pi", "agent");
}

export function cursorBinaryFallbacks(context: PlatformContext = currentPlatform): string[] {
  const path = pathForPlatform(context.platform);
  if (isWindows(context.platform)) {
    // Cursor's native Windows installer writes PowerShell launchers here. npm
    // .cmd shims are found through PATH/PATHEXT before these fallbacks are tried.
    const installRoot = environmentValue(context.env, "LOCALAPPDATA", context.platform)
      ?? path.join(userHome(context), "AppData", "Local");
    return [
      path.join(installRoot, "cursor-agent", "agent.ps1"),
      path.join(installRoot, "cursor-agent", "cursor-agent.ps1"),
    ];
  }
  return [
    path.join(userHome(context), ".local", "bin", "agent"),
    path.join(userHome(context), ".local", "bin", "cursor-agent"),
  ];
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
