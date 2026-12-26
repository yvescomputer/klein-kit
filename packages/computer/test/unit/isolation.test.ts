import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readlink, stat } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  a11yServiceFile,
  applyEnv,
  assertLaunchEnv,
  assertPrivateRuntimeDir,
  busDaemonEnv,
  desktopExecQuote,
  envCommand,
  findNoNewPrivs,
  helperEnv,
  mimeappsList,
  NO_SESSION_BUS,
  NO_SYSTEM_BUS,
  openDesktopEntry,
  openShim,
  pkexecShim,
  Isolation,
  privateBusConfig,
  privateTmpDir,
  profileHome,
  SESSION_ENV,
} from "../../src/isolation.js";
import { DESKTOP_MARKER, OWNER_MARKER } from "../../src/markers.js";
import { isAlive } from "../../src/proc.js";

const posix = process.platform !== "win32";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "klein-iso-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("the session environment", () => {
  it("strips the user's display, buses and HiDPI factors but keeps the exec-rule token", () => {
    for (const name of ["DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "AT_SPI_BUS_ADDRESS", "NOTIFY_SOCKET", "HYPRLAND_INSTANCE_SIGNATURE", "GDK_SCALE", "XDG_ACTIVATION_TOKEN"]) {
      expect(SESSION_ENV).toContain(name);
    }
    // The host finds the desktop's window rules through it.
    expect(SESSION_ENV).not.toContain("HL_EXEC_RULE_TOKEN");
    // The nested Hyprland connects to its host through it.
    expect(SESSION_ENV).not.toContain("WAYLAND_DISPLAY");
    expect(SESSION_ENV).not.toContain("XDG_RUNTIME_DIR");
    for (const name of ["SSH_AUTH_SOCK", "GPG_AGENT_INFO", "XDG_SESSION_ID"]) expect(SESSION_ENV).toContain(name);
  });

  it("points helpers at the agent desktop only, with no way to the user's bus", () => {
    const env = helperEnv("wayland-7", {
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-1",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      PATH: "/usr/bin",
      GDK_SCALE: "3",
    });
    expect(env).toEqual({
      WAYLAND_DISPLAY: "wayland-7",
      DBUS_SESSION_BUS_ADDRESS: NO_SESSION_BUS,
      DBUS_SYSTEM_BUS_ADDRESS: NO_SYSTEM_BUS,
      PATH: "/usr/bin",
    });
  });

  it("refuses launch variables that would undo the isolation", () => {
    expect(() => assertLaunchEnv({ LANG: "de_DE.UTF-8", MOZ_ENABLE_WAYLAND: "1", XDG_DATA_DIRS: "/usr/share" })).not.toThrow();
    for (const name of [
      "KLEIN_COMPUTER_DESKTOP",
      "KLEIN_COMPUTER_OWNER",
      "KLEIN_COMPUTER_LAUNCH",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      "DBUS_SYSTEM_BUS_ADDRESS",
      "DISPLAY",
      "BROWSER",
      "PATH",
      "HOME",
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "HL_EXEC_RULE_TOKEN",
      "HYPRLAND_INSTANCE_SIGNATURE",
      "SSH_AUTH_SOCK",
      "TMPDIR",
      "TMUX_TMPDIR",
    ]) {
      expect(() => assertLaunchEnv({ LANG: "C", [name]: "x" }), name).toThrow(new RegExp(`cannot set ${name}`));
    }
  });
});

