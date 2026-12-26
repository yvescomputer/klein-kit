import { describe, expect, it } from "vitest";
import { appClass, decideAccess, grantKey, hardBlock, sameApp } from "../../src/policy.js";
import type { AppIdentity } from "../../src/policy.js";
import { riskDecision } from "../../src/risk.js";
import { DEFAULT_COMPUTER_SETTINGS, normalizeComputerSettings, rebaseAppAccess, withAppAccess } from "../../src/settings.js";
import type { ComputerSettings } from "../../src/settings.js";

const app = (id: string, extra: Partial<AppIdentity> = {}): AppIdentity => ({ id, name: id, exec: id, ...extra });
const settings = (patch: Partial<ComputerSettings> = {}): ComputerSettings => ({ ...DEFAULT_COMPUTER_SETTINGS, ...patch });

describe("hard blocks", () => {
  it.each([
    ["klein", app("klein")],
    ["klein (reverse dns class)", app("whatever", { wmClass: "com.yvescomputer.klein" })],
    ["ChatGPT desktop", app("chatgpt", { exec: "chatgpt" })],
    ["Claude desktop", app("com.anthropic.Claude", { exec: "claude-desktop" })],
    ["1Password", app("1password")],
    ["KeePassXC by class", app("x", { exec: "x", wmClass: "org.keepassxc.KeePassXC" })],
    ["Bitwarden", app("com.bitwarden.desktop")],
    // Two-factor authenticators, by their desktop id, program or window class.
    ["Proton Authenticator (this machine's entry)", app("Proton Authenticator", { exec: "proton-authenticator", wmClass: "proton-authenticator" })],
    ["Proton Authenticator by class", app("x", { exec: "x", wmClass: "proton-authenticator" })],
    ["Proton Authenticator (flatpak id)", app("me.proton.Authenticator", { exec: "x" })],
    ["GNOME Authenticator", app("com.belmoussaoui.Authenticator", { exec: "authenticator" })],
    ["GNOME Authenticator by program", app("x", { exec: "gnome-authenticator" })],
    ["Ente Auth", app("io.ente.auth", { exec: "ente_auth" })],
    ["Ente Auth by program", app("x", { exec: "ente-auth" })],
    ["Authy", app("com.authy.authy", { exec: "authy" })],
    ["OTPClient", app("com.github.paolostivanin.OTPClient", { exec: "otpclient" })],
    ["Aegis", app("aegis")],
    ["a polkit agent", app("hyprpolkitagent")],
    ["the gnome polkit agent", app("polkit-gnome-authentication-agent-1")],
    ["pinentry", app("pinentry-qt")],
    ["the keyring prompt", app("gcr-prompter")],
    ["hyprlock", app("hyprlock")],
    ["walker", app("walker")],
    ["the omarchy menu", app("omarchy-menu")],
  ])("blocks %s", (_label, identity) => {
    expect(hardBlock(identity)).toBeDefined();
    // No setting lifts it, not even an explicit allow with every class enabled.
    const all = settings({
      apps: { [identity.id]: { agent: "allow", user: "allow" } },
      allowTerminals: true,
      allowFileManagers: true,
      allowSystemSettings: true,
    });
    expect(decideAccess(identity, "agent", all, new Set([grantKey("agent", identity.id)])).decision).toBe("blocked");
    expect(decideAccess(identity, "user", all).decision).toBe("blocked");
  });

  it.each(["chromium", "org.mozilla.firefox", "zen", "libreoffice-writer", "mpv", "imv", "omarchy-chatgpt-webapp"])("does not block %s", (id) => {
    expect(hardBlock(app(id))).toBeUndefined();
  });
});

describe("warn-gated classes", () => {
  it("knows terminals, file managers and system settings by category or program", () => {
    expect(appClass(app("foot"))).toBe("terminal");
    // Omarchy's TUI entries ("Docker", "Disk Usage") open a terminal through xdg-terminal-exec.
    expect(appClass(app("Docker", { exec: "xdg-terminal-exec" }))).toBe("terminal");
    expect(appClass(app("x", { exec: "x-terminal-emulator" }))).toBe("terminal");
    expect(appClass(app("my-term", { categories: ["System", "TerminalEmulator"] }))).toBe("terminal");
    expect(appClass(app("org.gnome.Nautilus", { exec: "nautilus" }))).toBe("file-manager");
    expect(appClass(app("thunar", { categories: ["FileManager"] }))).toBe("file-manager");
    expect(appClass(app("gnome-control-center"))).toBe("system-settings");
    expect(appClass(app("x", { categories: ["Settings", "HardwareSettings"] }))).toBe("system-settings");
    expect(appClass(app("chromium", { categories: ["Network", "WebBrowser"] }))).toBeUndefined();
  });

  it("ask with a card in every chat, whatever is saved for the app", () => {
    const foot = app("foot");
    const card = { decision: "ask", card: true, warning: expect.stringMatching(/shell access/) };
    expect(decideAccess(foot, "agent", settings())).toEqual(card);
    expect(decideAccess(foot, "agent", settings({ apps: { foot: { agent: "allow" } } }))).toEqual(card);
    expect(decideAccess(foot, "agent", settings(), new Set(["agent:foot"]))).toEqual({ decision: "allow", via: "chat" });
    expect(decideAccess(foot, "agent", settings({ apps: { foot: { agent: "never" } } })).decision).toBe("deny");
  });

  it("follow the usual rules for a class the user turned on when that was a setting", () => {
    const foot = app("foot");
    const on = settings({ allowTerminals: true });
    expect(decideAccess(foot, "agent", on)).toEqual({ decision: "ask", warning: expect.stringMatching(/shell access/) });
    expect(decideAccess(foot, "agent", { ...on, apps: { foot: { agent: "allow" } } }).decision).toBe("allow");
    expect(decideAccess(app("nautilus"), "agent", on)).toMatchObject({ decision: "ask", card: true });
  });
});

