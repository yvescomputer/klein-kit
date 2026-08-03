import { access, constants } from "node:fs/promises";
import { currentPlatform, environmentValue, isWindows, pathForPlatform } from "./platform.js";
import { runCommand } from "./process.js";

export interface WhichRuntime {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  access(path: string, mode?: number): Promise<void>;
}

const defaultRuntime: WhichRuntime = {
  platform: currentPlatform.platform,
  env: currentPlatform.env,
  access,
};

/** Find an executable on PATH. Returns its absolute path or undefined. */
export async function which(
  binary: string,
  runtime: WhichRuntime = defaultRuntime,
): Promise<string | undefined> {
  const path = pathForPlatform(runtime.platform);
  const pathValue = environmentValue(runtime.env, "PATH", runtime.platform) ?? "";
  const extensions = executableExtensions(binary, runtime);
  for (const entry of pathValue.split(path.delimiter)) {
    const dir = isWindows(runtime.platform) && entry.startsWith('"') && entry.endsWith('"')
      ? entry.slice(1, -1)
      : entry;
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = path.join(dir, `${binary}${extension}`);
      try {
        await runtime.access(candidate, isWindows(runtime.platform) ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

/** Resolve either a path-like override or a command name using platform rules. */
export async function resolveExecutable(
  candidate: string,
  runtime: WhichRuntime = defaultRuntime,
): Promise<string | undefined> {
  const path = pathForPlatform(runtime.platform);
  if (!path.isAbsolute(candidate) && !/[\\/]/.test(candidate)) return which(candidate, runtime);
  for (const extension of executableExtensions(candidate, runtime)) {
    const resolved = `${candidate}${extension}`;
    try {
      await runtime.access(resolved, isWindows(runtime.platform) ? constants.F_OK : constants.X_OK);
      return resolved;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

/** Run a binary for its version/status output; undefined on any failure. */
export async function probe(
  binary: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<string | undefined> {
  const result = await runCommand(binary, args, { timeoutMs });
  return result?.code === 0 ? result.stdout.trim() : undefined;
}

function executableExtensions(binary: string, runtime: WhichRuntime): string[] {
  if (!isWindows(runtime.platform)) return [""];
  const path = pathForPlatform(runtime.platform);
  if (path.extname(binary)) return [""];
  // PATHEXT is set on every real Windows install; the fallback deliberately
  // lists only what `prepareSpawn` knows how to launch, not the OS default
  // (which also carries .VBS/.JS and friends that need a script host).
  const configured = environmentValue(runtime.env, "PATHEXT", runtime.platform)
    ?? ".COM;.EXE;.BAT;.CMD;.PS1";
  const extensions = configured
    .split(";")
    .map((extension) => extension.trim())
    .filter(Boolean)
    .map((extension) => extension.startsWith(".") ? extension : `.${extension}`);
  return [...new Set(extensions)];
}
