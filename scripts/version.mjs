// Every @klein-kit package shares one version. Some sources also report it to
// agents and link to the tagged source, so set and check them all together.
//   node scripts/version.mjs set 1.2.3
//   node scripts/version.mjs check [v1.2.3]
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const V = String.raw`\d+\.\d+\.\d+(?:-next\.\d+)?`;
const manifest = new RegExp(String.raw`^(  "version": ")(${V})(",)$`, "m");
const client = new RegExp(String.raw`(clientInfo: \{ name: "[^"]+", title: "[^"]+", version: ")(${V})(")`, "g");
const source = new RegExp(String.raw`(klein-kit/(?:blob|tree)/v)(${V})(/)`, "g");
const places = [
  ...readdirSync(join(root, "packages")).map((name) => [`packages/${name}/package.json`, manifest]),
  ["packages/core/src/providers/antigravity.ts", client],
  ["packages/core/src/providers/codex.test.ts", client],
  ["packages/core/src/providers/codex/pool.ts", client],
  ["packages/core/src/providers/codex/session.ts", client],
  ["packages/core/src/usage/plans.ts", client],
  ["packages/core/src/history/codex.ts", client],
  ["packages/server/src/server.ts", new RegExp(`(SERVER_VERSION = ")(${V})(")`)],
  ["packages/server/README.md", source],
  ["packages/computer/README.md", source],
];

const [command, argument = ""] = process.argv.slice(2);
const wanted = argument.replace(/^v/, "");
if (!["set", "check"].includes(command) || (command === "set" || argument) && !new RegExp(`^${V}$`).test(wanted)) {
  throw new Error("Usage: version.mjs set X.Y.Z[-next.N] | check [vX.Y.Z[-next.N]]");
}

const found = new Map();
for (const [file, pattern] of places) {
  const text = readFileSync(join(root, file), "utf8");
  const versions = [...text.matchAll(new RegExp(pattern.source, "gm"))].map((match) => match[2]);
  if (!versions.length) throw new Error(`No version found in ${file}`);
  if (command === "set") writeFileSync(join(root, file), text.replace(pattern, `$1${wanted}$3`));
  else found.set(file, versions);
}
if (command === "check") {
  const expected = wanted || found.values().next().value[0];
  const wrong = [...found].filter(([, versions]) => versions.some((version) => version !== expected));
  if (wrong.length) throw new Error(`Expected ${expected}:\n${wrong.map(([file, v]) => `${file}: ${v.join(", ")}`).join("\n")}`);
  console.log(expected);
}
