// What launch_app passes on to an app besides the app itself, on Linux and
// on macOS alike: URLs, absolute paths and a few switches that only choose
// how a browser opens them.

import { isAbsolute } from "node:path";
import { ToolError } from "./bridge-protocol.js";

/** An http(s) or file:// URL, or an absolute path. */
export const launchUrl = (url: string) => /^(https?|file):\/\//i.test(url) || isAbsolute(url);

/**
 * The only switches launch_app passes on: they choose how a browser opens
 * what it is given, nothing more. Any other switch is refused: Chromium and
 * every Electron app take switches that run a program of the caller's
 * choosing (--renderer-cmd-prefix, --gpu-launcher, --browser-subprocess-path),
 * and others point an app at the user's own profile (--user-data-dir, -P), so
 * a grant for a browser would become a shell, or the user's logins.
 */
export const LAUNCH_SWITCHES: ReadonlySet<string> = new Set(["--new-window", "--new-tab", "--incognito", "--private-window"]);

/**
 * launch_app's free-form args: URLs and absolute paths, and LAUNCH_SWITCHES.
 * `hint` ends the refusal of a switch.
 */
export function checkLaunchArgs(
  args: readonly string[],
  hint = "Agent apps always run with their own agent profile (use fresh_profile for a throwaway one).",
): void {
  for (const arg of args) {
    if (LAUNCH_SWITCHES.has(arg)) continue;
    if (arg.startsWith("-")) {
      throw new ToolError("INVALID_ARGUMENT", `${arg} is not allowed: args may only be URLs, absolute paths and ${[...LAUNCH_SWITCHES].join(", ")}. ${hint}`);
    }
    if (!launchUrl(arg)) {
      throw new ToolError("INVALID_ARGUMENT", `${JSON.stringify(arg)} is not allowed: args may only be http(s) or file:// URLs, absolute paths and ${[...LAUNCH_SWITCHES].join(", ")}.`);
    }
  }
}
