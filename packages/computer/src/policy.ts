// Which apps the agent may use. Every app is keyed by its desktop entry id,
// and access is decided separately for the agent desktop (the agent's own
// copy of the app) and for the user's own open windows: allowing "Agent
// Chromium" says nothing about the user's own browser window.
//
// On top of the user's per-app choices:
// - hard blocks no setting can lift: Klein itself, other agent apps (ChatGPT,
//   Codex, Claude), password managers, two-factor authenticators, polkit
//   agents, pinentry, the lock screen and the Omarchy launcher and menus;
// - warn-gated classes, off until the user turns them on with the warning in
//   front of them: terminals (shell access), file managers, system settings.

import { macAppClass, macBlockText, macHardBlock } from "./macos/policy.js";
import type { MacBlockReason } from "./macos/protocol.js";
import type { ComputerPlatform } from "./platform.js";
import { CLASS_SETTING, CLASS_WARNING } from "./settings.js";
import type { AccessScope, AppAccess, AppClass, ComputerSettings } from "./settings.js";

export { CLASS_SETTING, CLASS_WARNING } from "./settings.js";
export type { AppClass } from "./settings.js";

/** What Klein knows about an app: its desktop entry, or a window's class. */
export interface AppIdentity {
  /** Desktop entry id ("chromium", "org.gnome.Nautilus"), or a window class when there is no entry. */
  id: string;
  name: string;
  /** Basename of the program the entry runs. */
  exec?: string;
  /** StartupWMClass, or a window's class / initialClass. */
  wmClass?: string;
  categories?: readonly string[];
  /**
   * "macos": a Mac app, named by its bundle id (`id`, when it has one) and
   * judged by assets/macos-policy.json, as the helper judges it.
   */
  platform?: ComputerPlatform;
}

export type BlockReason = "klein" | "agent-app" | "password-manager" | "authenticator" | "auth-prompt" | "lock-screen" | "launcher";

// Matched against the id, the program name and the window class, lowercased.
const HARD_BLOCKS: ReadonlyArray<[BlockReason, RegExp]> = [
  ["klein", /^(klein|com\.yvescomputer\.klein)$/],
  ["agent-app", /^(chatgpt|chatgpt-bin|com\.openai\.chatgpt|openai-codex(-desktop)?|codex|codex-desktop|claude|claude-desktop|com\.anthropic\.claude)$/],
  [
    "password-manager",
    /^(1password|com\.1password\.1password|keepassxc|org\.keepassxc\.keepassxc|keepass2?|bitwarden|com\.bitwarden\.desktop|enpass|proton-pass|me\.proton\.pass|seahorse|org\.gnome\.seahorse\.application|kwalletmanager5?|org\.kde\.kwalletmanager5?|secrets|org\.gnome\.world\.secrets)$/,
  ],
  // One-time codes are the user's second factor: never the agent's to read.
  [
    "authenticator",
    /^(authenticator|proton-authenticator|proton authenticator|me\.proton\.authenticator|gnome-authenticator|com\.belmoussaoui\.authenticator|ente-auth|ente_auth|io\.ente\.auth|authy|com\.authy\.authy|otpclient|com\.github\.paolostivanin\.otpclient|aegis|keyguard|com\.artemchep\.keyguard|numberstation|com\.github\.numberstation|totp|2fa|twofa)$/,
  ],
  ["auth-prompt", /polkit|^pinentry|^gcr-prompter$|^org\.gnome\.keyring|^ssh-askpass|^ksshaskpass$|^lxqt-sudo$|^kdesu(do)?$|^gksu(do)?$/],
  ["lock-screen", /^(hyprlock|swaylock|gtklock|waylock|i3lock|loginctl)$/],
  ["launcher", /^(walker|elephant|omarchy-menu(-.+)?|omarchy-launch-walker|wofi|rofi|fuzzel|tofi|anyrun|ulauncher|nwg-drawer|nwg-menu)$/],
];

const BLOCK_TEXT: Record<BlockReason, string> = {
  klein: "Klein itself",
  "agent-app": "another AI agent app",
  "password-manager": "a password manager",
  authenticator: "a two-factor authenticator",
  "auth-prompt": "a password or authentication prompt",
  "lock-screen": "the lock screen",
  launcher: "your app launcher or system menu",
};

const TERMINALS = new Set([
  // Launchers that open the user's terminal (Omarchy's TUI entries run through xdg-terminal-exec).
  "xdg-terminal-exec",
  "x-terminal-emulator",
  "i3-sensible-terminal",
  "foot",
  "footclient",
  "kitty",
  "alacritty",
  "ghostty",
  "wezterm",
  "wezterm-gui",
  "konsole",
  "gnome-terminal",
  "gnome-terminal-server",
  "kgx",
  "ptyxis",
  "xterm",
  "uxterm",
  "urxvt",
  "rxvt",
  "st",
  "terminator",
  "tilix",
  "xfce4-terminal",
  "lxterminal",
  "qterminal",
  "blackbox",
  "contour",
  "rio",
  "warp-terminal",
  "tabby",
  "hyper",
  "cool-retro-term",
]);

const FILE_MANAGERS = new Set(["nautilus", "thunar", "dolphin", "nemo", "pcmanfm", "pcmanfm-qt", "caja", "spacefm", "doublecmd", "krusader"]);

