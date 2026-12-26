import { readFile } from "node:fs/promises";

export type AssetName = "hypr.lua" | "privbus.conf" | "supervisor.cjs" | "atspi-helper.py";

/**
 * A file from the package's assets/ folder. Callers render and write the
 * result to disk themselves (or pass it on): inside a packaged app the
 * package lives in an asar archive, which Hyprland and dbus-daemon cannot read.
 */
export function readAsset(name: AssetName): Promise<string> {
  return readFile(new URL(`../assets/${name}`, import.meta.url), "utf8");
}
