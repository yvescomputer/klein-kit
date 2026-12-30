import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compilePattern, copyIgnored, ignoredMatches, patternMatcher } from "../src/ignored-files.js";

const git = async (cwd: string, args: string[]) => (await promisify(execFile)("git", ["-c", "commit.gpgsign=false", ...args], { cwd })).stdout;
/** A worktree of the repository; its path is the same folder as `cwd` in there. */
async function addWorktree(cwd: string, folder: string, branch: string) {
  const prefix = (await git(cwd, ["rev-parse", "--show-prefix"])).trim();
  await git(cwd, ["worktree", "add", "-q", "-b", branch, folder]);
  return { path: join(folder, prefix) };
}

describe("compilePattern", () => {
  const matches = (pattern: string, path: string, directory = false) => compilePattern(pattern)!(path, directory);

  it("matches a slashless pattern at any depth", () => {
    expect(matches(".env*", ".env")).toBe(true);
    expect(matches(".env*", ".env.local")).toBe(true);
    expect(matches(".env*", "apps/web/.env.production")).toBe(true);
    expect(matches(".env*", "apps/web/env")).toBe(false);
    expect(matches(".env*", "apps/.env/x")).toBe(false);
  });

  it("anchors a pattern with a slash to the project folder", () => {
    expect(matches("config/local.json", "config/local.json")).toBe(true);
    expect(matches("config/local.json", "apps/config/local.json")).toBe(false);
    expect(matches("/secrets.txt", "secrets.txt")).toBe(true);
    expect(matches("/secrets.txt", "a/secrets.txt")).toBe(false);
    expect(matches("./certs/*.pem", "certs/dev.pem")).toBe(true);
  });

  it("keeps * within a segment and lets ** cross them", () => {
    expect(matches("apps/*/.env", "apps/web/.env")).toBe(true);
    expect(matches("apps/*/.env", "apps/web/sub/.env")).toBe(false);
    expect(matches("apps/**/.env", "apps/.env")).toBe(true);
    expect(matches("apps/**/.env", "apps/web/sub/.env")).toBe(true);
    expect(matches("**/local.json", "a/b/local.json")).toBe(true);
    expect(matches("cache/**", "cache/a/b")).toBe(true);
    expect(matches("?.key", "a.key")).toBe(true);
    expect(matches("?.key", "ab.key")).toBe(false);
    expect(matches("[ab].txt", "b.txt")).toBe(true);
    expect(matches("[!ab].txt", "b.txt")).toBe(false);
  });

  it("matches folders only with a trailing slash", () => {
    expect(matches("data/", "data", true)).toBe(true);
    expect(matches("data/", "data", false)).toBe(false);
    expect(matches("data/", "nested/data", true)).toBe(true);
  });

  it("picks a folder only by its spelled-out name or a trailing **, never by a wildcard", () => {
    expect(matches(".env*", ".env", true)).toBe(false);
    expect(matches(".env*", ".envrc", true)).toBe(false);
    expect(matches("node_modules", "node_modules", true)).toBe(true);
    expect(matches("certs/dev", "certs/dev", true)).toBe(true);
    expect(matches("build/**", "build/assets", true)).toBe(true);
    expect(matches("*/", "anything", true)).toBe(true);
  });

  it("escapes what regular expressions treat specially", () => {
    expect(matches("a+b(1).txt", "a+b(1).txt")).toBe(true);
    expect(matches("a.txt", "abtxt")).toBe(false);
    expect(matches("[oops", "[oops")).toBe(true);
  });

  it("ignores comments, negations and patterns that climb out", () => {
    expect(compilePattern("# note")).toBeUndefined();
    expect(compilePattern("!keep")).toBeUndefined();
    expect(compilePattern("../outside")).toBeUndefined();
    expect(compilePattern("   ")).toBeUndefined();
  });

  it("matches nothing with no patterns", () => {
    expect(patternMatcher([])(".env", false)).toBe(false);
    expect(patternMatcher([".env", "*.pem"])("k.pem", false)).toBe(true);
  });
});