const SYSTEM_SETTINGS = new Set([
  "gnome-control-center",
  "systemsettings",
  "systemsettings5",
  "nm-connection-editor",
  "blueman-manager",
  "blueberry",
  "nwg-displays",
  "nwg-look",
  "gparted",
  "gnome-disks",
  "pavucontrol",
  "lxqt-config",
  "xfce4-settings-manager",
  "hyprland-settings",
  "fcitx5-configtool",
  "timeshift-gtk",
  "pamac-manager",
]);

const lower = (value: string | undefined) => value?.toLowerCase();

/** The last dotted part of a reverse-DNS id or class ("org.gnome.Nautilus" -> "nautilus"). */
const lastPart = (value: string) => value.split(".").pop() ?? value;

function names(app: AppIdentity): string[] {
  return [app.id, app.exec, app.wmClass]
    .map(lower)
    .filter((name): name is string => !!name)
    .flatMap((name) => [name, lastPart(name)]);
}

/**
 * Whether two identities name the same app, as a window's class against the
 * entry it was launched from: by full id, program or class (no last-part
 * matching, so "org.a.App" and "com.b.App" stay two apps).
 */
export function sameApp(a: AppIdentity, b: AppIdentity): boolean {
  const full = (app: AppIdentity) => [app.id, app.exec, app.wmClass].map(lower).filter((name): name is string => !!name);
  const theirs = new Set(full(b));
  return full(a).some((name) => theirs.has(name));
}

/** Why an app can never be used, whatever the settings say. */
export function hardBlock(app: AppIdentity): BlockReason | undefined {
  if (app.platform === "macos") return macHardBlock(macIdentity(app));
  const candidates = names(app);
  for (const [reason, pattern] of HARD_BLOCKS) {
    if (candidates.some((name) => pattern.test(name))) return reason;
  }
  return undefined;
}

/** A Mac app's identity as macos/policy.ts takes it. Its id is a bundle id unless it has none ("pid:412"). */
function macIdentity(app: AppIdentity) {
  return { bundleId: app.id.includes(".") ? app.id : undefined, name: app.name, executable: app.exec };
}

export function blockText(reason: BlockReason): string {
  return BLOCK_TEXT[reason];
}

/** The warn-gated class of an app, if it has one. */
export function appClass(app: AppIdentity): AppClass | undefined {
  if (app.platform === "macos") return macAppClass(macIdentity(app));
  const categories = new Set((app.categories ?? []).map((category) => category.toLowerCase()));
  const candidates = names(app);
  if (categories.has("terminalemulator") || candidates.some((name) => TERMINALS.has(name))) return "terminal";
  if (categories.has("filemanager") || candidates.some((name) => FILE_MANAGERS.has(name))) return "file-manager";
  if (
    categories.has("settings") ||
    categories.has("hardwaresettings") ||
    categories.has("packagemanager") ||
    candidates.some((name) => SYSTEM_SETTINGS.has(name))
  ) {
    return "system-settings";
  }
  return undefined;
}


/** "agent:chromium": a chat's grant to use one app on one target. */
export function grantKey(scope: AccessScope, appId: string): string {
  return `${scope}:${appId}`;
}

export type AccessDecision =
  | { decision: "allow"; via: "settings" | "chat" }
  /** `card`: only the user's click will do, in every chat: not full access, not their words, and it can't be saved. */
  | { decision: "ask"; warning?: string; card?: true }
  | { decision: "deny"; reason: string }
  | { decision: "blocked"; reason: string };

/**
 * Whether the agent may use `app` on `scope` now: hard blocks first, then the
 * user's "Never", then what was granted in this chat. Terminals, file managers
 * and system settings get a card in every chat, whatever is saved for the app,
 * unless the user turned their class on back when that was a setting. Anything
 * else follows the user's per-app setting, or asks.
 */
export function decideAccess(
  app: AppIdentity,
  scope: AccessScope,
  settings: Pick<ComputerSettings, "apps" | "allowTerminals" | "allowFileManagers" | "allowSystemSettings">,
  grants: ReadonlySet<string> = new Set(),
  // A saved "Always allow" is for local chats. Paired peers need a
  // separate grant for this connection. Saved denials always apply.
  paired = false,
): AccessDecision {
  const block = hardBlock(app);
  if (block) {
    const text = app.platform === "macos" ? macBlockText(block as MacBlockReason) : blockText(block);
    return { decision: "blocked", reason: `${app.name} is ${text}; Klein never lets an agent use it.` };
  }
  const kind = appClass(app);
  const gated = kind !== undefined && !settings[CLASS_SETTING[kind]];
  const setting: AppAccess = settings.apps[app.id]?.[scope] ?? "ask";
  if (setting === "never") return { decision: "deny", reason: `The user has set ${app.name} to "Never" for Klein Computer.` };
  if (setting === "allow" && !paired && !gated) return { decision: "allow", via: "settings" };
  if (grants.has(grantKey(scope, app.id))) return { decision: "allow", via: "chat" };
  return kind ? { decision: "ask", warning: CLASS_WARNING[kind], ...(gated ? { card: true as const } : {}) } : { decision: "ask" };
}
