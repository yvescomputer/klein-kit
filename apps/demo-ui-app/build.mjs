import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";

await mkdir("dist", { recursive: true });

await Promise.all([
  build({
    entryPoints: ["src/main/main.ts"],
    outfile: "dist/main.js",
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["electron", "ws", "@klein-kit/core", "@klein-kit/client"],
    sourcemap: true,
  }),
  build({
    entryPoints: ["src/preload.ts"],
    outfile: "dist/preload.cjs",
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"],
    sourcemap: true,
  }),
  build({
    entryPoints: ["src/renderer/renderer.tsx"],
    outfile: "dist/renderer.js",
    bundle: true,
    format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
    sourcemap: true,
  }),
  cp("src/renderer/index.html", "dist/index.html"),
  cp("src/renderer/styles.css", "dist/styles.css"),
]);
