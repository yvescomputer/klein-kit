import { describe, expect, it } from "vitest";
import { DesktopHypr, desktopRequestRefusal, Hypr, HyprError, hostInstance, listInstances, luaCode } from "../../src/hypr.js";
import { luaCall, shellCommand } from "../../src/lua-escape.js";
import type { Runner, RunOptions } from "../../src/proc.js";

const SIG = "efb50993780079460b0cbed1363e2166a2de1d9f_1791219888_1202466744";

function fakeRunner(reply: (args: readonly string[]) => { stdout?: string; stderr?: string; code?: number }) {
  const calls: Array<{ file: string; args: readonly string[]; options: RunOptions | undefined }> = [];
  const run: Runner = async (file, args, options) => {
    calls.push({ file, args, options });
    const r = reply(args);
    return { stdout: Buffer.from(r.stdout ?? ""), stderr: r.stderr ?? "", code: r.code ?? 0 };
  };
  return { run, calls };
}

describe("Hypr", () => {
  it("always passes an explicit -i and never an implicit instance", async () => {
    const previous = process.env.HYPRLAND_INSTANCE_SIGNATURE;
    process.env.HYPRLAND_INSTANCE_SIGNATURE = "user_1_2";
    try {
      const { run, calls } = fakeRunner(() => ({ stdout: "[]" }));
      const hypr = new Hypr(SIG, { run });
      await hypr.clients();
      await hypr.request(["dispatch", "x"]);
      for (const call of calls) {
        expect(call.args.slice(0, 2)).toEqual(["-i", SIG]);
        expect(call.options?.env?.HYPRLAND_INSTANCE_SIGNATURE).toBeUndefined();
      }
      expect(calls[0]!.args).toEqual(["-i", SIG, "-j", "clients"]);
    } finally {
      if (previous === undefined) delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
      else process.env.HYPRLAND_INSTANCE_SIGNATURE = previous;
    }
  });

  it("refuses anything that is not a full signature", () => {
    // hyprctl reads a bare number as a list index, usually the user's compositor.
    for (const bad of ["", "0", "1", "-j", "a b", "x;y", "../x", "abc", "abc_1", "_1_x"]) {
      expect(() => new Hypr(bad)).toThrow(TypeError);
    }
    expect(() => new Hypr("_1791219888_1202466744")).not.toThrow();
  });

  it("treats a non-ok eval reply as an error", async () => {
    const { run, calls } = fakeRunner((args) => ({ stdout: args.includes("eval") ? "ok\n" : "" }));
    await new Hypr(SIG, { run }).eval("hl.dispatch(1)");
    expect(calls[0]!.args).toEqual(["-i", SIG, "eval", "hl.dispatch(1)"]);
    const failing = fakeRunner(() => ({ stdout: "[string]:1: attempt to call a nil value" }));
    await expect(new Hypr(SIG, { run: failing.run }).eval("nope()")).rejects.toThrow(/attempt to call/);
  });

  it("says whether a process's window is on a workspace some monitor shows", async () => {
    const window = (pid: number, workspace: number, patch: Record<string, unknown> = {}) => ({
      pid,
      mapped: true,
      hidden: false,
      workspace: { id: workspace, name: String(workspace) },
      ...patch,
    });
    let clients: unknown[] = [];
    const { run } = fakeRunner((args) => ({
      stdout: JSON.stringify(
        args.includes("monitors")
          ? [
              { activeWorkspace: { id: 1 }, specialWorkspace: { id: 0, name: "" } },
              { activeWorkspace: { id: 4 }, specialWorkspace: { id: -98, name: "special:scratchpad" } },
            ]
          : clients,
      ),
    }));
    const hypr = new Hypr(SIG, { run });
    expect(await hypr.windowShown(10)).toBeUndefined();
    clients = [window(10, 2), window(11, 1)];
    expect(await hypr.windowShown(10)).toBe(false);
    clients = [window(10, 2), window(10, 4)];
    expect(await hypr.windowShown(10)).toBe(true);
    clients = [window(10, -98)];
    expect(await hypr.windowShown(10)).toBe(true);
    clients = [window(10, 1, { hidden: true })];
    expect(await hypr.windowShown(10)).toBe(false);
  });

  it("builds exec_cmd with escaped arguments", async () => {
    const { run, calls } = fakeRunner(() => ({ stdout: "ok" }));
    await new Hypr(SIG, { run }).exec("exec foot 'a\"b'", { workspace: "special:x silent", no_focus: true });
    expect(calls[0]!.args[3]).toBe(`hl.exec_cmd("exec foot 'a\\"b'", { workspace = "special:x silent", no_focus = true })`);
  });

  it("reports unreachable instances even though hyprctl exits 0", async () => {
    for (const stdout of ["no such instance\n", "HYPRLAND_INSTANCE_SIGNATURE not set! (is hyprland running?)\n"]) {
      const { run } = fakeRunner(() => ({ stdout }));
      await expect(new Hypr(SIG, { run }).clients()).rejects.toThrow(HyprError);
    }
    const { run } = fakeRunner(() => ({ stdout: "", stderr: "Couldn't connect to /run/user/1000/hypr/x/.socket.sock. (4)", code: 4 }));
    await expect(new Hypr(SIG, { run }).clients()).rejects.toThrow(/Couldn't connect/);
  });

  it("returns undefined for no active window", async () => {
    const { run } = fakeRunner(() => ({ stdout: "{}" }));
    expect(await new Hypr(SIG, { run }).activeWindow()).toBeUndefined();
  });

  it("builds dispatch calls on hl.dsp", async () => {
    const { run, calls } = fakeRunner(() => ({ stdout: "ok" }));
    await new Hypr(SIG, { run }).dispatch("window.move", { workspace: "special:a silent", follow: false });
    expect(calls[0]!.args[3]).toBe('hl.dispatch(hl.dsp.window.move({ workspace = "special:a silent", follow = false }))');
  });
});

describe("listInstances / hostInstance", () => {
  it("parses hyprctl instances -j", async () => {
    const fixture = JSON.stringify([
      { instance: SIG, time: 1791219888, pid: 1975, wl_socket: "wayland-1" },
      { instance: "efb5_1791236918_436593290", time: 1791236918, pid: 547955, wl_socket: "wayland-2" },
    ]);
    const { run, calls } = fakeRunner(() => ({ stdout: fixture }));
    const instances = await listInstances({ run });
    expect(instances.map((i) => [i.pid, i.wl_socket])).toEqual([
      [1975, "wayland-1"],
      [547955, "wayland-2"],
    ]);
    expect(calls[0]!.args).toEqual(["instances", "-j"]);
  });

  it("reads the user's instance from the environment only when asked", () => {
    expect(hostInstance({ HYPRLAND_INSTANCE_SIGNATURE: SIG })).toBe(SIG);
    expect(hostInstance({})).toBeUndefined();
    expect(hostInstance({ HYPRLAND_INSTANCE_SIGNATURE: "0" })).toBeUndefined();
  });
});

describe("an agent desktop's hyprctl", () => {
  it("blanks Lua strings and comments, leaving only code", () => {
    expect(luaCode('hl.exec_cmd("hl.monitor(\\"x\\")", { a = \'b\' }) -- hl.monitor\nhl.x()')).toBe('hl.exec_cmd("", { a = "" })  \nhl.x()');
    expect(luaCode("f([[hl.monitor]], [==[ ]] hl.output ]==]) --[[ hl.plugin ]] g()")).toBe('f("", "")   g()');
  });

  it("refuses what could open a window on the user's compositor", async () => {
    const { run, calls } = fakeRunner(() => ({ stdout: "ok" }));
    const hypr = new DesktopHypr(SIG, { run });
    const refused = [
      ["output", "create", "wayland"],
      ["-j", "output", "remove", "WAYLAND-1"],
      ["plugin", "load", "/tmp/x.so"],
      ["--batch", "dispatch hl.dsp.no_op(); output create wayland"],
      ["-i", "other_1_2", "clients"],
      ["eval", 'hl.monitor({ output = "WAYLAND-2", mode = "800x600" })'],
      ["eval", "hl . monitor { }"],
      ["eval", "hl--[[ x ]].output.create()"],
      ["eval", 'hl.plugin.load("/tmp/x.so")'],
      ["eval", "local h = hl; h.monitor({})"],
      ["eval", 'hl["mon" .. "itor"]({})'],
      ["eval", 'load("hl.mon" .. "itor{}")()'],
      ["eval", '_G.hl["monitor"]({})'],
      ["dispatch", "hl.monitor({})"],
    ];
    for (const args of refused) {
      await expect(hypr.request(args), args.join(" ")).rejects.toThrow(HyprError);
      expect(desktopRequestRefusal(args), args.join(" ")).toBeTruthy();
    }
    expect(calls).toEqual([]);
  });

  it("lets through what Klein sends, whatever its quoted arguments say", async () => {
    const { run, calls } = fakeRunner((args) => ({ stdout: args.includes("eval") ? "ok" : "[]" }));
    const hypr = new DesktopHypr(SIG, { run });
    await hypr.clients();
    await hypr.json("monitors");
    await hypr.request(["-j", "activewindow"]);
    await hypr.dispatch("window.move", { workspace: "2", follow: false, window: "address:0x1" });
    await hypr.eval(luaCall("hl.exec_cmd", shellCommand(["foot", "-e", "hyprctl output create wayland", 'hl.monitor{output="x"}', "load(hl)"])));
    await hypr.eval("hl.dispatch(hl.dsp.no_op()) -- hl.monitor is set in the config");
    expect(calls).toHaveLength(6);
    // The base class does not check: it also drives the user's compositor.
    await new Hypr(SIG, { run }).request(["output", "create", "headless"]);
    expect(calls).toHaveLength(7);
  });
});
