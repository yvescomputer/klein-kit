import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // The default suite never needs a compositor; GUI tests run only through
  // vitest.gui.config.ts (`pnpm test:gui`).
  test: { include: ["test/unit/**/*.test.ts"], exclude: [...configDefaults.exclude, "dist/**"] },
});
