import { access, constants, stat } from "node:fs/promises";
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

const WHICH_CACHE_TTL_MS = 300_000;
const VERSION_PROBE_TTL_MS = 300_000;
const whichCache = new Map<string, { value: string | undefined; expiresAt: number }>();
const whichInFlight = new Map<string, Promise<string | undefined>>();
interface CachedVersionProbe {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  value: string;
  expiresAt: number;
}
const versionProbeCache = new Map<string, CachedVersionProbe>();
const versionProbeInFlight = new Map<string, Promise<string | undefined>>();

/** Clear cached executable resolutions and version probes (primarily for tests or after PATH/install mutations). */
export function clearWhichCache(): void {
  whichCache.clear();
  whichInFlight.clear();
  versionProbeCache.clear();
  versionProbeInFlight.clear();
}

/** Invalidate cached executable resolution for one binary/path, or everything when omitted. */
export function invalidateWhich(target?: string): void {
  if (target === undefined) {
    clearWhichCache();
    return;
  }
  const suffix = `\0${target}`;
  for (const key of whichCache.keys()) {
    if (key.endsWith(suffix)) whichCache.delete(key);
  }
  for (const key of whichInFlight.keys()) {
    if (key.endsWith(suffix)) whichInFlight.delete(key);
  }
  versionProbeCache.delete(target);
  const prefix = `${target}\0`;
  for (const key of versionProbeInFlight.keys()) {
    if (key.startsWith(prefix)) versionProbeInFlight.delete(key);
  }
}

function defaultCacheKey(kind: "which" | "resolve", target: string, runtime: WhichRuntime): string {
  const pathValue = environmentValue(runtime.env, "PATH", runtime.platform) ?? "";
  const pathext = isWindows(runtime.platform)
    ? (environmentValue(runtime.env, "PATHEXT", runtime.platform) ?? "")
    : "";
  return `${kind}\0${runtime.platform}\0${pathValue}\0${pathext}\0${target}`;
}

async function cachedDefault(
  key: string,
  compute: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const now = Date.now();
  const cached = whichCache.get(key);
  if (cached !== undefined && cached.expiresAt > now) return cached.value;

  const pending = whichInFlight.get(key);
  if (pending !== undefined) return pending;

  const work = compute().then(
    (value) => {
      whichCache.set(key, { value, expiresAt: Date.now() + WHICH_CACHE_TTL_MS });
      whichInFlight.delete(key);
      return value;
    },
    (error: unknown) => {
      whichInFlight.delete(key);
      throw error;
    },
  );
  whichInFlight.set(key, work);
  return work;
}

/** Find an executable on PATH. Returns its absolute path or undefined. */
export async function which(
  binary: string,
  runtime: WhichRuntime = defaultRuntime,
): Promise<string | undefined> {
  if (runtime === defaultRuntime) {
    return cachedDefault(defaultCacheKey("which", binary, runtime), () => whichParallel(binary, runtime));
  }
  return whichSequential(binary, runtime);
}

