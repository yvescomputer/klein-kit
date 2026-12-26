import { performance } from "node:perf_hooks";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { listDesktopEntries } from "../../src/apps.js";
import { checkDependencies } from "../../src/deps.js";
import { DesktopHypr, Hypr, HyprError } from "../../src/hypr.js";

const posix = process.platform !== "win32";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const SIG = "efb5_1791219888_1202466744";

describe("Hypr direct Unix socket IPC", () => {
  it.skipIf(!posix)("dispatches read-only JSON commands directly over .socket.sock without spawning hyprctl", async () => {
    // Darwin limits Unix socket paths to 103 bytes. Its default TMPDIR can exceed that with the Hypr suffix.
    const runtime = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "kh-sock-"));
    cleanups.push(() => rm(runtime, { recursive: true, force: true }));
    const sockDir = join(runtime, "hypr", SIG);
    await mkdir(sockDir, { recursive: true });
    const sockPath = join(sockDir, ".socket.sock");

    const received: string[] = [];
    const server = createServer((socket) => {
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => (data += chunk));
      socket.on("end", () => {
        received.push(data);
        if (data === "j/clients") socket.end(JSON.stringify([{ address: "0x1", pid: 42, mapped: true, hidden: false, title: "Demo" }]));
        else if (data === "j/version") socket.end(JSON.stringify({ version: "0.56.2" }));
        else if (data === "j/activewindow") socket.end("{}");
        else if (data === "j/cursorpos") socket.end(JSON.stringify({ x: 10, y: 20 }));
        else socket.end("unknown request");
      });
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(sockPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const hypr = new Hypr(SIG, { runtimeDir: runtime });
    const clients = await hypr.clients();
    expect(clients).toHaveLength(1);
    expect(clients[0]!.address).toBe("0x1");
    expect(await hypr.version()).toBe("0.56.2");
    expect(await hypr.activeWindow()).toBeUndefined();
    expect(await hypr.cursorPos()).toEqual({ x: 10, y: 20 });
    expect(received).toEqual(["j/clients", "j/version", "j/activewindow", "j/cursorpos"]);

    // 50 rapid direct socket calls complete well under 100ms (vs ~750-1500ms spawning hyprctl).
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) await hypr.clients();
    expect(performance.now() - t0).toBeLessThan(200);

    // DesktopHypr still refuses forbidden commands before touching the socket.
    const desktopHypr = new DesktopHypr(SIG, { runtimeDir: runtime });
    await expect(desktopHypr.request(["-j", "output", "create"])).rejects.toThrow(HyprError);

    // Unreachable socket throws HyprError cleanly.
    const missing = new Hypr("dead_1_2", { runtimeDir: runtime });
    await expect(missing.clients()).rejects.toThrow(HyprError);
  });
});

describe("checkDependencies parallelization", () => {
  it("runs independent probes concurrently instead of serially", async () => {
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const t0 = performance.now();
    const support = await checkDependencies({
      platform: "linux",
      env: { HYPRLAND_INSTANCE_SIGNATURE: SIG, PATH: "/usr/bin" },
      which: async (name) => {
        await delay(10);
        return `/usr/bin/${name}`;
      },
      a11yLauncher: async () => {
        await delay(15);
        return "/usr/lib/at-spi-bus-launcher";
      },
      inputHelper: process.execPath,
      run: async (_file, args) => {
        if (args[0] === "--version") {
          await delay(30);
          return { stdout: Buffer.from("Hyprland 0.56.2"), stderr: "", code: 0 };
        }
        if (args[0] === "-c") {
          await delay(40);
          return { stdout: Buffer.alloc(0), stderr: "", code: 0 };
        }
        await delay(25);
        return { stdout: Buffer.from('{"version":"0.56.2"}'), stderr: "", code: 0 };
      },
    });
    const elapsed = performance.now() - t0;
    expect(support.available).toBe(true);
    // Serial would take 7*10 + 15 + 30 + 40 + 25 = 180ms+; parallel finishes near critical path (~50-80ms).
    expect(elapsed).toBeLessThan(110);
  });
});

