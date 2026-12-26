import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AgentDesktop,
  applyEnv,
  capture,
  DESKTOP_MARKER,
  DesktopError,
  DesktopPausedError,
  helperEnv,
  Hypr,
  imageSize,
  LAUNCH_MARKER,
  luaCall,
  OWNER_MARKER,
  ownerToken,
  readEnviron,
  reapOrphans,
  scanMarked,
  SESSION_ENV,
} from "../../src/index.js";
import { isAlive, runFile, sleep, stopChild } from "../../src/proc.js";
import { supervisorOf } from "../../src/supervisor.js";
import { buildHelper, guiEnabled, has, seatState, startTestHost, waitFor } from "./harness.js";
import type { TestHost } from "./harness.js";
import { HostGuard } from "./host-guard.js";

const inputLog = fileURLToPath(new URL("./apps/input-log.py", import.meta.url));
const singleInstance = fileURLToPath(new URL("./apps/single-instance.py", import.meta.url));
const tmpSingleInstance = fileURLToPath(new URL("./apps/tmp-single-instance.py", import.meta.url));
const presentLater = fileURLToPath(new URL("./apps/present-later.py", import.meta.url));
const metrics: Record<string, string> = {};
const ms = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e6;

describe.skipIf(!guiEnabled)("agent desktop inside a hidden test host", () => {
  let guard: HostGuard;
  let host: TestHost;
  let helper: string | undefined;
  let desktop: AgentDesktop;
  let seatBefore: Awaited<ReturnType<typeof seatState>>;
  // Every desktop the suite starts, so a failing test cannot leave one behind.
  const started: AgentDesktop[] = [];

  const startDesktop = async (extra: Partial<Parameters<typeof AgentDesktop.start>[0]> = {}) => {
    const agent = await AgentDesktop.start({
      host: host.hypr,
      stateDir: join(host.dir, "state"),
      homesDir: join(host.dir, "homes"),
      idleTimeoutMs: 0,
      ...(helper ? { inputHelper: helper } : {}),
      ...extra,
    });
    started.push(agent);
    return agent;
  };

  beforeAll(async () => {
    const real = await import("../../src/index.js").then(({ Hypr, hostInstance }) => new Hypr(hostInstance()!));
    guard = await HostGuard.start(real);
    let start = process.hrtime.bigint();
    host = await startTestHost();
    metrics["test host up (listed + first frame)"] = `${ms(start).toFixed(0)} ms`;
    helper = await buildHelper(join(host.dir, "native"));
    seatBefore = await seatState(host.hypr);
    start = process.hrtime.bigint();
    desktop = await startDesktop();
    metrics["agent desktop start (isolation + spawn + first frame)"] = `${ms(start).toFixed(0)} ms`;
  });

  afterAll(async () => {
    await Promise.all(started.map((d) => d.stop()));
    // Anything still carrying one of the suite's desktops (a private bus, an
    // accessibility service, an app that needs no display) ends here too.
    if (started.length > 0) await reapOrphans({ desktops: started.map((d) => d.id), includeLive: true });
    const testWindow = host ? (await host.realHost.clients()).find((client) => client.pid === host.pid) : undefined;
    await host?.stop();
    if (guard) {
      const problems = await guard.violations(testWindow ? [testWindow.address] : []);
      guard.stop();
      if (host) {
        // The guard really was listening: it saw the test host open, hidden.
        expect(
          guard.events.some(
            (event) => event.name === "openwindow" && event.data.startsWith(`${testWindow?.address.replace(/^0x/, "")},${host.workspace}`),
          ),
        ).toBe(true);
      }
      console.log(`\nKlein Computer GUI metrics:\n${Object.entries(metrics).map(([k, v]) => `  ${k}: ${v}`).join("\n")}`);
      expect(problems).toEqual([]);
    }
  });

  it("spawns hidden on its special workspace, found by pid", async () => {
    const window = await desktop.hostWindow();
    expect(window?.workspace.name).toBe(`special:kleinagent-${desktop.id}`);
    expect(window?.class).toBe("aquamarine");
    expect((await readEnviron(desktop.pid))?.get(DESKTOP_MARKER)).toBe(desktop.id);
    // Setuid binaries in it never become root, so pkexec can never ask the host's polkit agent.
    expect(await readFile(`/proc/${desktop.pid}/status`, "utf8")).toMatch(/^NoNewPrivs:\t1$/m);
    // The desktop is not the test host's active window, and nothing moved.
    expect(await seatState(host.hypr)).toEqual(seatBefore);
    const pss = /^Pss:\s+(\d+) kB/m.exec(await readFile(`/proc/${desktop.pid}/smaps_rollup`, "utf8").catch(() => ""));
    if (pss) metrics["nested Hyprland memory (PSS, idle)"] = `${(Number(pss[1]) / 1024).toFixed(0)} MB`;
  });

  it("captures jpeg, png and ppm at the desktop's size", async () => {
    for (const format of ["ppm", "jpeg", "png"] as const) {
      const start = process.hrtime.bigint();
      const image = await desktop.screenshot({ format });
      metrics[`screenshot ${format}`] = `${ms(start).toFixed(1)} ms, ${(image.length / 1024).toFixed(0)} KiB`;
      expect(imageSize(image)).toEqual({ width: 1280, height: 800 });
    }
  });

  it("runs on a private bus with only the accessibility service", async () => {
    const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: desktop.isolation.busAddress };
    const names = await runFile(
      "dbus-send",
      ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.ListActivatableNames"],
      { env },
    );
    const activatable = [...names.stdout.toString().matchAll(/string "([^"]+)"/g)].map((m) => m[1]).sort();
    expect(activatable.filter((name) => name !== "org.freedesktop.DBus")).toEqual(
      existsSync(join(desktop.stateDir, "services", "org.a11y.Bus.service")) ? ["org.a11y.Bus"] : [],
    );
    const update = await runFile(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        "--dest=org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus.UpdateActivationEnvironment",
        `dict:string:string:XDG_RUNTIME_DIR,${process.env.XDG_RUNTIME_DIR}`,
      ],
      { env },
    );
    expect(update.code).not.toBe(0);
    expect(update.stderr).toMatch(/AccessDenied/);
  });

  describe("foot with an input logger", () => {
    let log: string;
    let window: Awaited<ReturnType<AgentDesktop["waitForWindow"]>>;
    let grid: { cols: number; rows: number };
    const entries = async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const cellAt = (x: number, y: number) => ({
      col: Math.floor(((x - window.at[0]) * grid.cols) / window.size[0]) + 1,
      row: Math.floor(((y - window.at[1]) * grid.rows) / window.size[1]) + 1,
    });

    beforeAll(async () => {
      if (!(await has("foot")) || !(await has("python3"))) return;
      log = join(host.dir, "input.jsonl");
      const start = process.hrtime.bigint();
      const launch = await desktop.launch(["foot", "--app-id=kleinagent-foot", "python3", inputLog, log]);
      window = await desktop.waitForWindow(launch);
      metrics["foot launch → window mapped"] = `${ms(start).toFixed(0)} ms`;
      await waitFor("the logger", async () => (await entries()).some((entry) => entry.ready) || undefined);
      const size = (await entries()).find((entry) => entry.size)?.size as [number, number];
      grid = { cols: size[0], rows: size[1] };
    });

    it("gives the app the desktop's isolated environment", async ({ skip }) => {
      if (!window) skip();
      const env = (await readEnviron(window.pid))!;
      expect(env.get("DBUS_SESSION_BUS_ADDRESS")).toBe(desktop.isolation.busAddress);
      expect(env.get("XDG_CONFIG_HOME")).toBe(join(host.dir, "homes", "default", "config"));
      expect(env.get("XDG_DATA_HOME")).toBe(join(host.dir, "homes", "default", "data"));
      expect(env.get("BROWSER")).toBe(join(desktop.stateDir, "bin", "klein-browser"));
      expect(env.get("PATH")?.split(":")[0]).toBe(join(desktop.stateDir, "bin"));
      expect(env.get("WAYLAND_DISPLAY")).toBe(desktop.socket);
      expect(env.get("HOME")).toBe(join(host.dir, "homes", "default", "home"));
      expect(env.get("XDG_RUNTIME_DIR")).toBe(desktop.isolation.privateRuntimeDir);
      expect(env.get("TMPDIR")).toBe(desktop.isolation.tmpDir);
      expect(env.get("TMUX_TMPDIR")).toBe(desktop.isolation.tmpDir);
      expect(env.get(DESKTOP_MARKER)).toBe(desktop.id);
      expect(env.get(LAUNCH_MARKER)).toBeTruthy();
      expect(env.get("APPIMAGE_EXTRACT_AND_RUN")).toBe("1");
      // Inherited from the nested Hyprland. Never tested by running the real
      // /usr/bin/pkexec: if this ever regressed, that would reach polkit.
      expect(await readFile(`/proc/${window.pid}/status`, "utf8")).toMatch(/^NoNewPrivs:\t1$/m);
      for (const name of ["DISPLAY", "NOTIFY_SOCKET", "GDK_SCALE", "AT_SPI_BUS_ADDRESS", "SSH_AUTH_SOCK"]) expect(env.has(name)).toBe(false);
      // The private runtime dir: the desktop's display, and (once activated) the accessibility bus.
      const entries = (await readdir(desktop.isolation.privateRuntimeDir)).filter((name) => name !== "at-spi");
      expect(entries).toEqual([desktop.socket]);
    });

    it("clicks, scrolls and drags through klein-input", async ({ skip }) => {
      if (!window || !helper) skip();
      const pointer = await desktop.pointer();
      expect([pointer.width, pointer.height]).toEqual([1280, 800]);

      const before = (await entries()).length;
      const target = { x: 300, y: 200 };
      await pointer.click(target);
      await pointer.click({ x: 640, y: 400 }, { button: "right" });
      await pointer.scroll(0, 2, { x: 100, y: 100 });
      await pointer.drag({ x: 200, y: 300 }, { x: 500, y: 300 });
      const events = await waitFor("pointer reports", async () => {
        const all = (await entries()).slice(before).filter((entry) => "button" in entry);
        // left press/release, right press/release, 2 wheel-downs, drag press, motion, release
        return all.filter((entry) => entry.button === 0 && entry.press === false).length >= 2 ? all : undefined;
      });
      const near = (entry: Record<string, unknown>, at: { col: number; row: number }) =>
        Math.abs((entry.col as number) - at.col) <= 1 && Math.abs((entry.row as number) - at.row) <= 1;

      const leftPress = events.find((entry) => entry.button === 0 && entry.press);
      expect(leftPress && near(leftPress, cellAt(target.x, target.y))).toBe(true);
      const rightPress = events.find((entry) => entry.button === 2 && entry.press);
      expect(rightPress && near(rightPress, cellAt(640, 400))).toBe(true);
      // Two wheel steps down; how many reports that makes is foot's scroll multiplier.
      expect(events.filter((entry) => entry.button === 65).length).toBeGreaterThanOrEqual(2);
      expect(events.filter((entry) => entry.button === 64)).toEqual([]);
      const dragMotion = events.filter((entry) => entry.button === 32);
      expect(dragMotion.length).toBeGreaterThan(2);
      const release = events.filter((entry) => entry.button === 0 && !entry.press).at(-1)!;
      expect(near(release, cellAt(500, 300))).toBe(true);

      const start = process.hrtime.bigint();
      for (let i = 0; i < 200; i++) await pointer.move(10 + i, 10 + i);
      metrics["klein-input move (mean of 200, incl. compositor roundtrip)"] = `${(ms(start) / 200).toFixed(3)} ms`;
      expect(pointer.position).toEqual({ x: 209, y: 209 });
    });

    it("types unicode and presses keys through wtype", async ({ skip }) => {
      if (!window || !(await has("wtype"))) skip();
      const text = "héllo wörld ✓ 'quoted' $HOME";
      const start = process.hrtime.bigint();
      await desktop.type(text);
      metrics[`wtype ${[...text].length} chars`] = `${ms(start).toFixed(0)} ms`;
      await desktop.keys("Return");
      const typed = await waitFor("typed text", async () => {
        const all = (await entries()).filter((entry) => typeof entry.text === "string").map((entry) => entry.text).join("");
        return all.includes("\r") ? all : undefined;
      });
      expect(typed).toContain(`${text}\r`);
      await desktop.keys("ctrl+c");
      // ctrl+c reaches the raw-mode app as ETX instead of killing it.
      await waitFor("ctrl+c", async () =>
        (await entries()).some((entry) => typeof entry.text === "string" && entry.text.includes("\u0003")) || undefined,
      );
    });

    it("releases a held button when Klein goes away mid-command", async ({ skip }) => {
      if (!window || !helper) skip();
      const before = (await entries()).length;
      const child = spawn(helper!, [], { env: helperEnv(desktop.socket), stdio: ["pipe", "pipe", "ignore"] });
      const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
        child.once("exit", (code, sig) => resolve([code, sig])),
      );
      const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      expect((await replies.next()).value).toMatch(/^ready /);
      child.stdin.write("move 400 300\ndown left\n");
      expect((await replies.next()).value).toBe("ok");
      expect((await replies.next()).value).toBe("ok");
      // Klein is gone: nobody reads the replies any more.
      child.stdout.destroy();
      child.stdin.write("move 440 300\n");
      // Not killed by SIGPIPE: it noticed, released the button and exited.
      expect(await exited).toEqual([0, null]);
      const events = await waitFor("press and release", async () => {
        const all = (await entries()).slice(before).filter((entry) => entry.button === 0);
        return all.some((entry) => entry.press === false) ? all : undefined;
      });
      expect(events.map((entry) => entry.press)).toEqual([true, false]);
    });
  });

  it("keeps the keyboard focus where it is while held", async ({ skip }) => {
    if (!(await has("foot"))) skip();
    const gtk = (await runFile("python3", ["-c", "import gi; gi.require_version('Gtk', '4.0'); from gi.repository import Gtk"])).code === 0;
    const active = async () => (await desktop.hypr.activeWindow())?.address;
    const opened: string[] = [];
    const open = async (argv: string[]) => {
      const window = await desktop.waitForWindow(await desktop.launch(argv));
      opened.push(window.address);
      return window;
    };
    try {
      const typing = await open(["foot", "--app-id=kleintest-typing"]);
      await desktop.focus(typing.address);
      // A GTK window that will ask for the focus while the hold is on.
      const asking = gtk ? await open(["python3", presentLater, "org.klein.test.PresentLater", "1.5"]) : undefined;
      if (asking) await desktop.focus(typing.address);
      const release = await desktop.holdFocus();
      // Parallel holds: the first release does not let go.
      const second = await desktop.holdFocus();
      await release();
      const opening = await open(["foot", "--app-id=kleintest-opened"]);
      await sleep(asking ? 2000 : 300);
      expect(await active()).toBe(typing.address);
      // Klein's own focus still moves it.
      await desktop.focus(opening.address);
      expect(await active()).toBe(opening.address);
      await second();
      const after = await open(["foot", "--app-id=kleintest-after"]);
      await waitFor("the new window's focus", async () => ((await active()) === after.address ? true : undefined));
    } finally {
      for (const address of opened) await desktop.close(address).catch(() => {});
      await waitFor("the windows to close", async () =>
        (await desktop.clients()).some((client) => opened.includes(client.address)) ? undefined : true,
      );
    }
  });

  it("passes hostile arguments through Hyprland's Lua and /bin/sh unchanged", async () => {
    const out = join(host.dir, "argv.txt");
    const marker = join(host.dir, "pwned");
    const hostile = [
      `"); hl.exec_cmd("touch ${marker}"); --`,
      `'; touch ${marker}; '`,
      `$(touch ${marker}) \`touch ${marker}\``,
      "]] [=[ \\ \\\\ %s %% \\255",
      "line\nbreak\ttab",
      "héllo ✓ 🚀",
    ];
    await desktop.launch(["sh", "-c", 'for a; do printf "%s\\0" "$a"; done > "$0"', out, ...hostile]);
    const written = await waitFor("the argv dump", async () => {
      const text = await readFile(out, "utf8").catch(() => "");
      return text.split("\0").length > hostile.length ? text : undefined;
    });
    expect(written.split("\0").slice(0, -1)).toEqual(hostile);
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps xdg-open inside the desktop", async () => {
    const hostClients = (await host.hypr.clients()).length;
    const previous = await readFile(desktop.isolation.openLog, "utf8").catch(() => "");
    await desktop.launch(["xdg-open", "https://example.com/klein-gui-test"]);
    const logged = await waitFor("the open request", async () => {
      const text = await readFile(desktop.isolation.openLog, "utf8").catch(() => "");
      return text.length > previous.length ? text.slice(previous.length) : undefined;
    });
    expect(logged).toMatch(/^\d+\n$/);
    expect((await host.hypr.clients()).length).toBe(hostClients);
  });

  it("keeps the user's systemd manager and runtime dir out of reach", async () => {
    const out = join(host.dir, "systemd.txt");
    // Read-only probes: what an app would use to start something outside (systemd-run --user, uwsm-app).
    await desktop.launch([
      "sh",
      "-c",
      'systemctl --user show-environment >"$0" 2>&1; echo "exit=$?" >>"$0"; ls -A "$XDG_RUNTIME_DIR" >>"$0"; echo end >>"$0"',
      out,
    ]);
    const text = await waitFor("the probe", async () => {
      const t = await readFile(out, "utf8").catch(() => "");
      return t.includes("end\n") ? t : undefined;
    });
    expect(text).toMatch(/exit=[1-9]/);
    expect(text).not.toMatch(/WAYLAND_DISPLAY=|DBUS_SESSION_BUS_ADDRESS=/);
    expect(text).not.toMatch(/^(systemd|bus|pipewire-0|gnupg)$/m);
  });

  it("keeps single-instance apps from handing over to the user's copy", async ({ skip }) => {
    const python = await runFile("python3", ["-c", "import gi; gi.require_version('Gio', '2.0')"]).catch(() => undefined);
    if (python?.code !== 0) skip();
    const log = join(host.dir, "single-instance.jsonl");
    const appId = `computer.yves.KleinTest${host.marker.replace(/\W/g, "")}`;
    const activations = async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { pid: number }).pid);
    // The "user's" copy, on the test host's stand-in for the user's session bus.
    const userEnv = applyEnv(process.env, {
      unset: [...SESSION_ENV, "WAYLAND_DISPLAY"],
      set: { DBUS_SESSION_BUS_ADDRESS: host.busAddress, [DESKTOP_MARKER]: host.marker, [OWNER_MARKER]: await ownerToken() },
    });
    const run = (): ChildProcess => spawn("python3", [singleInstance, appId, log], { env: userEnv, stdio: "ignore" });
    const user = run();
    try {
      await waitFor("the user's copy", async () => ((await activations()).length > 0 ? true : undefined));
      const userPid = (await activations())[0]!;
      // Sanity check: a second copy on that bus really does hand over and exit.
      const second = run();
      expect(await new Promise((resolve) => second.once("exit", resolve))).toBe(0);
      await waitFor("the handover", async () => ((await activations()).filter((pid) => pid === userPid).length === 2 ? true : undefined));

      await desktop.launch(["python3", singleInstance, appId, log]);
      const agentPid = await waitFor("the agent's copy", async () => (await activations()).find((pid) => pid !== userPid));
      // It became primary on the desktop's own bus, inside the desktop.
      expect((await readEnviron(agentPid))?.get(DESKTOP_MARKER)).toBe(desktop.id);
      await sleep(300);
      expect((await activations()).filter((pid) => pid === userPid)).toHaveLength(2);
    } finally {
      await stopChild(user, 1000);
    }
  });

  it("keeps apps locked by a socket in $TMPDIR from handing over to the user's copy", async () => {
    // The user's copy of a Qt-style app (sioyek, anything on QLocalServer), in
    // /tmp, where an agent app without its own TMPDIR would look too.
    const name = `klein-gui-${host.marker}`;
    const log = join(host.dir, "tmp-single-instance.jsonl");
    const records = async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { pid: number; primary?: string; received?: string[] });
    const userEnv = applyEnv(process.env, {
      unset: [...SESSION_ENV, "WAYLAND_DISPLAY", "TMPDIR"],
      set: { DBUS_SESSION_BUS_ADDRESS: host.busAddress, [DESKTOP_MARKER]: host.marker, [OWNER_MARKER]: await ownerToken() },
    });
    const run = (...args: string[]): ChildProcess => spawn("python3", [tmpSingleInstance, name, log, ...args], { env: userEnv, stdio: "ignore" });
    const user = run();
    try {
      const primary = await waitFor("the user's copy", async () => (await records()).find((entry) => entry.primary));
      expect(primary.primary).toBe(join("/tmp", name));
      // Sanity check: a second copy in the same temp dir really does hand over and exit.
      const second = run("/home/me/user.pdf");
      expect(await new Promise((resolve) => second.once("exit", resolve))).toBe(0);
      await waitFor("the handover", async () => (await records()).find((entry) => entry.received?.[0] === "/home/me/user.pdf"));

      await desktop.launch(["python3", tmpSingleInstance, name, log, "/agent/agent.pdf"]);
      const agent = await waitFor("the agent's copy", async () => (await records()).find((entry) => entry.primary && entry.pid !== user.pid));
      // It became primary in the desktop's own temp dir, inside the desktop.
      expect(agent.primary).toBe(join(desktop.isolation.tmpDir, name));
      expect((await readEnviron(agent.pid))?.get(DESKTOP_MARKER)).toBe(desktop.id);
      await sleep(300);
      expect((await records()).filter((entry) => entry.received)).toEqual([{ pid: user.pid, received: ["/home/me/user.pdf"] }]);
    } finally {
      await stopChild(user, 1000);
      await rm(join("/tmp", name), { force: true });
    }
  });

  it("keeps agent apps off the system bus, so polkit cannot prompt on the user's screen", async ({ skip }) => {
    if (!(await has("gdbus"))) skip();
    const call = ["call", "--system", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.ListNames"];
    // Control: a read-only call that works from Klein's own environment.
    const control = await runFile("gdbus", call, { timeoutMs: 5000 });
    if (control.code !== 0) skip();
    const out = join(host.dir, "system-bus.txt");
    await desktop.launch([
      "sh",
      "-c",
      'gdbus "$@" >"$0" 2>&1; echo "gdbus=$?" >>"$0"; pkexec --disable-internal-agent true >>"$0" 2>&1; echo "pkexec=$?" >>"$0"; echo end >>"$0"',
      out,
      ...call,
    ]);
    const text = await waitFor("the probe", async () => {
      const t = await readFile(out, "utf8").catch(() => "");
      return t.includes("end\n") ? t : undefined;
    });
    expect(text).toMatch(/gdbus=[1-9]/);
    expect(text).not.toContain("org.freedesktop.login1");
    expect(text).toMatch(/pkexec=127/);
    expect(await readFile(desktop.isolation.pkexecLog, "utf8")).toMatch(/^\d+\n$/m);
  });

  it("keeps the clipboard inside the desktop", async ({ skip }) => {
    if (!(await has("wl-copy"))) skip();
    // Both sides are disposable compositors; the user's clipboard is never read or written.
    // wl-copy forks a server that holds the selection (until its compositor
    // goes away), so wait for the parent to exit rather than for its pipes.
    const copy = (socket: string, text: string) =>
      new Promise((resolve) => spawn("wl-copy", [text], { env: helperEnv(socket), stdio: "ignore" }).once("exit", resolve));
    expect(await copy(host.socket, "host-clipboard")).toBe(0);
    expect(await copy(desktop.socket, "agent-clipboard")).toBe(0);
    const read = async (socket: string) =>
      (await runFile("wl-paste", ["--no-newline"], { env: helperEnv(socket), timeoutMs: 5000 })).stdout.toString();
    expect(await read(desktop.socket)).toBe("agent-clipboard");
    expect(await read(host.socket)).toBe("host-clipboard");
  });

  it("activates the accessibility bus only in its private runtime dir", async ({ skip }) => {
    if (!existsSync(join(desktop.stateDir, "services", "org.a11y.Bus.service"))) skip();
    const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: desktop.isolation.busAddress };
    const reply = await runFile(
      "dbus-send",
      ["--session", "--print-reply", "--dest=org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus.GetAddress"],
      { env, timeoutMs: 10_000 },
    );
    expect(reply.stdout.toString()).toContain(desktop.isolation.privateRuntimeDir);
    expect((await stat(join(desktop.isolation.privateRuntimeDir, "at-spi"))).isDirectory()).toBe(true);
    // The host guard checks the user's own $XDG_RUNTIME_DIR/at-spi is untouched.
  });

  it("left the test host's seat alone throughout", async () => {
    expect(await seatState(host.hypr)).toEqual(seatBefore);
  });

  it("keeps drawing while the test host shows a special workspace", async ({ skip }) => {
    if (!(await has("foot"))) skip();
    // Hyprland 0.56 draws no hidden special workspace while any monitor shows
    // one; without keepDrawing every screenshot here would time out. Only
    // with the user's say-so (Settings > Computer), and only while in use.
    const inUse = { drawWhileSpecialOpen: () => true, wantsFrames: () => true };
    const watched = await startDesktop(inUse);
    // Without it a desktop stays home and pauses (Klein's default).
    const idle = await startDesktop();
    const parked = (agent: AgentDesktop) => agent.hostWindow().then((window) => window?.workspace.name);
    await watched.waitForWindow(await watched.launch(["foot", "--app-id=kleintest-clock", "sh", "-c", "while :; do date +%T.%N; sleep 0.02; done"]));
    const hash = async (agent: AgentDesktop) => createHash("sha1").update(await capture(agent.socket, { format: "ppm", timeoutMs: 1000 })).digest("hex");
    /** Screenshots every 100 ms for `ms`: each must come, and show the clock moved on. */
    const fresh = async (agent: AgentDesktop, ms: number) => {
      const seen = new Set<string>();
      let taken = 0;
      for (const until = Date.now() + ms; Date.now() < until; taken++) {
        seen.add(await hash(agent));
        await sleep(100);
      }
      return { taken, fresh: seen.size };
    };
    const events: string[] = [];
    const t0 = Date.now();
    const socket = createConnection(host.hypr.eventSocket);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => chunk.split("\n").forEach((line) => line && events.push(`${Date.now() - t0} ${line}`)));
    const at = (pattern: RegExp) => Number(events.find((line) => pattern.test(line))?.split(" ")[0]);
    const toggle = () => host.hypr.eval('hl.dispatch(hl.dsp.workspace.toggle_special("kleintest-scratch"))');
    const userWorkspace = (await host.hypr.activeWorkspace()).name;
    try {
      // The user opens a scratchpad on the test host's screen.
      let start = process.hrtime.bigint();
      await toggle();
      expect(await host.hypr.shownSpecialWorkspaces()).toEqual(["special:kleintest-scratch"]);
      await waitFor("a frame while the scratchpad is open", () => hash(watched), 5000);
      metrics["special workspace opened → next agent desktop frame"] = `${ms(start).toFixed(0)} ms`;
      expect(await parked(watched)).toBe(watched.parking);
      // Its window waited on a hidden regular workspace; the user's view stayed where it was.
      expect((await host.hypr.activeWorkspace()).name).toBe(userWorkspace);
      expect((await host.hypr.windowShown(watched.pid))).toBe(false);
      const during = await fresh(watched, 2000);
      metrics["frames while a special workspace is open (fresh / taken)"] = `${during.fresh} / ${during.taken}`;
      expect(during.fresh).toBe(during.taken);
      expect(await watched.keepDrawing()).toEqual([]);
      expect(await parked(idle)).toBe(idle.workspace);
      expect(await idle.keepDrawing()).toEqual(["special:kleintest-scratch"]);
      // Nor does one start without it: it never gets a first frame.
      await expect(startDesktop({ spawnTimeoutMs: 1500 })).rejects.toBeInstanceOf(DesktopPausedError);
      await idle.stop();

      // A desktop that starts meanwhile draws from the start.
      start = process.hrtime.bigint();
      const second = await startDesktop(inUse);
      metrics["agent desktop start while a special workspace is open"] = `${ms(start).toFixed(0)} ms`;
      expect(await parked(second)).toBe(second.parking);

      // The user goes to a desktop's regular workspace (their e+1 cycle reaches it):
      // the window goes home at once, and the desktop pauses until the scratchpad closes.
      await host.hypr.dispatch("focus", { workspace: `name:${watched.parking}` });
      await waitFor("the window to go home", async () => (await parked(watched)) === watched.workspace || undefined, 2000);
      const shownFor = at(new RegExp(`movewindow>>[0-9a-f]+,${watched.workspace}$`)) - at(new RegExp(`^\\d+ workspace>>${watched.parking}$`));
      metrics["a desktop's regular workspace shown before its window left"] = `${shownFor} ms`;
      expect(shownFor).toBeLessThan(250);
      expect(await watched.keepDrawing()).toEqual(["special:kleintest-scratch"]);
      await host.hypr.dispatch("focus", { workspace: userWorkspace });
      await sleep(200);
      expect(await parked(watched)).toBe(watched.workspace);
      expect(await watched.keepDrawing()).toEqual(["special:kleintest-scratch"]);
      // The other desktop keeps drawing.
      expect(await parked(second)).toBe(second.parking);
      await hash(second);

      // The user passes its regular workspace without stopping (Super+Tab held):
      // gone again before any read of the monitors, it still goes home and stays.
      await host.hypr.eval(
        [`name:${second.parking}`, userWorkspace].map((workspace) => `hl.dispatch(${luaCall("hl.dsp.focus", { workspace })})`).join("; "),
      );
      await waitFor("the passed window to go home", async () => (await parked(second)) === second.workspace || undefined, 2000);
      await sleep(200);
      expect(await parked(second)).toBe(second.workspace);
      expect(await second.keepDrawing()).toEqual(["special:kleintest-scratch"]);
      expect((await host.hypr.activeWorkspace()).name).toBe(userWorkspace);

      // Once its frames are no longer wanted it goes home on the next tick of
      // its timer, out of the user's workspace cycle, and leaves again when
      // they are; without the user's say-so it stays home.
      let wanted = true;
      let allowed = true;
      const lingering = await startDesktop({ drawWhileSpecialOpen: () => allowed, wantsFrames: () => wanted, parkLingerMs: 300 });
      expect(await parked(lingering)).toBe(lingering.parking);
      wanted = false;
      start = process.hrtime.bigint();
      await waitFor(
        "the unwanted window to go home",
        async () => {
          const names = (await host.hypr.json<Array<{ name: string }>>("workspaces")).map((workspace) => workspace.name);
          return ((await parked(lingering)) === lingering.workspace && !names.includes(lingering.parking)) || undefined;
        },
        3500,
      );
      metrics["frames no longer wanted → home (linger 300 ms, 2 s timer)"] = `${ms(start).toFixed(0)} ms`;
      expect(await lingering.keepDrawing()).toEqual(["special:kleintest-scratch"]);
      wanted = true;
      expect(await lingering.keepDrawing()).toEqual([]);
      expect(await parked(lingering)).toBe(lingering.parking);
      allowed = false;
      expect(await lingering.keepDrawing()).toEqual(["special:kleintest-scratch"]);
      expect(await parked(lingering)).toBe(lingering.workspace);
      await lingering.stop();

      // The scratchpad closes: both are back home and draw.
      await toggle();
      await waitFor("both windows home", async () => ((await parked(watched)) === watched.workspace && (await parked(second)) === second.workspace) || undefined, 2000);
      expect((await fresh(watched, 500)).fresh).toBeGreaterThan(1);
      expect(await watched.keepDrawing()).toEqual([]);
      // Nothing of theirs is left on the test host but their hidden special workspaces.
      const names = (await host.hypr.json<Array<{ name: string }>>("workspaces")).map((workspace) => workspace.name);
      expect(names.filter((name) => name.includes("kleinagent-"))).toEqual(
        expect.arrayContaining([watched.workspace, second.workspace]),
      );
      expect(names).not.toContain(watched.parking);
      expect(names).not.toContain(second.parking);
      await second.stop();
    } finally {
      socket.destroy();
      if ((await host.hypr.shownSpecialWorkspaces()).length > 0) await toggle();
      await host.hypr.dispatch("focus", { workspace: userWorkspace });
      await watched.stop();
    }
  });

  it("leaves its regular workspace when the user lands there, whatever the test host's hyprctl does, or stops", async () => {
    // Host handles of the desktops' own: their reads can be made to fail (a
    // hyprctl timeout), or their moves to do nothing while hyprctl says "ok",
    // as Hyprland 0.56 does for a move of a window it does not find.
    const flaky = () => {
      const hypr = new Hypr(host.hypr.instance);
      const state = { failReads: false, dropMoves: false };
      const clients = hypr.clients.bind(hypr);
      const evalLua = hypr.eval.bind(hypr);
      hypr.clients = () => (state.failReads ? Promise.reject(new Error("hyprctl timed out")) : clients());
      hypr.eval = (lua) => (state.dropMoves && lua.includes("hl.dsp.window.move") ? Promise.resolve() : evalLua(lua));
      return { hypr, state };
    };
    const inUse = { drawWhileSpecialOpen: () => true, wantsFrames: () => true };
    const reads = flaky();
    const moves = flaky();
    const unread = await startDesktop({ host: reads.hypr, ...inUse });
    const dropped = await startDesktop({ host: moves.hypr, ...inUse });
    // Read through the test's own handle, not the desktops'.
    const parked = async (agent: AgentDesktop) => (await host.hypr.clients()).find((client) => client.pid === agent.pid)?.workspace.name;
    const toggle = () => host.hypr.eval('hl.dispatch(hl.dsp.workspace.toggle_special("kleintest-scratch"))');
    const userWorkspace = (await host.hypr.activeWorkspace()).name;
    try {
      await toggle();
      await waitFor("both windows parked", async () => ((await parked(unread)) === unread.parking && (await parked(dropped)) === dropped.parking) || undefined, 3000);

      // Every read of the host fails: it goes home all the same, and carries on once they work again.
      reads.state.failReads = true;
      await host.hypr.dispatch("focus", { workspace: `name:${unread.parking}` });
      await waitFor("the window to go home without a read", async () => (await parked(unread)) === unread.workspace || undefined, 2000);
      await host.hypr.dispatch("focus", { workspace: userWorkspace });
      await sleep(200);
      expect(unread.stopped).toBe(false);
      reads.state.failReads = false;
      expect(await unread.keepDrawing()).toEqual(["special:kleintest-scratch"]);
      expect(await parked(unread)).toBe(unread.workspace);

      // The host drops every move home: the window is still on the user's screen, so the desktop is stopped.
      moves.state.dropMoves = true;
      const exited = new Promise((resolve) => dropped.once("exit", resolve));
      await host.hypr.dispatch("focus", { workspace: `name:${dropped.parking}` });
      expect(await Promise.race([exited, sleep(3000).then(() => "still running")])).toBe("leaked");
    } finally {
      await host.hypr.dispatch("focus", { workspace: userWorkspace });
      if ((await host.hypr.shownSpecialWorkspaces()).length > 0) await toggle();
      await Promise.all([unread.stop(), dropped.stop()]);
    }
  });

  it("moves its host window back to the hidden workspace if it strays", async () => {
    const stray = await startDesktop();
    const window = (await stray.hostWindow())!;
    // Something (not Klein) put the desktop on a normal workspace of the test host.
    await host.hypr.dispatch("window.move", { workspace: "1", follow: false, window: `address:${window.address}` });
    expect((await stray.hostWindow())?.workspace.name).toBe("1");
    expect(await stray.keepHostWindowHidden()).toBe(true);
    expect((await stray.hostWindow())?.workspace.name).toBe(`special:kleinagent-${stray.id}`);
    expect(await stray.keepHostWindowHidden()).toBe(false);
    await stray.stop();
  });

  it("kills a desktop that stops answering before its host flags it", async () => {
    // Never done to a real desktop (see watchdog.ts); here the test host is the one that would complain.
    const hung = await startDesktop();
    const exited = new Promise((resolve) => hung.once("exit", resolve));
    const t0 = Date.now();
    process.kill(hung.pid, "SIGSTOP");
    expect(await exited).toBe("crashed");
    metrics["hung desktop killed after"] = `${Date.now() - t0} ms`;
    expect(Date.now() - t0).toBeLessThan(5000);
    // Dead; its host reaps it a moment later.
    await waitFor("the hung compositor to be reaped", async () => !isAlive(hung.pid) || undefined, 2000);
    expect(existsSync(join(process.env.XDG_RUNTIME_DIR!, "hypr", hung.instance))).toBe(false);
    // Past the point where the host's "not responding" dialog appeared (~7.5 s) without the watchdog.
    await sleep(Math.max(0, t0 + 9000 - Date.now()));
    const dialogs = (await host.hypr.clients()).filter((client) => /hyprland-dialog/.test(`${client.class} ${client.initialClass}`));
    expect(dialogs).toEqual([]);
  }, 20_000);

  it("never puts a second window of a desktop on its host", async () => {
    const leaky = await startDesktop();
    const own = (await leaky.hostWindow())!;
    // Klein's handle refuses what would make the nested compositor open another host window.
    await expect(leaky.hypr.request(["output", "create", "wayland"])).rejects.toThrow(/refusing hyprctl output/);
    await expect(leaky.hypr.eval('hl.monitor({ output = "WAYLAND-2", mode = "800x600" })')).rejects.toThrow(/refusing/);
    const seat = await seatState(host.hypr);
    const leaks: Array<{ address: string; moved: boolean }> = [];
    leaky.on("leak", (leak) => leaks.push(leak));
    const exited = new Promise((resolve) => leaky.once("exit", resolve));
    // Forced past it (as anything in the desktop could, through its socket): the watcher moves it back.
    const raw = new Hypr(leaky.instance);
    const t0 = process.hrtime.bigint();
    await raw.request(["output", "create", "wayland"]);
    const leak = await waitFor("the watcher", async () => leaks[0]);
    metrics["stray host window hidden after"] = `${ms(t0).toFixed(0)} ms`;
    expect(leak.moved).toBe(true);
    expect(leak.address).not.toBe(own.address);
    const stray = (await host.hypr.clients()).find((client) => client.address === leak.address);
    expect(stray?.workspace.name).toBe(leaky.workspace);
    expect(await host.hypr.request(["-j", "getprop", `address:${leak.address}`, "no_focus"])).toMatch(/true/);
    // Focus left it, and the host is as it was.
    expect(await waitFor("the seat", async () => {
      const now = await seatState(host.hypr);
      return JSON.stringify(now) === JSON.stringify(seat) ? now : undefined;
    })).toEqual(seat);
    expect(leaky.stopped).toBe(false);
    expect(await leaky.hostWindow()).toMatchObject({ address: own.address });
    // A second time, the desktop is stopped.
    await raw.request(["output", "create", "wayland"]);
    expect(await exited).toBe("leaked");
    expect(leaks).toHaveLength(2);
    expect(isAlive(leaky.pid)).toBe(false);
  });

  it("gives a desktop id to one desktop at a time", async () => {
    const id = `reuse-${host.marker.slice(-6)}`;
    const both = await Promise.allSettled([startDesktop({ id }), startDesktop({ id })]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((both.find((result) => result.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(DesktopError);
    const first = (both.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<AgentDesktop>).value;
    // Started again while the old one is still stopping: it waits, and the old stop leaves it alone.
    const stopping = first.stop();
    const second = await startDesktop({ id });
    await stopping;
    expect(isAlive(first.pid)).toBe(false);
    expect(await second.healthy()).toBe(true);
    expect(existsSync(join(second.stateDir, "hypr.lua"))).toBe(true);
    const names = await runFile(
      "dbus-send",
      ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.ListNames"],
      { env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: second.isolation.busAddress }, timeoutMs: 5000 },
    );
    expect(names.code).toBe(0);
    const launch = await second.launch(["sleep", "300"]);
    expect(launch.token).toBeTruthy();
    await waitFor("the launch", async () => (await scanMarked()).find((entry) => entry.desktop === id && entry.comm === "sleep"));
    await second.stop();
    expect((await scanMarked()).filter((entry) => entry.desktop === id)).toEqual([]);
  });

  it("stops completely", async () => {
    const second = await startDesktop();
    const launch = await second.launch(["sleep", "300"]);
    const sleeper = await waitFor("the launched process", async () =>
      (await scanMarked()).find((entry) => entry.desktop === second.id && entry.comm === "sleep"),
    );
    expect(launch.token).toBeTruthy();
    const exited = new Promise((resolve) => second.once("exit", resolve));
    const start = process.hrtime.bigint();
    await second.stop();
    metrics["stop (compositor, bus, leftovers)"] = `${ms(start).toFixed(0)} ms`;
    expect(await exited).toBe("stopped");
    expect(isAlive(second.pid)).toBe(false);
    expect(isAlive(sleeper.pid)).toBe(false);
    expect((await scanMarked()).filter((entry) => entry.desktop === second.id)).toEqual([]);
    expect(existsSync(second.stateDir)).toBe(false);
    expect(existsSync(second.isolation.tmpDir)).toBe(false);
    expect(existsSync(join(host.dir, "homes", "default"))).toBe(true);
    expect(existsSync(join(process.env.XDG_RUNTIME_DIR!, "hypr", second.instance))).toBe(false);
    expect((await host.hypr.clients()).some((client) => client.pid === second.pid)).toBe(false);
  });

  it("reaps a desktop whose owner is gone, and notices it died", async () => {
    const orphan = await startDesktop({ owner: "999999999:1" });
    const exited = new Promise((resolve) => orphan.once("exit", resolve));
    const result = await reapOrphans({ desktops: [orphan.id] });
    expect(result.desktops).toEqual([orphan.id]);
    expect(result.killed).toContain(orphan.pid);
    expect(isAlive(orphan.pid)).toBe(false);
    expect(await exited).toBe("crashed");
    // A crashed desktop keeps its log for diagnosis.
    expect(existsSync(join(orphan.stateDir, "hyprland.log"))).toBe(true);
  });

  it("is ended by its supervisor when its Klein goes away without stopping it", async () => {
    const owner = `${process.pid}:${Date.now()}`;
    const orphan = await startDesktop({ owner });
    await orphan.launch(["sleep", "300"]);
    const sleeper = await waitFor("the launched process", async () =>
      (await scanMarked()).find((entry) => entry.desktop === orphan.id && entry.comm === "sleep"),
    );
    const exited = new Promise((resolve) => orphan.once("exit", resolve));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // What the kernel does to the supervisor's pipe when Klein crashes or is SIGKILLed.
      const t0 = Date.now();
      supervisorOf(owner)!.stdin!.destroy();
      await waitFor("the compositor to end", async () => !isAlive(orphan.pid) || undefined, 5000);
      metrics["orphaned desktop ended by its supervisor after"] = `${Date.now() - t0} ms`;
      await waitFor("the app to end", async () => !isAlive(sleeper.pid) || undefined, 5000);
      expect(await exited).toBe("crashed");
    } finally {
      warn.mockRestore();
    }
    expect((await scanMarked()).filter((entry) => entry.desktop === orphan.id)).toEqual([]);
    expect((await host.hypr.clients()).some((client) => client.pid === orphan.pid)).toBe(false);
  });

  it("shuts down when idle", async () => {
    const idle = await startDesktop({ idleTimeoutMs: 1000 });
    const reason = await new Promise((resolve) => idle.once("exit", resolve));
    expect(reason).toBe("idle");
    expect(isAlive(idle.pid)).toBe(false);
  });

  it("is not idle while busy (an agent waiting for the user's answer)", async () => {
    let busy = true;
    const waiting = await startDesktop({ idleTimeoutMs: 1000, busy: () => busy });
    const exited = new Promise((resolve) => waiting.once("exit", resolve));
    await sleep(3000);
    expect(waiting.stopped).toBe(false);
    busy = false;
    expect(await exited).toBe("idle");
  });

  it("captures through the test host too (sanity check of the harness)", async () => {
    expect(imageSize(await capture(host.socket, { format: "ppm" }))).toEqual({ width: 1600, height: 1000 });
  });
});