describe("sameApp", () => {
  it("matches a window's class to the app it was launched as", () => {
    expect(sameApp(app("chromium"), { id: "chromium", name: "chromium", wmClass: "chromium" })).toBe(true);
    expect(sameApp(app("com.visualstudio.code", { exec: "code" }), { id: "Code", name: "Code", wmClass: "Code" })).toBe(true);
    expect(sameApp(app("Proton Authenticator", { exec: "proton-authenticator", wmClass: "proton-authenticator" }), app("proton-authenticator"))).toBe(true);
  });

  it("tells a program an app started from the app", () => {
    expect(sameApp(app("org.gnome.Nautilus", { exec: "nautilus" }), app("foot"))).toBe(false);
    // No matching by the last part of a reverse-DNS id.
    expect(sameApp(app("com.a.Viewer", { exec: "a" }), app("org.b.Viewer", { exec: "b" }))).toBe(false);
  });
});

describe("decideAccess", () => {
  const chromium = app("chromium");
  it.each<[string, ComputerSettings["apps"], string[], "agent" | "user", string]>([
    ["asks by default", {}, [], "agent", "ask"],
    ["allow in settings", { chromium: { agent: "allow" } }, [], "agent", "allow"],
    ["never in settings", { chromium: { agent: "never" } }, [], "agent", "deny"],
    ["never beats a chat grant", { chromium: { agent: "never" } }, ["agent:chromium"], "agent", "deny"],
    ["a chat grant allows", {}, ["agent:chromium"], "agent", "allow"],
    ["an agent grant says nothing about the user's windows", {}, ["agent:chromium"], "user", "ask"],
    ["an agent allow says nothing about the user's windows", { chromium: { agent: "allow" } }, [], "user", "ask"],
    ["user windows have their own setting", { chromium: { user: "never" } }, [], "user", "deny"],
    ["...which leaves the agent desktop alone", { chromium: { user: "never" } }, [], "agent", "ask"],
  ])("%s", (_label, apps, grants, scope, expected) => {
    expect(decideAccess(chromium, scope, settings({ apps }), new Set(grants)).decision).toBe(expected);
  });

  it("says why it was allowed", () => {
    expect(decideAccess(chromium, "agent", settings({ apps: { chromium: { agent: "allow" } } }))).toEqual({ decision: "allow", via: "settings" });
    expect(decideAccess(chromium, "agent", settings(), new Set(["agent:chromium"]))).toEqual({ decision: "allow", via: "chat" });
  });
});

describe("risk", () => {
  it("always asks for payments and final submissions, whatever the user asked for or set", () => {
    for (const category of ["pay", "submit"] as const) {
      for (const confirm of ["always", "uncovered", "never"] as const) {
        for (const asked of [true, false]) expect(riskDecision(category, confirm, asked)).toEqual({ action: "ask" });
      }
    }
  });

  it("asks for the rest unless the user's request covers it, or as the setting says", () => {
    for (const category of ["delete", "send", "install", "settings", "credentials", "other"] as const) {
      expect(riskDecision(category, "uncovered", true)).toEqual({ action: "proceed" });
      expect(riskDecision(category, "uncovered", false)).toEqual({ action: "ask" });
      expect(riskDecision(category, "always", true)).toEqual({ action: "ask" });
      expect(riskDecision(category, "never", false)).toEqual({ action: category === "credentials" ? "ask" : "proceed" });
    }
  });
});