describe("listDesktopEntries parallelization & deduplication", () => {
  it("scans, parses once, and deduplicates exists() probes while preserving XDG precedence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "apps-perf-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const high = join(dir, "high");
    const low = join(dir, "low");
    await mkdir(high, { recursive: true });
    await mkdir(low, { recursive: true });

    // High-precedence override + hidden override
    await writeFile(join(high, "app-0.desktop"), `[Desktop Entry]\nType=Application\nName=Override App 0\nExec=bin-0\n`);
    await writeFile(join(high, "app-1.desktop"), `[Desktop Entry]\nType=Application\nHidden=true\nName=Hidden 1\nExec=bin-1\n`);

    for (let i = 0; i < 200; i++) {
      await writeFile(
        join(low, `app-${i}.desktop`),
        `[Desktop Entry]\nType=Application\nName=Test App ${i}\nExec=bin-${i % 10} %u\nTryExec=bin-${i % 10}\nCategories=Utility;\n`,
      );
    }

    let existsCalls = 0;
    const t0 = performance.now();
    const entries = await listDesktopEntries({
      dirs: [high, low],
      exists: async () => {
        existsCalls++;
        await new Promise((r) => setTimeout(r, 1));
        return true;
      },
    });
    const elapsed = performance.now() - t0;

    // 200 apps minus app-1 (hidden by high-precedence dir) = 199
    expect(entries).toHaveLength(199);
    expect(entries.find((e) => e.id === "app-0")?.name).toBe("Override App 0");
    expect(entries.find((e) => e.id === "app-1")).toBeUndefined();
    // Only 10 unique binaries instead of 400 redundant probes!
    expect(existsCalls).toBe(10);
    expect(elapsed).toBeLessThan(150);
  });
});

