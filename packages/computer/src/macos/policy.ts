// Klein Computer's hard blocks and warn-gated classes for macOS apps, read
// from assets/macos-policy.json: the same file, and the same matching, as the
// helper's Policy.swift (whose tables are generated from it by
// scripts/gen-macos-policy.mjs). Both sides run the cases in
// test/fixtures/macos-policy-cases.json.
//
// macOS apps are named by bundle identifier (com.apple.Terminal), not by
// desktop entry, so Klein's policy layer uses these on darwin.

import { readFileSync } from "node:fs";
import type { MacAppClass, MacBlockReason } from "./protocol.js";

/** What Klein knows about a macOS app. */
export interface MacAppIdentity {
  bundleId?: string | undefined;
  /** The localized app name or the process name. */
  name?: string | undefined;
  /** The executable's file name. */
  executable?: string | undefined;
}

interface BlockRule {
  reason: MacBlockReason;
  bundleIds: string[];
  bundlePrefixes: string[];
  processNames: string[];
}

interface ClassRule {
  bundleIds: string[];
  bundlePrefixes: string[];
}

export interface MacPolicy {
  hardBlocks: BlockRule[];
  classes: Record<MacAppClass, ClassRule>;
}

let cached: MacPolicy | undefined;

/** The parsed policy file. */
export function macPolicy(): MacPolicy {
  cached ??= JSON.parse(readFileSync(new URL("../../assets/macos-policy.json", import.meta.url), "utf8")) as MacPolicy;
  return cached;
}

function bundleMatches(bundleId: string | undefined, ids: readonly string[], prefixes: readonly string[]): boolean {
  const id = bundleId?.toLowerCase();
  if (!id) return false;
  if (ids.some((candidate) => candidate.toLowerCase() === id)) return true;
  return prefixes.some((prefix) => {
    const lowered = prefix.toLowerCase();
    // "com.openai." covers com.openai.chat; "com.coreauth" also covers com.coreautha.
    return id.startsWith(lowered) || (lowered.endsWith(".") && id === lowered.slice(0, -1));
  });
}

/**
 * Why an app can never be used, whatever the settings say. `pid` is the app's
 * process and `kleinPids` Klein's own: a development build runs as
 * "Electron" (com.github.Electron), which no identity rule tells apart.
 */
export function macHardBlock(
  app: MacAppIdentity,
  options: { pid?: number; kleinPids?: Iterable<number> } = {},
): MacBlockReason | undefined {
  if (options.pid !== undefined && options.kleinPids && [...options.kleinPids].includes(options.pid)) return "klein";
  const names = [app.name, app.executable].map((name) => name?.toLowerCase()).filter((name): name is string => !!name);
  for (const rule of macPolicy().hardBlocks) {
    if (bundleMatches(app.bundleId, rule.bundleIds, rule.bundlePrefixes)) return rule.reason;
    if (names.some((name) => rule.processNames.some((process) => process.toLowerCase() === name))) return rule.reason;
  }
  return undefined;
}

/** The warn-gated class of an app ("terminal": equivalent to shell access), if it has one. */
export function macAppClass(app: MacAppIdentity): MacAppClass | undefined {
  for (const [name, rule] of Object.entries(macPolicy().classes) as [MacAppClass, ClassRule][]) {
    if (bundleMatches(app.bundleId, rule.bundleIds, rule.bundlePrefixes)) return name;
  }
  return undefined;
}

const BLOCK_TEXT: Record<MacBlockReason, string> = {
  klein: "Klein itself",
  "agent-app": "another AI agent app",
  "password-manager": "a password manager or the keychain",
  "auth-prompt": "a password, permission or authentication prompt",
  "lock-screen": "the lock screen",
  launcher: "part of the system UI (Dock, menu bar, Spotlight or a launcher)",
};

export function macBlockText(reason: MacBlockReason): string {
  return BLOCK_TEXT[reason];
}
