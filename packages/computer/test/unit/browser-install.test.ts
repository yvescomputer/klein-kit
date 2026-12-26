import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserInstallPaths, browserLaunch, browserSetup, installBrowserHost, refreshBrowserHost, uninstallBrowserHost } from "../../src/browser-install.js";
import { BrowserHub, browserSocketPath } from "../../src/browser-hub.js";
import { nativeFrame, NativeFrames } from "../../src/browser-host.js";

// Registry changes are simulated; tests never register a host in the user's browsers.
const registry = vi.hoisted(() => new Map<string, string>());
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = (file: string, args: string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      if (file !== "reg.exe") return actual.execFile(file, args, options as object, callback);
      const key = args[1]!;
      if (args[0] === "add") registry.set(key, args[args.indexOf("/d") + 1]!);
      if (args[0] === "delete") registry.delete(key);
      const value = registry.get(key);
      queueMicrotask(() => callback(args[0] === "query" && !value ? new Error("not found") : null, value ? `REG_SZ    ${value}` : "", ""));
      return {};
    };
  Object.defineProperty(execFile, promisify.custom, { value: (file: string, args: string[], options: unknown) => new Promise((resolve, reject) => execFile(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }))) });
  return { ...actual, execFile };
});

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const work of cleanup.splice(0).reverse()) await work();
  registry.clear();
  vi.unstubAllEnvs();
});

async function fixture(platform: "win32" | "darwin") {
  const dir = await mkdtemp(join(tmpdir(), "klein-browser-install-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const paths = { platform, configHome: join(dir, "profiles"), dataDir: join(dir, "data with spaces %!&", "browser") };
  await mkdir(join(paths.configHome, platform === "win32" ? "Google/Chrome/User Data" : "Google/Chrome"), { recursive: true });
  const extensionSource = join(dir, "extension");
  await mkdir(extensionSource);
  await writeFile(join(extensionSource, "manifest.json"), JSON.stringify({ version: "1.2.3" }));
  const nativeHost = join(dir, "signed native host");
  await writeFile(nativeHost, "relay", { mode: 0o755 });
  return { dir, paths, extensionSource, nativeHost, runtime: process.execPath, hostScript: join(dir, "host.mjs") };
}

describe("cross-platform browser installation", () => {
  it.runIf(process.platform === "win32")("keeps a stable private pipe identity across native host launches", async () => {
    const options = await fixture("win32");
    vi.stubEnv("LOCALAPPDATA", options.dir);
    const first = browserSocketPath();
    const identity = await readFile(join(options.dir, "Klein", "browser-pipe-id"), "utf8");
    expect(first).toBe(`\\\\.\\pipe\\klein-browser-${identity}`);
    expect(browserSocketPath()).toBe(first);
    await writeFile(join(options.dir, "Klein", "browser-pipe-id"), "invalid");
    expect(() => browserSocketPath()).toThrow(/endpoint file is invalid/);
  });
  it("uses platform-specific profile and data directories", () => {
    expect(browserInstallPaths({ LOCALAPPDATA: "C:/Users/test/Local" }, "win32").configHome).toBe("C:/Users/test/Local");
    expect(browserInstallPaths({}, "darwin").configHome).toMatch(/Library[\\/]Application Support$/);
    expect(browserLaunch("chrome", "darwin")).toEqual({ command: "/usr/bin/open", args: ["-a", "Google Chrome", "chrome://extensions/"] });
    expect(browserLaunch("edge", "win32").command).toBe("Microsoft/Edge/Application/msedge.exe");
  });

  it.each(["win32", "darwin"] as const)("installs, refreshes and removes a %s connector", async (platform) => {
    const options = await fixture(platform);
    expect((await browserSetup(options.paths)).setUp).toBe(false);
    const installed = await installBrowserHost(options);
    expect(installed).toMatchObject({ setUp: true, extensionVersion: "1.2.3", browsers: [{ id: "chrome", installed: true }] });
    const manifestPath = platform === "win32"
      ? join(options.paths.dataDir, "dev.klein.browser.json")
      : join(options.paths.configHome, "Google/Chrome/NativeMessagingHosts/dev.klein.browser.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const launcher = await readFile(manifest.path, "utf8");
    if (platform === "win32") {
      expect(registry.get("HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\dev.klein.browser")).toBe(manifestPath);
      expect(launcher).toContain("setlocal DisableDelayedExpansion");
      expect(launcher).toContain("ELECTRON_RUN_AS_NODE=1");
      registry.clear();
      expect((await browserSetup(options.paths)).setUp).toBe(false);
      await installBrowserHost(options);
    } else {
      expect(launcher).toContain(options.nativeHost);
      expect(launcher).not.toContain("ELECTRON_RUN_AS_NODE");
      const { nativeHost: _nativeHost, ...missingHost } = options;
      await expect(installBrowserHost(missingHost)).rejects.toThrow(/missing the macOS browser host/);
    }
    await refreshBrowserHost({ ...options, runtime: "updated runtime" });
    expect((await uninstallBrowserHost(options.paths)).setUp).toBe(false);
    expect(registry.size).toBe(0);
  });

  it.runIf(process.platform === "win32")("launches the Windows host and relays framed browser messages through a named pipe", async () => {
    const options = await fixture("win32");
    const hub = await BrowserHub.listen({ path: browserSocketPath(options.dir) });
    cleanup.push(() => hub.close());
    const moduleUrl = pathToFileURL(join(process.cwd(), "dist/browser-host.js")).href;
    await writeFile(options.hostScript, `import { runNativeHost } from ${JSON.stringify(moduleUrl)};\nawait runNativeHost({input:process.stdin,output:process.stdout,socketPath:${JSON.stringify(hub.path)}});\nprocess.exit(0);\n`);
    await installBrowserHost(options);
    const child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${join(options.paths.dataDir, "klein-browser-host.cmd")}""`], { windowsHide: true, windowsVerbatimArguments: true, stdio: "pipe" });
    cleanup.push(async () => { child.kill(); });
    const frames = new NativeFrames();
    const welcome = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("host did not connect")), 5000);
      child.once("error", reject);
      child.stdout.on("data", (chunk: Buffer) => {
        if (frames.push(chunk).some((message) => JSON.parse(message).type === "welcome")) { clearTimeout(timer); resolve(); }
      });
      child.stderr.on("data", (chunk) => { clearTimeout(timer); reject(new Error(String(chunk))); });
    });
    child.stdin.write(nativeFrame(JSON.stringify({ type: "hello", protocol: 1, version: "1.2.3", browser: "Chrome" })));
    await welcome;
    expect(hub.connections()).toMatchObject([{ browser: "Chrome", version: "1.2.3" }]);
    child.stdin.end();
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  });
});
