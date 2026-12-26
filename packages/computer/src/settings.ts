// Klein Computer's settings: what the user decides in Settings > Computer.
// Pure data and validation, with no Node imports, so Klein's renderer can
// bundle the defaults (exported as "@klein-kit/computer/settings").

import { normalizeSites } from "./browser-sites.js";
import type { SiteAccess } from "./browser-sites.js";
import type { ConfirmRisky } from "./risk.js";

export { BLOCKED_SITES, blockedUrl, normalizeSite, savedSiteAccess, siteOf } from "./browser-sites.js";
export type { SiteAccess } from "./browser-sites.js";
export type { ConfirmRisky } from "./risk.js";

/** Per app and target: ask the first time in each chat, always allow, or never. */
export type AppAccess = "ask" | "allow" | "never";

/** Apps the agent runs on its own desktop, or windows the user already has open. Granted separately. */
export type AccessScope = "agent" | "user";

export interface AppAccessSetting {
  agent?: AppAccess;
  user?: AppAccess;
}

export const DESKTOP_SIZE_OPTIONS = ["1280x800", "1440x900", "1920x1080"] as const;
export type DesktopSizeSetting = (typeof DESKTOP_SIZE_OPTIONS)[number];

export interface ComputerSettings {
  /** "Let agents use this computer": off until the user turns it on. */
  enabled: boolean;
  /** Offer this desktop to paired clients. Every connection needs local consent. */
  allowPaired?: boolean;
  desktopSize: DesktopSizeSetting;
  /** Agent desktops running at once, across chats. Klein decides; not saved. */
  maxDesktops: number;
  /** Stop an agent desktop after this many idle minutes (0: never). Klein decides; not saved. */
  idleMinutes: number;
  /** Keyed by app id (the desktop entry id, e.g. "chromium" or "org.gnome.Nautilus"). */
  apps: Record<string, AppAccessSetting>;
  /** Warn-gated: a terminal is equivalent to shell access. */
  allowTerminals: boolean;
  /** Warn-gated: a file manager can move and delete any of your files. */
  allowFileManagers: boolean;
  /** Warn-gated: system settings can change your network, displays and accounts. */
  allowSystemSettings: boolean;
  /**
   * When a risky step (sending, deleting, installing, changing settings)
   * shows a card: "uncovered" asks unless what the user asked for in the chat
   * covers it, "always" asks every time, "never" doesn't. Payments and final
   * submissions ask every time, whatever this says.
   */
  confirmRisky: ConfirmRisky;
  /**
   * Pop out moves an agent desktop onto this workspace of the user's (1-10)
   * so they can use it with their own mouse and keyboard; null until they
   * pick one. Never chosen for them: it puts a window on their screen.
   */
  watchWorkspace: number | null;
  /** Open the Computer pane when an agent starts using the computer in a turn. */
  autoOpenPane: boolean;
  /**
   * While a special workspace (a scratchpad) is open, an agent desktop that
   * is in use waits on a hidden regular workspace, where it keeps drawing but
   * cycling workspaces can show it for a moment. Off until the user turns it
   * on: agent desktops pause meanwhile (see AgentDesktop.keepDrawing).
   */
  drawWhileSpecialOpen: boolean;
  /**
   * Experimental (Linux): Klein's Hyprland plugin, klein-hypr, for clicks,
   * scrolls and keys in the user's own windows without their cursor or
   * focus. Off until the user turns it on: a plugin runs inside their
   * compositor, where a bug can end the session.
   */
  windowPlugin: boolean;
  /**
   * Websites agents may use in the user's own browser (the Klein extension),
   * keyed by host name without "www." and covering its subdomains. A site
   * with no entry asks the first time in each chat.
   */
  sites: Record<string, SiteAccess>;
}

export const DEFAULT_COMPUTER_SETTINGS: ComputerSettings = {
  enabled: false,
  desktopSize: "1280x800",
  maxDesktops: 3,
  idleMinutes: 15,
  apps: {},
  allowTerminals: false,
  allowFileManagers: false,
  allowSystemSettings: false,
  confirmRisky: "uncovered",
  watchWorkspace: null,
  autoOpenPane: true,
  drawWhileSpecialOpen: false,
  windowPlugin: false,
  sites: {},
};

/** The workspaces Pop out can use: the numbered ones (on a special workspace a popped out desktop would stop drawing whenever another one is open). */
export const WATCH_WORKSPACES: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

/** Apps whose class makes them riskier: the user is asked in every chat. */
export type AppClass = "terminal" | "file-manager" | "system-settings";

/** Set by a switch Settings once had: that class then goes by the usual rules. Kept for who turned it on. */
export const CLASS_SETTING: Record<AppClass, "allowTerminals" | "allowFileManagers" | "allowSystemSettings"> = {
  terminal: "allowTerminals",
  "file-manager": "allowFileManagers",
  "system-settings": "allowSystemSettings",
};

/** The warning shown with each warn-gated class on the permission card. */
export const CLASS_WARNING: Record<AppClass, string> = {
  terminal: "A terminal is equivalent to giving the agent shell access to your account.",
  "file-manager": "A file manager can open, move and delete any of your files.",
  "system-settings": "System settings can change your network, displays, sound, devices and accounts.",
};

/**
 * A desktop entry id, as Klein keys apps by: "chromium", "org.gnome.Nautilus",
 * "com.github.x-y", and the spaced ids web apps and AppImages get ("Proton
 * Authenticator", "Google Maps").
 */