describe("computer settings", () => {
  it("is off by default", () => {
    expect(DEFAULT_COMPUTER_SETTINGS.enabled).toBe(false);
    expect(normalizeComputerSettings(undefined)).toEqual(DEFAULT_COMPUTER_SETTINGS);
    expect(normalizeComputerSettings("nonsense")).toEqual(DEFAULT_COMPUTER_SETTINGS);
  });

  it("replaces bad values with defaults and drops what it does not know", () => {
    const value = normalizeComputerSettings({
      enabled: "yes",
      desktopSize: "800x600",
      maxDesktops: 9,
      idleMinutes: -1,
      allowTerminals: true,
      extra: 1,
      apps: {
        chromium: { agent: "allow", user: "bogus" },
        "../etc": { agent: "allow" },
        foot: { agent: "ask" },
        zen: "allow",
      },
      riskyWords: ["send"],
      watchWorkspace: 11,
      autoOpenPane: "no",
      drawWhileSpecialOpen: "yes",
    });
    expect(value).toEqual({
      ...DEFAULT_COMPUTER_SETTINGS,
      allowTerminals: true,
      apps: { chromium: { agent: "allow" } },
    });
  });

  it("keeps valid choices", () => {
    const input = {
      ...DEFAULT_COMPUTER_SETTINGS,
      enabled: true,
      desktopSize: "1920x1080",
      confirmRisky: "always" as const,
      apps: { "org.gnome.Nautilus": { agent: "never", user: "allow" } },
      watchWorkspace: 4,
      autoOpenPane: false,
    };
    expect(normalizeComputerSettings(input)).toEqual(input);
  });

  it("goes back to Klein's own choice where there is no setting any more", () => {
    const old = { maxDesktops: 1, idleMinutes: 0, drawWhileSpecialOpen: true, windowPlugin: true };
    expect(normalizeComputerSettings(old)).toEqual(DEFAULT_COMPUTER_SETTINGS);
  });

  it("reads the switch confirmRisky used to be", () => {
    expect(normalizeComputerSettings({ alwaysConfirmRisky: true }).confirmRisky).toBe("uncovered");
    expect(normalizeComputerSettings({ alwaysConfirmRisky: false }).confirmRisky).toBe("never");
    expect(normalizeComputerSettings({ alwaysConfirmRisky: false, confirmRisky: "always" }).confirmRisky).toBe("always");
    expect(normalizeComputerSettings({ confirmRisky: "sometimes" }).confirmRisky).toBe("uncovered");
  });

  it("takes only numbered workspaces for Pop out", () => {
    for (const watchWorkspace of [0, 11, 2.5, "3", "special:scratch", -1]) {
      expect(normalizeComputerSettings({ watchWorkspace }).watchWorkspace).toBeNull();
    }
    expect(normalizeComputerSettings({ watchWorkspace: 10 }).watchWorkspace).toBe(10);
    expect(DEFAULT_COMPUTER_SETTINGS).toMatchObject({ watchWorkspace: null, autoOpenPane: true, drawWhileSpecialOpen: false });
  });

  it("sets and clears one app's access", () => {
    let value = withAppAccess(DEFAULT_COMPUTER_SETTINGS, "chromium", "agent", "allow");
    expect(value.apps).toEqual({ chromium: { agent: "allow" } });
    value = withAppAccess(value, "chromium", "user", "never");
    expect(value.apps).toEqual({ chromium: { agent: "allow", user: "never" } });
    value = withAppAccess(withAppAccess(value, "chromium", "agent", "ask"), "chromium", "user", "ask");
    expect(value.apps).toEqual({});
    expect(() => withAppAccess(value, "../x", "agent", "allow")).toThrow(TypeError);
    expect(() => withAppAccess(value, " x", "agent", "allow")).toThrow(TypeError);
    expect(() => withAppAccess(value, "x ", "agent", "allow")).toThrow(TypeError);
    // Web apps and AppImages often have spaced ids.
    expect(withAppAccess(value, "Proton Authenticator", "agent", "never").apps).toEqual({ "Proton Authenticator": { agent: "never" } });
  });

  it("keeps what Klein saved while a form was open, and what the form changed", () => {
    // Settings opened on this.
    const base = { mpv: { agent: "allow" as const }, foot: { agent: "never" as const }, zen: { agent: "allow" as const } };
    // The user changed foot and added gimp in the dialog.
    const mine = { mpv: { agent: "allow" as const }, foot: { agent: "allow" as const }, zen: { agent: "allow" as const }, gimp: { agent: "never" as const } };
    // Meanwhile a card's "Always allow" saved chromium, and another one zen for user windows.
    const theirs = { ...base, chromium: { agent: "allow" as const }, zen: { agent: "allow" as const, user: "allow" as const } };
    expect(rebaseAppAccess(base, mine, theirs)).toEqual({
      mpv: { agent: "allow" },
      foot: { agent: "allow" },
      zen: { agent: "allow", user: "allow" },
      gimp: { agent: "never" },
      chromium: { agent: "allow" },
    });
    // Setting one back to Ask in the form is a change too.
    expect(rebaseAppAccess(base, { foot: base.foot, zen: base.zen }, theirs)).toEqual({
      foot: { agent: "never" },
      zen: { agent: "allow", user: "allow" },
      chromium: { agent: "allow" },
    });
  });
});
