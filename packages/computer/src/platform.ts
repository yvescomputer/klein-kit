// Which Klein Computer backend runs here. Linux: private nested agent desktops
// on Hyprland (desktop.ts and friends). macOS: the background helper
// (macos/), acting on the user's own apps through Accessibility and events
// posted to one process. Nothing else is supported.

export type ComputerPlatform = "linux" | "macos";

export function computerPlatform(platform: NodeJS.Platform = process.platform): ComputerPlatform | undefined {
  if (platform === "linux") return "linux";
  if (platform === "darwin") return "macos";
  return undefined;
}
