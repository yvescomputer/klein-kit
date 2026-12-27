// Publish the tarballs in a folder. Skips versions npm already has, so a run
// that stopped halfway can be repeated.
//   node scripts/publish.mjs <folder> [--dry-run]
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";

const [folder, flag] = process.argv.slice(2);
if (!folder || (flag && flag !== "--dry-run")) throw new Error("Usage: publish.mjs <folder> [--dry-run]");
// Dependencies first.
const names = ["core", "orchestrate", "protocol", "client", "computer", "react", "server"].map((name) => `@klein-kit/${name}`);
const packages = readdirSync(folder).filter((file) => file.endsWith(".tgz")).map((file) => {
  const path = resolve(folder, file);
  const manifest = execFileSync("tar", ["-xOzf", path, "package/package.json"], { encoding: "utf8" });
  if (manifest.includes("workspace:")) throw new Error(`Unresolved workspace dependency in ${file}`);
  return { path, ...JSON.parse(manifest) };
});
if (packages.map(({ name }) => name).sort().join() !== [...names].sort().join()) {
  throw new Error(`Expected ${names.join(", ")}; got ${packages.map(({ name }) => name).join(", ")}`);
}
if (new Set(packages.map(({ version }) => version)).size !== 1) throw new Error("Package versions differ");

function published(id) {
  const result = spawnSync("npm", ["view", id, "version", "--json"], { encoding: "utf8" });
  if (result.status === 0) return result.stdout.trim() !== "";
  if (`${result.stdout}${result.stderr}`.includes("E404")) return false;
  throw new Error(`Couldn't check ${id}: ${result.stderr}`);
}

for (const name of names) {
  const { path, version } = packages.find((entry) => entry.name === name);
  if (published(`${name}@${version}`)) {
    console.log(`${name}@${version} is already published`);
    continue;
  }
  const tag = version.includes("-") ? "next" : "latest";
  execFileSync("npm", ["publish", path, "--access", "public", "--tag", tag, ...(flag ? [flag] : [])], { stdio: "inherit" });
}