describe("envCommand", () => {
  const plan = {
    unset: ["DISPLAY", "NOTIFY_SOCKET"],
    set: { LIBSEAT_BACKEND: "seatd", HYPRLAND_NO_SD_VARS: "1", ODD: "it's $HOME `x`" },
    prependPath: ["/opt/klein shim/bin"],
  };

  it("renders env -u ... -- assignments PATH command", () => {
    expect(envCommand(plan, ["/usr/bin/Hyprland", "--config", "/a b/hypr.lua"])).toBe(
      "env -u DISPLAY -u NOTIFY_SOCKET -- LIBSEAT_BACKEND=seatd HYPRLAND_NO_SD_VARS=1 ODD='it'\\''s $HOME `x`' " +
        "PATH='/opt/klein shim/bin':\"$PATH\" /usr/bin/Hyprland --config '/a b/hypr.lua'",
    );
  });

  it("rejects names and commands env would misread", () => {
    expect(() => envCommand({ unset: ["A B"], set: {} }, ["x"])).toThrow();
    expect(() => envCommand({ unset: [], set: { "X=Y": "1" } }, ["x"])).toThrow();
    expect(() => envCommand({ unset: [], set: {} }, ["A=1"])).toThrow();
    expect(() => envCommand({ unset: [], set: {}, prependPath: ["/a:/b"] }, ["x"])).toThrow();
    expect(() => envCommand({ unset: [], set: {} }, [])).toThrow();
  });

  it.skipIf(!posix)("runs under /bin/sh with exactly that environment", () => {
    const command = envCommand(plan, ["sh", "-c", 'printf "%s|%s|%s|%s" "${DISPLAY-unset}" "$LIBSEAT_BACKEND" "$ODD" "${PATH%%:*}"']);
    const out = execFileSync("/bin/sh", ["-c", command], { env: { ...process.env, DISPLAY: ":0", PATH: "/usr/bin:/bin" } });
    expect(out.toString()).toBe("unset|seatd|it's $HOME `x`|/opt/klein shim/bin");
  });

  it("applies the same plan to an object", () => {
    expect(applyEnv({ DISPLAY: ":0", PATH: "/usr/bin", KEEP: "1" }, plan)).toEqual({
      KEEP: "1",
      LIBSEAT_BACKEND: "seatd",
      HYPRLAND_NO_SD_VARS: "1",
      ODD: "it's $HOME `x`",
      PATH: "/opt/klein shim/bin:/usr/bin",
    });
  });
});