async function whichSequential(binary: string, runtime: WhichRuntime): Promise<string | undefined> {
  const path = pathForPlatform(runtime.platform);
  const pathValue = environmentValue(runtime.env, "PATH", runtime.platform) ?? "";
  const extensions = executableExtensions(binary, runtime);
  const mode = isWindows(runtime.platform) ? constants.F_OK : constants.X_OK;
  for (const entry of pathValue.split(path.delimiter)) {
    const dir = isWindows(runtime.platform) && entry.startsWith('"') && entry.endsWith('"')
      ? entry.slice(1, -1)
      : entry;
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = path.join(dir, `${binary}${extension}`);
      try {
        await runtime.access(candidate, mode);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

async function whichParallel(binary: string, runtime: WhichRuntime): Promise<string | undefined> {
  const path = pathForPlatform(runtime.platform);
  const pathValue = environmentValue(runtime.env, "PATH", runtime.platform) ?? "";
  const extensions = executableExtensions(binary, runtime);
  const mode = isWindows(runtime.platform) ? constants.F_OK : constants.X_OK;
  const win = isWindows(runtime.platform);
  const candidates: string[] = [];
  for (const entry of pathValue.split(path.delimiter)) {
    const dir = win && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
    if (!dir) continue;
    for (const extension of extensions) {
      candidates.push(path.join(dir, `${binary}${extension}`));
    }
  }
  if (candidates.length === 0) return undefined;
  const checks = await Promise.all(
    candidates.map((candidate) => runtime.access(candidate, mode).then(() => true, () => false)),
  );
  for (let i = 0; i < checks.length; i++) {
    if (checks[i]) return candidates[i];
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
  if (runtime === defaultRuntime) {
    return cachedDefault(defaultCacheKey("resolve", candidate, runtime), () => resolveDirectParallel(candidate, runtime));
  }
  return resolveDirect(candidate, runtime);
}

/**
 * Probe multiple binary names / fallback paths concurrently and return the
 * first match in candidate priority order.
 */
export async function whichFirst(
  candidates: readonly (string | undefined)[],
  envOrRuntime?: NodeJS.ProcessEnv | WhichRuntime,
): Promise<string | undefined> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    unique.push(candidate);
  }
  if (unique.length === 0) return undefined;
  const runtime: WhichRuntime = envOrRuntime === undefined
    ? defaultRuntime
    : isWhichRuntime(envOrRuntime)
      ? envOrRuntime
      : { platform: defaultRuntime.platform, env: envOrRuntime, access: defaultRuntime.access };
  const resolved = await Promise.all(unique.map((candidate) => resolveExecutable(candidate, runtime)));
  for (let i = 0; i < resolved.length; i++) {
    if (resolved[i] !== undefined) return resolved[i];
  }
  return undefined;
}

function isWhichRuntime(value: NodeJS.ProcessEnv | WhichRuntime): value is WhichRuntime {
  return typeof (value as Partial<WhichRuntime>).access === "function"
    && typeof (value as Partial<WhichRuntime>).platform === "string";
}

async function resolveDirect(candidate: string, runtime: WhichRuntime): Promise<string | undefined> {
  const mode = isWindows(runtime.platform) ? constants.F_OK : constants.X_OK;
  for (const extension of executableExtensions(candidate, runtime)) {
    const resolved = `${candidate}${extension}`;
    try {
      await runtime.access(resolved, mode);
      return resolved;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

async function resolveDirectParallel(candidate: string, runtime: WhichRuntime): Promise<string | undefined> {
  const mode = isWindows(runtime.platform) ? constants.F_OK : constants.X_OK;
  const extensions = executableExtensions(candidate, runtime);
  if (extensions.length <= 1) return resolveDirect(candidate, runtime);
  const candidates = extensions.map((extension) => `${candidate}${extension}`);
  const checks = await Promise.all(
    candidates.map((resolved) => runtime.access(resolved, mode).then(() => true, () => false)),
  );
  for (let i = 0; i < checks.length; i++) {
    if (checks[i]) return candidates[i];
  }
  return undefined;
}

/**
 * Run a binary for its version/status output; undefined on any failure.
 * `--version` probes are cached by target file stat `(dev, ino, size, mtimeMs)`
 * with single-flight deduplication and a 5 min ceiling so repeated detection
 * refreshes don't re-spawn every installed CLI.
 */
export async function probe(
  binary: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<string | undefined> {
  if (args.length === 1 && args[0] === "--version") {
    const info = await stat(binary).catch(() => undefined);
    if (info !== undefined) {
      const now = Date.now();
      const cached = versionProbeCache.get(binary);
      if (
        cached !== undefined
        && cached.dev === info.dev
        && cached.ino === info.ino
        && cached.size === info.size
        && cached.mtimeMs === info.mtimeMs
        && cached.expiresAt > now
      ) {
        return cached.value;
      }
      const flightKey = `${binary}\0${info.dev}\0${info.ino}\0${info.size}\0${info.mtimeMs}`;
      const pending = versionProbeInFlight.get(flightKey);
      if (pending !== undefined) return pending;

      const work = runCommand(binary, args, { timeoutMs })
        .then((result) => {
          if (result?.code !== 0) return undefined;
          const value = result.stdout.trim();
          versionProbeCache.set(binary, {
            dev: info.dev,
            ino: info.ino,
            size: info.size,
            mtimeMs: info.mtimeMs,
            value,
            expiresAt: Date.now() + VERSION_PROBE_TTL_MS,
          });
          return value;
        })
        .finally(() => {
          if (versionProbeInFlight.get(flightKey) === work) versionProbeInFlight.delete(flightKey);
        });
      versionProbeInFlight.set(flightKey, work);
      return work;
    }
    versionProbeCache.delete(binary);
  }
  const result = await runCommand(binary, args, { timeoutMs });
  return result?.code === 0 ? result.stdout.trim() : undefined;
}

/** Extensions `prepareSpawn` can actually execute on Windows, native binaries first. */
const SUPPORTED_WINDOWS_EXTENSIONS = new Set([".EXE", ".COM", ".CMD", ".BAT", ".PS1"]);
const DEFAULT_WINDOWS_PATHEXT = ".EXE;.COM;.CMD;.BAT;.PS1";

function executableExtensions(binary: string, runtime: WhichRuntime): string[] {
  if (!isWindows(runtime.platform)) return [""];
  const path = pathForPlatform(runtime.platform);
  if (path.extname(binary)) return [""];
  // Filter PATHEXT to extensions `prepareSpawn` can launch (dropping .VBS/.JS/.MSC
  // cuts Windows fs.access() fan-out by ~60%) and prioritize native .EXE first so
  // native executables beat .CMD/.PS1 shims sitting in the same directory.
  const configured = environmentValue(runtime.env, "PATHEXT", runtime.platform)
    ?? DEFAULT_WINDOWS_PATHEXT;
  const seen = new Set<string>();
  const filtered: string[] = [];
  for (const raw of configured.split(";")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    const upper = ext.toUpperCase();
    if (!SUPPORTED_WINDOWS_EXTENSIONS.has(upper) || seen.has(upper)) continue;
    seen.add(upper);
    filtered.push(ext);
  }
  if (filtered.length === 0) return [".EXE", ".COM", ".CMD", ".BAT", ".PS1"];
  const exeIndex = filtered.findIndex((ext) => ext.toUpperCase() === ".EXE");
  if (exeIndex > 0) {
    const [exe] = filtered.splice(exeIndex, 1);
    filtered.unshift(exe!);
  }
  return filtered;
}
