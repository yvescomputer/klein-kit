import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applicationDirs, DesktopEntryError, entryIdentity, launchArgv, listDesktopEntries, matchesQuery, parseDesktopEntry, parseExec, realProgram } from "../../src/apps.js";
import { appClass, hardBlock } from "../../src/policy.js";
import type { DesktopEntry } from "../../src/apps.js";
import { ToolError } from "../../src/bridge-protocol.js";
import { isToolName, MAC_TOOLS, parseMacToolArgs, parseToolArgs, TOOL_NAMES, TOOLS } from "../../src/tools.js";
import type { MacToolName, ToolName } from "../../src/tools.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const entry = (lines: string[]) => ["[Desktop Entry]", "Type=Application", ...lines].join("\n");

describe("parseExec", () => {
  it.each<[string, string[]]>([
    ["chromium %U", ["chromium", "%U"]],
    ["/usr/bin/foot", ["/usr/bin/foot"]],
    ['sh -c "echo \\\\"hi\\\\" \\\\$HOME"', ["sh", "-c", 'echo "hi" $HOME']],
    ['"/opt/My App/app" --flag', ["/opt/My App/app", "--flag"]],
    ['app "a b"  c\\sd', ["app", "a b", "c", "d"]],
    ['app ""', ["app", ""]],
    ['app "x\\\\\\\\y"', ["app", "x\\y"]],
  ])("splits %s", (value, words) => {
    expect(parseExec(value)).toEqual(words);
  });

  it("refuses an unterminated quote", () => {
    expect(() => parseExec('app "oops')).toThrow(/unterminated/);
  });
});

describe("parseDesktopEntry", () => {
  it("reads an app, ignoring localized keys and other groups", () => {
    const parsed = parseDesktopEntry(
      [
        "# comment",
        "[Desktop Entry]",
        "Type=Application",
        "Name=Chromium",
        "Name[de]=Chromium-Browser",
        "GenericName=Web Browser",
        "Exec=/usr/bin/chromium %U",
        "Icon=chromium",
        "Categories=Network;WebBrowser;",
        "Keywords=web;internet;",
        "StartupWMClass=chromium",
        "[Desktop Action new-window]",
        "Name=New Window",
        "Exec=/usr/bin/evil",
      ].join("\n"),
      "chromium",
      "/usr/share/applications/chromium.desktop",
    );
    expect(parsed).toEqual({
      id: "chromium",
      name: "Chromium",
      genericName: "Web Browser",
      icon: "chromium",
      keywords: ["web", "internet"],
      categories: ["Network", "WebBrowser"],
      exec: ["/usr/bin/chromium", "%U"],
      wmClass: "chromium",
      path: "/usr/share/applications/chromium.desktop",
    });
  });

  it.each<[string, string[]]>([
    ["hidden", ["Name=x", "Exec=x", "Hidden=true"]],
    ["NoDisplay", ["Name=x", "Exec=x", "NoDisplay=true"]],
    ["terminal-only", ["Name=btop", "Exec=btop", "Terminal=true"]],
    ["for another desktop", ["Name=x", "Exec=x", "OnlyShowIn=GNOME;KDE;"]],
    ["not for Hyprland", ["Name=x", "Exec=x", "NotShowIn=Hyprland;"]],
    ["started through the user's session (omarchy webapp)", ["Name=HEY", "Exec=omarchy-launch-webapp https://app.hey.com"]],
    ["started through the user's session (flatpak)", ["Name=x", "Exec=/usr/bin/flatpak run org.x.X"]],
    ["without Exec", ["Name=x"]],
  ])("skips an entry that is %s", (_label, lines) => {
    expect(parseDesktopEntry(entry(lines), "x", "/x.desktop")).toBeUndefined();
  });

  it("skips what is not an application", () => {
    expect(parseDesktopEntry("[Desktop Entry]\nType=Link\nName=x\nExec=x\n", "x", "/x")).toBeUndefined();
  });

  it("keeps an entry shown on Hyprland and unwraps uwsm", () => {
    expect(parseDesktopEntry(entry(["Name=x", "Exec=x", "OnlyShowIn=Hyprland;"]), "x", "/x")?.exec).toEqual(["x"]);
    expect(parseDesktopEntry(entry(["Name=x", "Exec=uwsm app -- foot -e htop"]), "x", "/x")?.exec).toEqual(["foot", "-e", "htop"]);
    expect(parseDesktopEntry(entry(["Name=x", "Exec=uwsm-app -- imv %F"]), "x", "/x")?.exec).toEqual(["imv", "%F"]);
    expect(parseDesktopEntry(entry(["Name=x", "Exec=uwsm app mpv"]), "x", "/x")?.exec).toEqual(["mpv"]);
    expect(parseDesktopEntry(entry(["Name=x", "Exec=uwsm app -s b"]), "x", "/x")).toBeUndefined();
  });
});