describe("the private bus", () => {
  it("refuses the user's runtime dir for the a11y launcher", () => {
    expect(() => assertPrivateRuntimeDir({ XDG_RUNTIME_DIR: "/run/user/1000" }, "/run/user/1000")).toThrow(/user's own/);
    expect(() => assertPrivateRuntimeDir({ XDG_RUNTIME_DIR: "/run/user/1000/" }, "/run/user/1000")).toThrow(/user's own/);
    expect(() => assertPrivateRuntimeDir({}, "/run/user/1000")).toThrow(/private XDG_RUNTIME_DIR/);
    expect(() => assertPrivateRuntimeDir({ XDG_RUNTIME_DIR: "/run/user/1000/klein-computer/a/rt" }, "/run/user/1000")).not.toThrow();
    const real = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`;
    expect(() => busDaemonEnv({}, { runtimeDir: real, desktopId: "a", owner: "1" })).toThrow();
  });

  it("gives the daemon (and what it activates) a private, marked environment", () => {
    const env = busDaemonEnv(
      {
        DISPLAY: ":0",
        WAYLAND_DISPLAY: "wayland-1",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        PATH: "/usr/bin",
        XDG_RUNTIME_DIR: "/run/user/1000",
      },
      { runtimeDir: "/run/user/1000/klein-computer/ab/rt", desktopId: "ab", owner: "42:7" },
    );
    expect(env.DISPLAY).toBeUndefined();
    expect(env.WAYLAND_DISPLAY).toBeUndefined();
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1000/klein-computer/ab/rt");
    expect(env.GSETTINGS_BACKEND).toBe("memory");
    expect(env.DBUS_SYSTEM_BUS_ADDRESS).toBe(NO_SYSTEM_BUS);
    expect(env[DESKTOP_MARKER]).toBe("ab");
    expect(env[OWNER_MARKER]).toBe("42:7");
  });

  it("has one listen address, one service dir and no standard service dirs", async () => {
    const config = await privateBusConfig({ socketPath: "/run/user/1/klein-computer/x/bus", serviceDir: "/data/a&b/services" });
    expect(config).toContain("<listen>unix:path=/run/user/1/klein-computer/x/bus</listen>");
    expect(config.match(/<servicedir>/g)).toHaveLength(1);
    expect(config).toContain("<servicedir>/data/a&amp;b/services</servicedir>");
    expect(config).not.toMatch(/<standard_session_servicedirs|<include|<servicehelper/);
    expect(config).toContain('send_member="UpdateActivationEnvironment"');
    expect(config).not.toContain("{{");
  });

  it("activates the a11y launcher directly, not through systemd", () => {
    const service = a11yServiceFile("/usr/lib/at-spi-bus-launcher");
    expect(service).toBe('[D-BUS Service]\nName=org.a11y.Bus\nExec="/usr/lib/at-spi-bus-launcher"\n');
    expect(service).not.toContain("SystemdService");
  });
});

describe.skipIf(!posix)("the private bus process", () => {
  async function startWith(script: string) {
    const dir = await tempDir();
    const daemon = join(dir, "fake-dbus-daemon");
    await writeFile(daemon, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const isolation = await Isolation.start({
      desktopId: "t",
      owner: "1:1",
      stateDir: join(dir, "state"),
      runtimeDir: join(dir, "rt"),
      homesDir: join(dir, "homes"),
      tmpRoot: dir,
      dbusDaemon: daemon,
      a11yLauncher: null,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    cleanups.push(() => isolation.stop());
    return { dir, isolation };
  }

  it("reads the address from fd 3 and never blocks the daemon's output", async () => {
    // 200 KiB on stdout and stderr: a pipe nobody drains would block at 64 KiB.
    const { dir, isolation } = await startWith(
      'echo "unix:path=/x/bus,guid=1" >&3; head -c 204800 /dev/zero; head -c 204800 /dev/zero >&2; touch "$0.done"; exec sleep 300',
    );
    expect(isolation.busAddress).toBe("unix:path=/x/bus,guid=1");
    const done = join(dir, "fake-dbus-daemon.done");
    for (let i = 0; i < 200 && !existsSync(done); i++) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(done)).toBe(true);
  });

  it("reports why the daemon failed, from its log", async () => {
    await expect(startWith('echo "Failed to bind socket" >&2; exit 1')).rejects.toThrow(/did not start: exited \(1\): Failed to bind socket/);
  });

  it("notices a daemon that dies at once, without waiting for the timeout", async () => {
    // Under load the exit used to land before anyone listened, and the start
    // waited out its 5 s; many at once made that likely.
    const started = Date.now();
    const results = await Promise.allSettled(Array.from({ length: 16 }, () => startWith("exit 1")));
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason.message).toMatch(/exited \(1\)/);
    }
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("reports a daemon that closes its address pipe and keeps running", async () => {
    await expect(startWith("exec 3>&-; exec sleep 300")).rejects.toThrow(/closed its address pipe without printing an address/);
  });

  it("gives apps a private runtime dir with only the desktop's display in it", async () => {
    const { dir, isolation } = await startWith('echo "unix:path=/x/bus" >&3; exec sleep 300');
    const env = await isolation.launchEnv("wayland-4", "agent-web");
    const home = join(dir, "homes", "agent-web");
    expect(env).toEqual({
      XDG_RUNTIME_DIR: join(dir, "rt", "rt"),
      TMPDIR: isolation.tmpDir,
      TMUX_TMPDIR: isolation.tmpDir,
      WAYLAND_DISPLAY: "wayland-4",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/x/bus",
      DBUS_SYSTEM_BUS_ADDRESS: NO_SYSTEM_BUS,
      BROWSER: join(dir, "state", "bin", "klein-browser"),
      [DESKTOP_MARKER]: "t",
      [OWNER_MARKER]: "1:1",
      HOME: join(home, "home"),
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
    });
    expect((await stat(join(home, "home"))).mode & 0o777).toBe(0o700);
    expect((await stat(env.XDG_RUNTIME_DIR!)).mode & 0o777).toBe(0o700);
    await isolation.linkDisplay("wayland-4", "/run/user/1234");
    expect(await readlink(join(env.XDG_RUNTIME_DIR!, "wayland-4"))).toBe("/run/user/1234/wayland-4");
    await expect(isolation.linkDisplay("../bus")).rejects.toThrow(TypeError);
  });

  it("closes the system bus to the desktop and everything in it", async () => {
    const { dir, isolation } = await startWith('echo "unix:path=/x/bus" >&3; exec sleep 300');
    const plan = isolation.desktopEnv();
    expect(plan.set.DBUS_SYSTEM_BUS_ADDRESS).toBe(NO_SYSTEM_BUS);
    expect((await isolation.launchEnv("wayland-4")).DBUS_SYSTEM_BUS_ADDRESS).toBe(NO_SYSTEM_BUS);
    // The pkexec shim sits next to xdg-open, first on the desktop's PATH.
    expect(plan.prependPath).toEqual([join(dir, "state", "bin")]);
    expect((await stat(join(dir, "state", "bin", "pkexec"))).mode & 0o111).not.toBe(0);
    expect(isolation.pkexecLog).toBe(join(dir, "state", "pkexec-requests.log"));
  });

  it("gives the desktop a private TMPDIR, outside the user's runtime dir, and removes it on stop", async () => {
    const { dir, isolation } = await startWith('echo "unix:path=/x/bus" >&3; exec sleep 300');
    expect(isolation.tmpDir.startsWith(join(dir, "klein-computer-t-"))).toBe(true);
    expect((await stat(isolation.tmpDir)).mode & 0o777).toBe(0o700);
    expect(isolation.desktopEnv().set).toMatchObject({ TMPDIR: isolation.tmpDir, TMUX_TMPDIR: isolation.tmpDir });
    await writeFile(join(isolation.tmpDir, "qipc_sharedmemory"), "");
    await isolation.stop();
    expect(existsSync(isolation.tmpDir)).toBe(false);
  });

  it("runs AppImages without their setuid fusermount mount", async () => {
    const { isolation } = await startWith('echo "unix:path=/x/bus" >&3; exec sleep 300');
    expect(isolation.desktopEnv().set.APPIMAGE_EXTRACT_AND_RUN).toBe("1");
  });

  it("does not signal a daemon that already died (its pid may be reused)", async () => {
    const { isolation } = await startWith('echo "unix:path=/x/bus" >&3; exec sleep 300');
    const pid = isolation.busPid!;
    process.kill(pid, "SIGKILL");
    // Gone from the process table once Node has reaped it (and seen its exit).
    for (let i = 0; i < 200 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setImmediate(r));
    const kill = vi.spyOn(ChildProcess.prototype, "kill");
    try {
      await isolation.stop();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe.skipIf(!posix)("no_new_privs", () => {
  it("prefers setpriv, falls back to the bundled helper, and is absent without both", async () => {
    const dir = await tempDir();
    const bin = join(dir, "bin");
    await mkdir(bin);
    const helper = join(dir, "klein-nnp");
    await writeFile(helper, "#!/bin/sh\n", { mode: 0o755 });
    expect(await findNoNewPrivs(helper, bin)).toEqual([helper]);
    expect(await findNoNewPrivs(undefined, bin)).toBeUndefined();
    expect(await findNoNewPrivs(join(dir, "missing"), bin)).toBeUndefined();
    await writeFile(join(bin, "setpriv"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await findNoNewPrivs(helper, bin)).toEqual([join(bin, "setpriv"), "--no-new-privs"]);
  });

  it.skipIf(process.platform !== "linux")("is really set by setpriv --no-new-privs, for every child", async () => {
    const prefix = await findNoNewPrivs();
    if (!prefix) return;
    // cat runs as a child of sh: no_new_privs is inherited and cannot be cleared.
    const status = execFileSync(prefix[0]!, [...prefix.slice(1), "sh", "-c", "cat /proc/self/status"], { encoding: "utf8" });
    expect(status).toMatch(/^NoNewPrivs:\s+1$/m);
  });
});

describe("open shims", () => {
  it("quotes Exec= per the Desktop Entry spec", () => {
    expect(desktopExecQuote(["/a b/shim"])).toBe('"/a b/shim"');
    expect(desktopExecQuote(['/x"$`\\%'])).toBe('"/x\\\\"\\\\$\\\\`\\\\\\\\%%"');
    expect(() => desktopExecQuote(["a\nb"])).toThrow();
  });

  it("makes the shim the default for web links in the agent profile", () => {
    expect(mimeappsList()).toContain("x-scheme-handler/https=klein-open.desktop");
    const entry = openDesktopEntry("/state/bin/klein-browser");
    expect(entry).toContain('Exec="/state/bin/klein-browser" %u');
    expect(entry).toContain("NoDisplay=true");
  });

  it.skipIf(!posix)("records the request and never calls the real xdg-open", async () => {
    const dir = await tempDir();
    const log = join(dir, "open requests.log");
    const shim = join(dir, "xdg-open");
    await writeFile(shim, openShim({ logPath: log }), { mode: 0o755 });
    const result = spawnSync(shim, ["https://example.com/?q=1&x='y'"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(result.status).toBe(3);
    expect(await readFile(log, "utf8")).toMatch(/^\d+\n$/);
  });

  it.skipIf(!posix)("refuses pkexec and records the request", async () => {
    const dir = await tempDir();
    const log = join(dir, "pkexec requests.log");
    const shim = join(dir, "pkexec");
    await writeFile(shim, pkexecShim({ logPath: log }), { mode: 0o755 });
    const result = spawnSync(shim, ["--user", "root", "touch", join(dir, "pwned")], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(result.status).toBe(127);
    expect(result.stderr).toMatch(/not available in the agent desktop/);
    expect(await readFile(log, "utf8")).toMatch(/^\d+\n$/);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it.skipIf(!posix)("hands links to the agent browser when one is set up", async () => {
    const dir = await tempDir();
    const shim = join(dir, "xdg-open");
    await writeFile(shim, openShim({ logPath: join(dir, "log"), browser: ["printf", "[%s]"] }), { mode: 0o755 });
    const result = spawnSync(shim, ["https://a.example", "b c"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("[https://a.example][b c]");
  });
});

describe("agent profiles", () => {
  it("lives under the homes dir with a private HOME and XDG dirs", () => {
    expect(profileHome("/h", "agent-chromium")).toEqual({
      root: join("/h", "agent-chromium"),
      home: join("/h/agent-chromium", "home"),
      config: join("/h/agent-chromium", "config"),
      data: join("/h/agent-chromium", "data"),
      cache: join("/h/agent-chromium", "cache"),
      state: join("/h/agent-chromium", "state"),
    });
  });

  it("rejects names that could escape it", () => {
    for (const bad of ["", "..", "../x", "a/b", ".hidden", "a..b", "x".repeat(65)]) expect(() => profileHome("/h", bad)).toThrow();
  });
});

describe.skipIf(!posix)("privateTmpDir", () => {
  it("clears what a crashed desktop with the same id left, and nothing else", async () => {
    const root = await tempDir();
    const stale = join(root, "klein-computer-a1-Ab3dE9");
    const other = join(root, "klein-computer-a1-b-Xy12Zq");
    const notADir = join(root, "klein-computer-a1-Qq0000");
    await mkdir(stale);
    await writeFile(join(stale, "left"), "");
    await mkdir(other);
    await writeFile(notADir, "");
    const fresh = await privateTmpDir(root, "a1");
    expect(fresh).toMatch(/klein-computer-a1-[A-Za-z0-9]{6}$/);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(notADir)).toBe(true);
  });
});