describe("copying ignored files into a worktree", () => {
  let root: string;
  let repo: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "klein-setup-"));
    repo = join(root, "repo");
    await mkdir(repo);
    await git(repo, ["init", "-q", "-b", "main"]);
    await git(repo, ["config", "user.email", "test@example.com"]);
    await git(repo, ["config", "user.name", "Test"]);
    await writeFile(join(repo, ".gitignore"), ".env*\nnode_modules/\nsecrets/\n*.log\n");
    await writeFile(join(repo, ".env.example"), "TRACKED=1\n");
    await mkdir(join(repo, "apps", "web"), { recursive: true });
    await writeFile(join(repo, "apps", "web", "index.ts"), "export {};\n");
    await git(repo, ["add", "-A", "-f"]);
    await git(repo, ["commit", "-q", "-m", "init"]);
    await writeFile(join(repo, ".env"), "KEY=1\n");
    await writeFile(join(repo, "apps", "web", ".env.local"), "WEB=1\n");
    await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(repo, "node_modules", "pkg", ".env"), "NOPE=1\n");
    await mkdir(join(repo, "secrets", "dev"), { recursive: true });
    await writeFile(join(repo, "secrets", "dev", "key.pem"), "pem\n");
    await writeFile(join(repo, "debug.log"), "log\n");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("picks ignored files, not tracked ones, and never reaches into a whole ignored folder unasked", async () => {
    expect(await ignoredMatches(repo, [".env*"])).toEqual([".env", "apps/web/.env.local"]);
    expect(await ignoredMatches(repo, ["secrets/dev/*.pem"])).toEqual(["secrets/dev/key.pem"]);
    expect(await ignoredMatches(repo, ["secrets/", "secrets/dev/key.pem"])).toEqual(["secrets"]);
    expect(await ignoredMatches(repo, [])).toEqual([]);
  });

  it("leaves a .env virtualenv behind while taking the .env files beside it", async () => {
    await rm(join(repo, ".env"));
    await mkdir(join(repo, ".env", "lib"), { recursive: true });
    await writeFile(join(repo, ".env", "lib", "x.py"), "x = 1\n");
    await writeFile(join(repo, ".env.local"), "LOCAL=1\n");
    expect(await ignoredMatches(repo, [".env*"])).toEqual([".env.local", "apps/web/.env.local"]);
    // Named outright, the folder comes.
    expect(await ignoredMatches(repo, [".env"])).toEqual([".env"]);
  });

  it("leaves out what would take the copy past its size limit, and says so", async () => {
    await writeFile(join(repo, "big.log"), "x".repeat(4096));
    const created = await addWorktree(repo, join(root, "wt-big"), "klein/big");
    const result = await copyIgnored(repo, created.path, ["*.log", "secrets/"], 1024);
    expect(result.copied.sort()).toEqual(["debug.log", "secrets"]);
    expect(result.failed).toEqual([expect.stringMatching(/^big\.log: left out, as it would take the copy past/)]);
    expect(existsSync(join(created.path, "big.log"))).toBe(false);
  });

  it("copies them into the same place in a new worktree, without overwriting", async () => {
    const created = await addWorktree(repo, join(root, "wt"), "klein/test");
    await writeFile(join(created.path, "debug.log"), "mine\n");
    const result = await copyIgnored(repo, created.path, [".env*", "*.log", "secrets/"]);
    expect(result.copied.sort()).toEqual([".env", "apps/web/.env.local", "debug.log", "secrets"]);
    expect(result.failed).toEqual([]);
    expect(await readFile(join(created.path, ".env"), "utf8")).toBe("KEY=1\n");
    expect(await readFile(join(created.path, "apps", "web", ".env.local"), "utf8")).toBe("WEB=1\n");
    expect(await readFile(join(created.path, "secrets", "dev", "key.pem"), "utf8")).toBe("pem\n");
    expect(await readFile(join(created.path, "debug.log"), "utf8")).toBe("mine\n");
    expect(existsSync(join(created.path, "node_modules"))).toBe(false);
    // Ignored files don't count as work: the worktree is still clean.
    expect((await git(created.path, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("copies into a subfolder project's own folder in the worktree", async () => {
    const project = join(repo, "apps", "web");
    const created = await addWorktree(project, join(root, "wt-sub"), "klein/sub");
    expect(resolve(created.path)).toBe(join(root, "wt-sub", "apps", "web"));
    const result = await copyIgnored(project, created.path, [".env*"]);
    expect(result.copied).toEqual([".env.local"]);
    expect(existsSync(join(created.path, ".env.local"))).toBe(true);
    expect(existsSync(join(root, "wt-sub", ".env"))).toBe(false);
  });

  it("keeps a symlink a link", async () => {
    await symlink(".env", join(repo, ".env.link"));
    const created = await addWorktree(repo, join(root, "wt-link"), "klein/link");
    await copyIgnored(repo, created.path, [".env.link"]);
    expect(await readlink(join(created.path, ".env.link"))).toBe(".env");
  });
});