describe("wrapped Exec lines", () => {
  it.each<[string, string | undefined]>([
    ["proton-authenticator", "proton-authenticator"],
    ["env WEBKIT_DISABLE_DMABUF_RENDERER=1 proton-authenticator", "proton-authenticator"],
    ["/usr/bin/env -0 -u FOO A=1 B=2 -- sioyek %f", "sioyek"],
    ["env --unset=FOO zen", "zen"],
    ["env A=1", undefined],
    // What would undo the isolation, or what Klein cannot follow, is not offered.
    ["env HOME=/home/me chromium", undefined],
    ["env -u WAYLAND_DISPLAY chromium", undefined],
    ["env --unset=DBUS_SESSION_BUS_ADDRESS chromium", undefined],
    // Back in the user's /tmp, a Qt app's single-instance socket finds the user's copy.
    ["env TMPDIR=/tmp sioyek %f", undefined],
    ["env -u TMUX_TMPDIR foot", undefined],
    ["env -i chromium", undefined],
    ["env -S 'chromium --x'", undefined],
  ])("%s runs %s", (exec, program) => {
    expect(realProgram(parseExec(exec))).toBe(program);
  });

  // The real entries on an Omarchy machine.
  const PROTON_AUTHENTICATOR = [
    "Categories=Utility;",
    "Comment=Proton Authenticator",
    "Exec=env WEBKIT_DISABLE_DMABUF_RENDERER=1 proton-authenticator",
    "StartupWMClass=proton-authenticator",
    "Icon=proton-authenticator",
    "Name=Proton Authenticator",
    "Terminal=false",
  ];
  const DOCKER = ["Version=1.0", "Name=Docker", "Exec=xdg-terminal-exec --app-id=TUI.tile -e omarchy-launch-docker-tui", "Terminal=false", "Icon=docker"];
  const DISK_USAGE = ["Version=1.0", "Name=Disk Usage", 'Exec=xdg-terminal-exec --app-id=TUI.float -e bash -c "dua i /"', "Terminal=false"];

  it("classes an env-wrapped entry by the program it runs, and keeps the env for the launch", () => {
    const parsed = parseDesktopEntry(entry(PROTON_AUTHENTICATOR), "Proton Authenticator", "/usr/share/applications/Proton Authenticator.desktop")!;
    expect(launchArgv(parsed)).toEqual(["env", "WEBKIT_DISABLE_DMABUF_RENDERER=1", "proton-authenticator"]);
    expect(entryIdentity(parsed)).toMatchObject({ exec: "proton-authenticator", wmClass: "proton-authenticator" });
    expect(hardBlock(entryIdentity(parsed))).toBe("authenticator");
  });

  it.each([
    ["Docker", DOCKER],
    ["Disk Usage", DISK_USAGE],
  ])("treats %s, a TUI in a terminal, as a terminal", (id, lines) => {
    const parsed = parseDesktopEntry(entry(lines), id, `/home/me/.local/share/applications/${id}.desktop`)!;
    expect(appClass(entryIdentity(parsed))).toBe("terminal");
  });
});