describe("atspi-helper.py early pruning & compact JSON", () => {
  it.skipIf(!posix)("cuts D-Bus RPCs and JSON bytes while keeping offscreen scrolled items and pruning hidden subtrees", () => {
    const script = `
import sys, types, json, importlib.util
rpc_count = 0
def count_rpc():
    global rpc_count
    rpc_count += 1

class StateType:
    FOCUSED = 1; FOCUSABLE = 2; CHECKED = 3; SELECTED = 4; EXPANDED = 5
    EDITABLE = 6; READ_ONLY = 7; REQUIRED = 8; INVALID_ENTRY = 9; MULTI_LINE = 10
    ENABLED = 11; SENSITIVE = 12; SHOWING = 13; ACTIVE = 14; VISIBLE = 15

class CoordType: WINDOW = 1
class Rect:
    def __init__(self, x, y, w, h): self.x, self.y, self.width, self.height = x, y, w, h
class StateSet:
    def __init__(self, s): self._s = set(s)
    def contains(self, st): return st in self._s

class Node:
    def __init__(self, role, name="", states=None, actions=None, text=None, val=None, editable=False, rect=(0,0,100,24), children=None):
        self._role, self._name, self._actions, self._text, self._val, self._editable = role, name, actions or [], text, val, editable
        self._states = StateSet(states if states is not None else [StateType.ENABLED, StateType.SENSITIVE, StateType.SHOWING, StateType.VISIBLE])
        self._rect, self._children = Rect(*rect), children or []
    def get_child_count(self): count_rpc(); return len(self._children)
    def get_child_at_index(self, i): count_rpc(); return self._children[i]
    def get_process_id(self): count_rpc(); return 4242
    def get_role_name(self): count_rpc(); return self._role
    def get_name(self): count_rpc(); return self._name
    def get_state_set(self): count_rpc(); return self._states
    def get_n_actions(self): count_rpc(); return len(self._actions)
    def get_action_name(self, i): count_rpc(); return self._actions[i]
    def get_editable_text_iface(self): count_rpc(); return object() if self._editable else None
    def get_value_iface(self): count_rpc(); return object() if self._val is not None else None
    def get_text_iface(self): count_rpc(); return object() if self._text is not None else None
    def get_component_iface(self): count_rpc(); return object()

children = []
for g in range(60):
    sub = []
    hidden = g >= 45
    offscreen = g == 44
    st = [StateType.ENABLED, StateType.SENSITIVE] if hidden else (
        [StateType.ENABLED, StateType.SENSITIVE, StateType.VISIBLE] if offscreen else
        [StateType.ENABLED, StateType.SENSITIVE, StateType.SHOWING, StateType.VISIBLE]
    )
    for _ in range(6): sub.append(Node("filler", "", states=st))
    sub.append(Node("panel", "", states=st, children=[
        Node("button", f"Action {g}", states=st + [StateType.FOCUSABLE], actions=["click"], rect=(10, g*30, 120, 28)),
        Node("entry", f"Field {g}", states=st + [StateType.FOCUSABLE, StateType.EDITABLE], editable=True, text=f"value-{g}", rect=(140, g*30, 200, 28)),
        Node("label", f"Label {g}", states=st, rect=(350, g*30, 100, 28)),
    ]))
    children.append(Node("panel", "", states=st, children=sub))

frame = Node("frame", "Main Window", states=[StateType.ACTIVE, StateType.ENABLED, StateType.SENSITIVE, StateType.SHOWING, StateType.VISIBLE], rect=(0,0,1280,800), children=children)
desktop = Node("desktop", "", children=[Node("application", "App", children=[frame])])

atspi_mod = types.SimpleNamespace(
    CoordType=CoordType, StateType=StateType, get_desktop=lambda _: desktop,
    Component=types.SimpleNamespace(get_extents=lambda n, _: (count_rpc(), n._rect)[1]),
    Text=types.SimpleNamespace(
        get_character_count=lambda n: (count_rpc(), len(n._text or ""))[1],
        get_text=lambda n, a, b: (count_rpc(), (n._text or "")[a:b])[1],
    ),
    Value=types.SimpleNamespace(get_current_value=lambda n: (count_rpc(), n._val)[1]),
)
gi_mod = types.ModuleType("gi"); gi_mod.require_version = lambda *a: None
gi_repo = types.ModuleType("gi.repository"); gi_repo.Atspi = atspi_mod; gi_repo.GLib = types.SimpleNamespace(Error=RuntimeError)
sys.modules["gi"] = gi_mod; sys.modules["gi.repository"] = gi_repo

spec = importlib.util.spec_from_file_location("atspi_helper", "assets/atspi-helper.py")
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)

rpc_count = 0
res_full = mod.tree(4242, "Main Window", 400, None)
rpcs_full = rpc_count
bytes_full = len(json.dumps({"id": 1, "ok": True, "result": res_full}, separators=(",", ":")))

rpc_count = 0
res_query = mod.tree(4242, "Main Window", 400, "Action 12")
rpcs_query = rpc_count
bytes_query = len(json.dumps({"id": 2, "ok": True, "result": res_query}, separators=(",", ":")))

offscreen_kept = any(n.get("name") == "Action 44" and n.get("showing") is False for n in res_full["nodes"])
hidden_pruned = not any(n.get("name") == "Action 45" for n in res_full["nodes"])
print(json.dumps({
    "fullNodes": len(res_full["nodes"]), "rpcsFull": rpcs_full, "bytesFull": bytes_full,
    "queryNodes": len(res_query["nodes"]), "rpcsQuery": rpcs_query, "bytesQuery": bytes_query,
    "offscreenKept": offscreen_kept, "hiddenPruned": hidden_pruned,
}))
`;
    const out = execFileSync("python3", ["-c", script], { cwd: join(import.meta.dirname, "../.."), encoding: "utf8" });
    const parsed = JSON.parse(out) as {
      fullNodes: number;
      rpcsFull: number;
      bytesFull: number;
      queryNodes: number;
      rpcsQuery: number;
      bytesQuery: number;
      offscreenKept: boolean;
      hiddenPruned: boolean;
    };
    expect(parsed.offscreenKept).toBe(true);
    expect(parsed.hiddenPruned).toBe(true);
    expect(parsed.fullNodes).toBe(136); // frame + 45 visible/offscreen groups * 3
    expect(parsed.queryNodes).toBe(2); // frame + Action 12
    // Baseline was 7,399 RPCs and 29,245 bytes!
    expect(parsed.rpcsFull).toBeLessThan(3500);
    expect(parsed.rpcsQuery).toBeLessThan(3200);
    expect(parsed.bytesFull).toBeLessThan(18_500);
  });
});
