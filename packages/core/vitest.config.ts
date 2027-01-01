import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Tests live beside the sources, so `tsc` also emits them into dist/.
  test: { setupFiles: ["./test/setup.ts"], exclude: [...configDefaults.exclude, "dist/**"] },
});