describe("launchArgv", () => {
  const app: DesktopEntry = {
    id: "viewer",
    name: "Viewer",
    icon: "viewer-icon",
    keywords: [],
    categories: [],
    exec: ["viewer", "--name=%c", "%i", "%U", "--deprecated=%d", "100%%"],
    path: "/usr/share/applications/viewer.desktop",
  };

  it("expands field codes and appends the model's arguments as separate words", () => {
    expect(launchArgv(app)).toEqual(["viewer", "--name=Viewer", "--icon", "viewer-icon", "--deprecated=", "100%"]);
    expect(launchArgv(app, { url: "https://example.com/a b", args: ["--x", "$(rm -rf ~)"] })).toEqual([
      "viewer",
      "--name=Viewer",
      "--icon",
      "viewer-icon",
      "https://example.com/a b",
      "--deprecated=",
      "100%",
      "--x",
      "$(rm -rf ~)",
    ]);
  });

  it("appends the URL when the entry has no field code for it", () => {
    expect(launchArgv({ ...app, exec: ["foot"] }, { url: "/tmp/x" })).toEqual(["foot", "/tmp/x"]);
    expect(launchArgv({ ...app, exec: ["app", "--open=%u"] }, { url: "https://a" })).toEqual(["app", "--open=https://a"]);
  });

  it.each([
    ["a shell script", 'sh -c "someapp %u"'],
    ["a script in another interpreter", `python3 -c "import webbrowser; webbrowser.open('%u')"`],
    ["a word with a prefix", "app x%f"],
  ])("never puts a URL into %s", (_label, exec) => {
    const scripted = { ...app, exec: parseExec(exec) };
    expect(() => launchArgv(scripted, { url: "https://x/$(touch /tmp/pwned)" })).toThrow(DesktopEntryError);
    // Without one there is nothing of the model's in it.
    expect(() => launchArgv(scripted)).not.toThrow();
  });
});

