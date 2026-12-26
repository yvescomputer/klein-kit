import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Tests live beside the sources, so `tsc` also emits them into dist/.
  test: { exclude: [...configDefaults.exclude, "dist/**"] },
});
