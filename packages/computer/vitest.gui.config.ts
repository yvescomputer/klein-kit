import { defineConfig } from "vitest/config";

export default defineConfig({
  // Opt-in (KLEIN_GUI_TESTS=1, Linux + Hyprland). Each file spawns its own
  // hidden nested test host, so files run one at a time.
  test: {
    include: ["test/gui/**/*.gui.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