describe("listDesktopEntries", () => {
  it("lets the first dir win, honours Hidden overrides, TryExec and missing programs", async () => {
    const root = await mkdtemp(join(tmpdir(), "klein-apps-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const user = join(root, "user", "applications");
    const system = join(root, "system", "applications");
    await mkdir(join(system, "kde"), { recursive: true });
    await mkdir(user, { recursive: true });
    await writeFile(join(user, "mpv.desktop"), entry(["Name=My mpv", "Exec=mpv --profile=x %U"]));
    await writeFile(join(system, "mpv.desktop"), entry(["Name=mpv", "Exec=mpv %U"]));
    await writeFile(join(user, "gone.desktop"), entry(["Name=gone", "Exec=gone", "Hidden=true"]));
    await writeFile(join(system, "gone.desktop"), entry(["Name=Gone", "Exec=gone"]));
    await writeFile(join(system, "kde", "dolphin.desktop"), entry(["Name=Dolphin", "Exec=dolphin %u", "Categories=FileManager;"]));
    await writeFile(join(system, "missing.desktop"), entry(["Name=Missing", "Exec=not-installed"]));
    await writeFile(join(system, "tryexec.desktop"), entry(["Name=T", "Exec=mpv", "TryExec=not-installed"]));
    const installed = new Set(["mpv", "gone", "dolphin"]);
    const entries = await listDesktopEntries({ dirs: [user, system], exists: async (program) => installed.has(program) });
    expect(entries.map((e) => [e.id, e.name])).toEqual([
      ["kde-dolphin", "Dolphin"],
      ["mpv", "My mpv"],
    ]);
    expect(matchesQuery(entries[0]!, "filemanager")).toBe(true);
    expect(matchesQuery(entries[0]!, "browser")).toBe(false);
  });

  it("reads XDG_DATA_HOME before XDG_DATA_DIRS", () => {
    expect(applicationDirs({ HOME: "/h", XDG_DATA_DIRS: "/a:/b" })).toEqual([
      join("/h", ".local", "share", "applications"),
      join("/a", "applications"),
      join("/b", "applications"),
    ]);
    expect(applicationDirs({ HOME: "/h", XDG_DATA_HOME: "/d" })).toEqual([
      join("/d", "applications"),
      join("/usr/local/share", "applications"),
      join("/usr/share", "applications"),
    ]);
  });
});

describe("tools", () => {
  it("lists every tool once, with an object schema whose required keys exist", () => {
    expect(TOOLS.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    for (const tool of TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      for (const key of tool.inputSchema.required ?? []) expect(Object.keys(tool.inputSchema.properties ?? {})).toContain(key);
      expect(tool.description.length).toBeGreaterThan(20);
    }
    expect(isToolName("click")).toBe(true);
    expect(isToolName("rm_rf")).toBe(false);
  });

  it("rejects a call missing any required argument", () => {
    for (const tool of TOOLS) {
      for (const key of tool.inputSchema.required ?? []) {
        const args: Record<string, unknown> = { window: "a1:1", x: 1, y: 1, dy: 1, text: "t", keys: "a", app_id: "x", action: "read" };
        args.summary = "s";
        args.category = "other";
        args.allowed_by = "";
        args.reason = "r";
        args.from = { x: 1, y: 1 };
        args.to = { x: 2, y: 2 };
        args.element = "e1";
        args.value = "v";
        expect(() => parseToolArgs(tool.name, args)).not.toThrow();
        delete args[key];
        expect(() => parseToolArgs(tool.name, args), `${tool.name} without ${key}`).toThrow(ToolError);
      }
    }
  });

  it("fills defaults and rounds numbers", () => {
    expect(parseToolArgs("click", { window: "a1:2", x: 10.4, y: 3 })).toEqual({ window: "a1:2", x: 10, y: 3, button: "left", count: 1 });
    expect(parseToolArgs("list_windows", {})).toEqual({ scope: "all" });
    expect(parseToolArgs("get_window_state", { window: "a1:1" })).toEqual({ window: "a1:1", include_screenshot: true, include_tree: true, diff: true });
    expect(parseToolArgs("get_window_state", { window: "a1:1", diff: false })).toMatchObject({ diff: false });
    // An element instead of a point, and a point or an element is needed.
    expect(parseToolArgs("click", { window: "a1:2", element: "e3", rev: 2 })).toEqual({ window: "a1:2", element: "e3", rev: 2, button: "left", count: 1 });
    expect(() => parseToolArgs("click", { window: "a1:2" })).toThrow(ToolError);
    expect(parseToolArgs("set_value", { window: "a1:2", element: "e3", value: 4 })).toEqual({ window: "a1:2", element: "e3", value: 4 });
    expect(parseToolArgs("type_text", { window: "a1:2", text: "hi", element: "e1", replace: true })).toEqual({
      window: "a1:2",
      text: "hi",
      element: "e1",
      replace: true,
    });
    expect(parseToolArgs("wait", {})).toEqual({ ms: 1000 });
    expect(parseToolArgs("press_key", { window: "a1:1", keys: " ctrl+a  Delete " })).toEqual({ window: "a1:1", keys: ["ctrl+a", "Delete"] });
    expect(parseToolArgs("launch_app", { app_id: "foot" })).toEqual({ app_id: "foot", args: [], fresh_profile: false });
    expect(parseToolArgs("scroll", { window: "a1:1", x: 0, y: 0, dy: -3 })).toEqual({ window: "a1:1", x: 0, y: 0, dx: 0, dy: -3 });
    expect(parseToolArgs("close_window", { window: "a1:1" })).toEqual({ window: "a1:1", force: false });
  });

  it.each<[ToolName, Record<string, unknown>, RegExp]>([
    ["click", { window: "1", x: 1, y: 1 }, /window id/],
    ["click", { window: "a1:1; rm", x: 1, y: 1 }, /window id/],
    ["click", { window: "a1:1", x: -1, y: 1 }, /between/],
    ["click", { window: "a1:1", x: "1", y: 1 }, /number/],
    ["click", { window: "a1:1", x: 1, y: 1, button: "back" }, /one of/],
    ["click", { window: "a1:1", x: 1, y: 1, count: 4 }, /between/],
    ["type_text", { window: "a1:1", text: "x".repeat(10_001) }, /longer/],
    ["type_text", { window: "a1:1", text: "a\0b" }, /NUL/],
    ["press_key", { window: "a1:1", keys: "   " }, /empty/],
    ["press_key", { window: "a1:1", keys: Array(21).fill("a").join(" ") }, /20 chords/],
    ["wait", { ms: 10_001 }, /between/],
    ["launch_app", { app_id: "x", args: "not-an-array" }, /args/],
    ["launch_app", { app_id: "x", args: ["a\0b"] }, /args/],
    ["confirm_action", { allowed_by: "", summary: "x", category: "fun" }, /one of/],
    ["drag", { window: "a1:1", from: { x: 1 }, to: { x: 1, y: 1 } }, /y is required/],
    ["clipboard", { action: "write" }, /text is required/],
  ])("rejects %s %j", (tool, args, message) => {
    expect(() => parseToolArgs(tool, args)).toThrow(message);
  });

  it("accepts user window ids (refused later, with a reason)", () => {
    expect(parseToolArgs("focus_window", { window: "u:0x5660ab" })).toEqual({ window: "u:0x5660ab" });
  });
});

describe("macOS tools", () => {
  it("rejects a call missing any required argument", () => {
    for (const tool of MAC_TOOLS) {
      for (const key of tool.inputSchema.required ?? []) {
        const args: Record<string, unknown> = { window: "m:4", x: 1, y: 1, dy: 1, text: "t", keys: "a", app_id: "x", action: "press" };
        Object.assign(args, { summary: "s", category: "other", allowed_by: "", reason: "r", element: "e1", value: "v", from_x: 1, from_y: 1, to_x: 2, to_y: 2 });
        expect(() => parseMacToolArgs(tool.name, args)).not.toThrow();
        delete args[key];
        expect(() => parseMacToolArgs(tool.name, args), `${tool.name} without ${key}`).toThrow(ToolError);
      }
    }
  });

  it("fills defaults and names held keys as the helper does", () => {
    expect(parseMacToolArgs("get_window_state", { window: "m:4" })).toEqual({ window: "m:4", include_screenshot: true, include_tree: true, diff: true, settle: true });
    expect(parseMacToolArgs("get_window_state", { app_id: " com.apple.Notes ", diff: false })).toMatchObject({ app_id: "com.apple.Notes", diff: false });
    // A window wins over an app.
    expect(parseMacToolArgs("get_window_state", { window: "m:4", app_id: "com.apple.Notes" })).not.toHaveProperty("app_id");
    expect(parseMacToolArgs("click", { window: "m:4", x: 1, y: 2, modifiers: " Command + Option+cmd", hold_ms: 250.4 })).toEqual({
      window: "m:4",
      x: 1,
      y: 2,
      button: "left",
      count: 1,
      modifiers: "cmd+alt",
      hold_ms: 250,
    });
    expect(parseMacToolArgs("scroll", { window: "m:4", element: "e2", dy: 1 })).toMatchObject({ unit: "line" });
    expect(parseMacToolArgs("drag", { window: "m:4", from_element: 7, to_x: 3, to_y: 4, rev: 2 })).toEqual({
      window: "m:4",
      from: { element: "e7" },
      to: { x: 3, y: 4 },
      rev: 2,
    });
    expect(parseMacToolArgs("paste", { window: "m:4", text: "a\nb" })).toEqual({ window: "m:4", text: "a\nb", format: "text" });
    expect(parseMacToolArgs("select_text", { window: "m:4", element: "e1", text: "x", prefix: "" })).toEqual({
      window: "m:4",
      element: "e1",
      text: "x",
      selection_type: "text",
    });
  });

  it.each<[MacToolName, Record<string, unknown>, RegExp]>([
    ["get_window_state", {}, /pass window/],
    ["click", { window: "m:4", x: 1, y: 1, modifiers: "hyper" }, /modifiers must be/],
    ["click", { window: "m:4", x: 1, y: 1, hold_ms: -1 }, /between/],
    ["drag", { window: "m:4", from_x: 1, to_x: 2, to_y: 2 }, /from_x and from_y/],
    ["drag", { window: "m:4", from_x: 1, from_y: 1, to_element: "button" }, /to_element must be an element id/],
    ["paste", { window: "m:4", text: "x".repeat(100_001) }, /longer/],
    ["paste", { window: "m:4", text: "x", format: "rtf" }, /one of/],
    ["select_text", { window: "m:4", element: "e1", text: "" }, /empty/],
    ["scroll", { window: "m:4", element: "e1", dy: 1, unit: "screen" }, /one of/],
    ["focus_window", { window: "a1:1" }, /window id/],
  ])("rejects %s %j", (tool, args, message) => {
    expect(() => parseMacToolArgs(tool, args)).toThrow(message);
  });
});
