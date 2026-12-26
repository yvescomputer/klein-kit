import { mkdtemp, mkdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { connect } from "@klein-kit/client";
import { normalizeRemote, startServer } from "../src/index.js";
import type { KleinServerOptions } from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(options: (root: string) => KleinServerOptions) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "klein-browse-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const server = await startServer({ port: 0, heartbeatMs: 0, ...options(root) });
  cleanups.push(() => server.close());
  const client = await connect(server.url.replace("0.0.0.0", "127.0.0.1"), { token: server.token, pingIntervalMs: 0 });
  cleanups.push(() => client.close());
  return { root, client };
}

describe("fs.list / fs.mkdir", () => {
  it("lists only subdirectories, marks repos, and follows links to folders", async () => {
    const { root, client } = await setup(() => ({}));
    await mkdir(join(root, "b-app", ".git"), { recursive: true });
    await mkdir(join(root, "a-notes"));
    await writeFile(join(root, "file.txt"), "x");
    await symlink(join(root, "a-notes"), join(root, "linked"));
    const listing = await client.request("fs.list", { path: root });
    expect(listing.path).toBe(root);
    expect(listing.restricted).toBe(false);
    expect(listing.home).toBe(homedir());
    expect(listing.entries.map((entry) => entry.name)).toEqual(["a-notes", "b-app", "linked"]);
    expect(listing.entries.find((entry) => entry.name === "b-app")?.repo).toBe(true);
  });

  it("defaults to home on an unrestricted server", async () => {
    const { client } = await setup(() => ({}));
    expect((await client.request("fs.list", {})).path).toBe(homedir());
  });

  it("keeps a linked folder's own path on an unrestricted server, so browsing doesn't jump to its target", async () => {
    const { root, client } = await setup(() => ({}));
    await mkdir(join(root, "data", "Work", "app"), { recursive: true });
    await mkdir(join(root, "home"));
    await symlink(join(root, "data", "Work"), join(root, "home", "Work"));
    const linked = await client.request("fs.list", { path: join(root, "home", "Work") });
    expect(linked.path).toBe(join(root, "home", "Work"));
    expect(linked.parent).toBe(join(root, "home"));
    expect(linked.entries).toEqual([{ name: "app", path: join(root, "home", "Work", "app") }]);
    const made = await client.request("fs.mkdir", { parent: join(root, "home", "Work"), name: "new" });
    expect(made.path).toBe(join(root, "home", "Work", "new"));
    expect((await stat(join(root, "data", "Work", "new"))).isDirectory()).toBe(true);
  });

  it("says plainly why a folder can't be made", async () => {
    const { root, client } = await setup(() => ({}));
    await expect(client.request("fs.mkdir", { parent: root, name: "x".repeat(300) })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "that folder name is too long",
    });
  });

  it("starts a restricted server at its projects and never climbs above them", async () => {
    const { root, client } = await setup((dir) => ({ projects: () => [{ name: "proj", path: join(dir, "proj") }] }));
    await mkdir(join(root, "proj", "src"), { recursive: true });
    await mkdir(join(root, "outside"));
    const top = await client.request("fs.list", {});
    expect(top).toMatchObject({ path: null, parent: null, restricted: true });
    expect(top.entries).toEqual([{ name: "proj", path: join(root, "proj") }]);
    expect(top.home).toBeUndefined();
    const project = await client.request("fs.list", { path: join(root, "proj") });
    expect(project.parent).toBeNull();
    const nested = await client.request("fs.list", { path: join(root, "proj", "src") });
    expect(nested.parent).toBe(join(root, "proj"));
    expect(nested.root).toBe(join(root, "proj"));
    await expect(client.request("fs.list", { path: root })).rejects.toThrow(/outside/);
    await symlink(join(root, "outside"), join(root, "proj", "escape"));
    await expect(client.request("fs.list", { path: join(root, "proj", "escape") })).rejects.toThrow(/outside/);
  });

  it("creates folders inside allowed directories only", async () => {
    const { root, client } = await setup((dir) => ({ projects: () => [{ name: "proj", path: join(dir, "proj") }] }));
    await mkdir(join(root, "proj"));
    const { path } = await client.request("fs.mkdir", { parent: join(root, "proj"), name: "new thing" });
    expect(path).toBe(join(root, "proj", "new thing"));
    expect((await stat(path)).isDirectory()).toBe(true);
    await expect(client.request("fs.mkdir", { parent: join(root, "proj"), name: "new thing" })).rejects.toThrow(/exists/);
    await expect(client.request("fs.mkdir", { parent: join(root, "proj"), name: "../x" })).rejects.toThrow(/slashes/);
    await expect(client.request("fs.mkdir", { parent: join(root, "proj"), name: ".." })).rejects.toThrow(/slashes/);
    await expect(client.request("fs.mkdir", { parent: root, name: "x" })).rejects.toThrow(/outside/);
  });
});

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

describe("fs.repo", () => {
  it("names a repository by its first commit and its remotes, wherever it is cloned", async () => {
    const { root, client } = await setup(() => ({}));
    const app = join(root, "app");
    await mkdir(join(app, "src"), { recursive: true });
    gitIn(app, "init", "-q");
    gitIn(app, "commit", "-q", "--allow-empty", "-m", "first");
    gitIn(app, "remote", "add", "origin", "git@github.com:Owner/App.git");
    gitIn(app, "remote", "add", "mirror", "/srv/git/app.git");
    const first = gitIn(app, "rev-list", "--max-parents=0", "HEAD");
    await mkdir(join(root, "plain"));
    const { repos } = await client.request("fs.repo", { paths: [app, join(app, "src"), join(root, "plain"), join(root, "gone")] });
    expect(repos).toEqual([
      { roots: [first], remotes: ["github.com/owner/app"] },
      { roots: [first], remotes: ["github.com/owner/app"] },
      null,
      null,
    ]);
  });

  it("answers null outside a restricted server's projects", async () => {
    const { root, client } = await setup((dir) => ({ projects: () => [{ name: "proj", path: join(dir, "proj") }] }));
    await mkdir(join(root, "proj"));
    await mkdir(join(root, "outside"));
    gitIn(join(root, "outside"), "init", "-q");
    gitIn(join(root, "proj"), "init", "-q");
    const { repos } = await client.request("fs.repo", { paths: [join(root, "proj"), join(root, "outside")] });
    expect(repos).toEqual([{ roots: [], remotes: [] }, null]);
    await expect(client.request("fs.repo", { paths: "x" as unknown as string[] })).rejects.toThrow(/list of strings/);
  });
});

describe("normalizeRemote", () => {
  it("writes every clone's URL for one repository the same way", () => {
    for (const url of [
      "git@github.com:owner/repo.git",
      "https://github.com/owner/repo",
      "https://user:token@GitHub.com/owner/repo.git/",
      "ssh://git@github.com:22/owner/repo.git",
      "git+ssh://git@github.com/owner/repo",
    ]) {
      expect(normalizeRemote(url)).toBe("github.com/owner/repo");
    }
  });

  it("leaves out paths on the machine itself", () => {
    expect(normalizeRemote("/srv/git/repo.git")).toBeUndefined();
    expect(normalizeRemote("../repo")).toBeUndefined();
    expect(normalizeRemote("file:///srv/git/repo.git")).toBeUndefined();
    expect(normalizeRemote("C:\\repos\\app")).toBeUndefined();
  });
});