export const APP_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._+ -]{0,126}[A-Za-z0-9._+-])?$/;

/** Before "uncovered" this was a switch, `alwaysConfirmRisky`: off meant never. */
function confirmRisky(value: { confirmRisky?: unknown; alwaysConfirmRisky?: unknown }): ConfirmRisky {
  const { confirmRisky: chosen } = value;
  if (chosen === "always" || chosen === "uncovered" || chosen === "never") return chosen;
  return value.alwaysConfirmRisky === false ? "never" : DEFAULT_COMPUTER_SETTINGS.confirmRisky;
}

const ACCESS = new Set<AppAccess>(["ask", "allow", "never"]);
const MAX_APPS = 500;

function access(value: unknown): AppAccess | undefined {
  return ACCESS.has(value as AppAccess) ? (value as AppAccess) : undefined;
}

/**
 * Settings arriving from the renderer or read back from disk, made safe:
 * unknown keys dropped, bad values replaced by their defaults. "ask" entries
 * are not stored (that is what a missing entry means).
 */
export function normalizeComputerSettings(input: unknown): ComputerSettings {
  const value = (input !== null && typeof input === "object" ? input : {}) as Partial<Record<keyof ComputerSettings, unknown>>;
  const defaults = DEFAULT_COMPUTER_SETTINGS;
  const bool = (key: keyof ComputerSettings, fallback: boolean) => (typeof value[key] === "boolean" ? (value[key] as boolean) : fallback);
  const apps: Record<string, AppAccessSetting> = {};
  if (value.apps !== null && typeof value.apps === "object" && !Array.isArray(value.apps)) {
    for (const [id, entry] of Object.entries(value.apps as Record<string, unknown>).slice(0, MAX_APPS)) {
      if (!APP_ID.test(id) || entry === null || typeof entry !== "object") continue;
      const agent = access((entry as AppAccessSetting).agent);
      const user = access((entry as AppAccessSetting).user);
      const kept: AppAccessSetting = {
        ...(agent && agent !== "ask" ? { agent } : {}),
        ...(user && user !== "ask" ? { user } : {}),
      };
      if (kept.agent || kept.user) apps[id] = kept;
    }
  }
  return {
    enabled: bool("enabled", defaults.enabled),
    ...(value.enabled === true && value.allowPaired === true ? { allowPaired: true } : {}),
    desktopSize: DESKTOP_SIZE_OPTIONS.includes(value.desktopSize as DesktopSizeSetting)
      ? (value.desktopSize as DesktopSizeSetting)
      : defaults.desktopSize,
    // Once settings, now Klein's to decide: an older value would be stuck with no way to change it.
    maxDesktops: defaults.maxDesktops,
    idleMinutes: defaults.idleMinutes,
    apps,
    allowTerminals: bool("allowTerminals", defaults.allowTerminals),
    allowFileManagers: bool("allowFileManagers", defaults.allowFileManagers),
    allowSystemSettings: bool("allowSystemSettings", defaults.allowSystemSettings),
    confirmRisky: confirmRisky(value),
    watchWorkspace: WATCH_WORKSPACES.includes(value.watchWorkspace as number) ? (value.watchWorkspace as number) : null,
    autoOpenPane: bool("autoOpenPane", defaults.autoOpenPane),
    drawWhileSpecialOpen: defaults.drawWhileSpecialOpen,
    windowPlugin: defaults.windowPlugin,
    sites: normalizeSites(value.sites),
  };
}

/** The settings with one app's access for one target changed ("ask" removes the entry). */
export function withAppAccess(settings: ComputerSettings, appId: string, scope: AccessScope, value: AppAccess): ComputerSettings {
  if (!APP_ID.test(appId)) throw new TypeError(`invalid app id ${JSON.stringify(appId)}`);
  const entry: AppAccessSetting = { ...settings.apps[appId] };
  if (value === "ask") delete entry[scope];
  else entry[scope] = value;
  const apps = { ...settings.apps };
  if (entry.agent || entry.user) apps[appId] = entry;
  else delete apps[appId];
  return { ...settings, apps };
}

/** The settings with one site's answer changed ("ask" removes the entry). */
export function withSiteAccess(settings: ComputerSettings, site: string, value: SiteAccess | "ask"): ComputerSettings {
  const sites = { ...settings.sites };
  if (value === "ask") delete sites[site];
  else sites[site] = value;
  return { ...settings, sites: normalizeSites(sites) };
}

/**
 * Per-app access as a form editing a copy of `base` should save it once the
 * saved settings have become `theirs` meanwhile (Klein saving "Always allow"
 * from a card while Settings is open): each app and target the form changed
 * keeps its value, every other one takes the saved one.
 */
export function rebaseAppAccess(
  base: ComputerSettings["apps"],
  mine: ComputerSettings["apps"],
  theirs: ComputerSettings["apps"],
): ComputerSettings["apps"] {
  const apps: ComputerSettings["apps"] = {};
  for (const id of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const entry: AppAccessSetting = {};
    for (const scope of ["agent", "user"] as const) {
      const value = (mine[id]?.[scope] ?? "ask") !== (base[id]?.[scope] ?? "ask") ? mine[id]?.[scope] : theirs[id]?.[scope];
      if (value !== undefined && value !== "ask") entry[scope] = value;
    }
    if (entry.agent || entry.user) apps[id] = entry;
  }
  return apps;
}
