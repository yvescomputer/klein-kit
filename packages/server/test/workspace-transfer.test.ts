import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, realpath, stat, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WS from "ws";
import { connect, type KleinClient } from "@klein-kit/client";
import { copyWorkspace, MachineHost, receiveChanges, startServer, type KleinServer, type WorkspaceChannel } from "../src/index.js";
import { removeTestDirectory } from "./cleanup.js";

/** Cuts the next record of a worktree short, as a full disk would. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const write = (async (path, data, options) => {
    if (!disk.full || !String(path).endsWith(".json")) return fs.writeFile(path, data, options);
    await fs.writeFile(path, String(data).slice(0, -1), options);
    throw new Error("No space left");
  }) as typeof fs.writeFile;
  return { ...fs, writeFile: write };
});

let base: string;
let repo: string;
let source: string;
let target: string;
let local: MachineHost;
let server: KleinServer;
let remote: KleinClient;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@example.org", "-c", "user.name=A", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const read = (cwd: string, path: string) => readFile(join(cwd, path), "utf8");
let restrict = true;
let enabled = true;
async function start() {
  server = await startServer({
    port: 0, machine: { allowCompute: () => enabled, directory: join(base, "state") },
    ...(restrict && { projects: () => [{ path: target, name: "nested" }] }),
  });
  remote = await connect(server.url, { token: server.token, webSocket: (url, init) => new WS(url, init.protocols, init) });
}
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "klein-sync-"));
  repo = join(base, "repo");
  source = join(repo, "nested");
  target = join(base, "clone", "nested");
  await mkdir(source, { recursive: true });
  git(repo, "init", "-q");
  for (const name of ["changed", "staged", "deleted", "untouched", ".env", ".npmrc"]) await writeFile(join(source, name), name);
  await writeFile(join(source, ".gitignore"), ".env.local\nignored\n");
  await writeFile(join(repo, "sibling"), "outside");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "start");
  git(base, "clone", "-q", repo, "clone");
  await writeFile(join(source, "changed"), "new content");
  await writeFile(join(source, "staged"), "staging");
  git(source, "add", "staged");
  await writeFile(join(source, "staged"), "more changes");
  await writeFile(join(source, "untracked"), "new");
  await writeFile(join(source, ".env.local"), "private");
  await writeFile(join(source, "ignored"), "secret");
  await unlink(join(source, "deleted"));
  local = new MachineHost({ allowCompute: () => true, directory: join(base, "local") }, () => 0);
  restrict = true;
  enabled = true;
  await start();
});
afterEach(async () => {
  await remote.close();
  await server.close();
  await removeTestDirectory(base);
});

// Each integration scenario launches Git repeatedly across two independent
// repositories. Hosted Windows workers can take over 15s for one round trip.
const transferTimeout = process.platform === "win32" ? 30_000 : 20_000;

it("reports the project tree and counts only changes in that folder across HEAD states", async () => {
  const info = (cwd: string) => local.workspaces.request("workspace.info", { cwd });
  const head = git(repo, "rev-parse", "HEAD");
  const branch = git(repo, "symbolic-ref", "--short", "HEAD");
  await writeFile(join(repo, "sibling"), "changed elsewhere");
  expect(await info(source)).toEqual({ head, branch, tree: git(repo, "rev-parse", "HEAD:nested"), dirty: 4 });
  expect(await info(repo)).toEqual({ head, branch, tree: git(repo, "rev-parse", "HEAD^{tree}"), dirty: 5 });
  git(repo, "checkout", "--detach", "-q");
  expect(await info(source)).toEqual({ head, tree: git(repo, "rev-parse", "HEAD:nested"), dirty: 4 });

  const fresh = join(base, "fresh");
  git(base, "init", "-q", "-b", "first", fresh);
  await writeFile(join(fresh, "# branch.oid file"), "new");
  expect(await info(fresh)).toEqual({ branch: "first", dirty: 1 });
}, transferTimeout);

it("sends a scoped dirty tree, includes approved extras separately and round trips a binary patch and undo without disturbing staging", async () => {
  const before = git(source, "diff", "--cached");
  const { workspace, omitted } = await copyWorkspace(local.workspaces, remote, source, target, [".env.local"]);
  expect(omitted).toBe(2);
  const { cwd, id } = workspace;
  expect(await read(cwd, "changed")).toBe("new content");
  expect(await read(cwd, "staged")).toBe("more changes");
  expect(await read(cwd, "untracked")).toBe("new");
  expect(await read(cwd, ".env.local")).toBe("private");
  for (const name of ["sibling", "deleted", ".env", ".npmrc", "ignored"]) await expect(read(cwd, name)).rejects.toThrow("ENOENT");
  expect(git(cwd, "status", "--porcelain")).toBe("");
  expect(await remote.request("workspace.list", {})).toEqual([workspace]);
  await writeFile(join(cwd, "changed"), "from remote");
  await unlink(join(cwd, "untracked"));
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "remote commit");
  const binary = randomBytes(1_400_000);
  await writeFile(join(cwd, "blob"), binary);
  const view = await remote.request("workspace.review", { id });
  expect(view.commits?.[0]).toContain("remote commit");
  expect(view.files).toEqual(["blob", "changed", "untracked"]);
  const { from, to, conflicts } = await receiveChanges(remote, local.workspaces, workspace, source);
  expect(conflicts).toEqual([]);
  expect(await read(source, "changed")).toBe("new content");
  const apply = (from: string, to: string) => local.workspaces.request("workspace.apply", { cwd: source, from, to });
  await apply(from, to);
  expect(await read(source, "changed")).toBe("from remote");
  expect(await readFile(join(source, "blob"))).toEqual(binary);
  expect(git(source, "diff", "--cached")).toBe(before);
  await apply(to, from);
  expect(await read(source, "changed")).toBe("new content");
  expect(await read(source, "untracked")).toBe("new");
  expect(git(source, "diff", "--cached")).toBe(before);
  expect(await read(target, "changed")).toBe("changed");
  await remote.request("workspace.discard", { id });
  expect(await remote.request("workspace.list", {})).toEqual([]);
}, transferTimeout);

it("rejects stale changes on touched files, preserving unrelated edits and protecting policy roots", async () => {
  await expect(copyWorkspace(local.workspaces, remote, source)).rejects.toThrow("existing project");
  await expect(remote.request("workspace.info", { cwd: repo })).rejects.toThrow("outside");
  const { workspace } = await copyWorkspace(local.workspaces, remote, source, target);
  await writeFile(join(workspace.cwd, "changed"), "updated");
  const { from, to } = await receiveChanges(remote, local.workspaces, workspace, source);
  await writeFile(join(source, "changed"), "local");
  await writeFile(join(source, "untouched"), "other");
  const apply = () => local.workspaces.request("workspace.apply", { cwd: source, from, to });
  expect((await apply()).conflicts).toEqual(["changed"]);
  expect(await read(source, "changed")).toBe("local");
  await writeFile(join(source, "changed"), "new content");
  expect((await apply()).conflicts).toEqual([]);
  expect(await read(source, "untouched")).toBe("other");
  await expect(remote.request("workspace.discard", { id: "../repo" })).rejects.toThrow("Invalid workspace");
}, transferTimeout);

it("excludes private file content before staging, even for a modified tracked secret", async () => {
  const secret = "private-content-" + randomBytes(16).toString("hex");
  await writeFile(join(source, ".env"), secret);
  const hash = git(source, "hash-object", ".env");
  await copyWorkspace(local.workspaces, remote, source, target);
  expect(() => git(source, "cat-file", "-e", hash)).toThrow();
}, transferTimeout);

it("provisions a project without a clone, supports restart and won't transfer ignored files by default", async () => {
  await remote.close();
  await server.close();
  restrict = false;
  await start();
  const { workspace } = await copyWorkspace(local.workspaces, remote, source);
  await expect(read(workspace.cwd, ".env.local")).rejects.toThrow("ENOENT");
  expect(await read(workspace.cwd, "staged")).toBe("more changes");
  await remote.close();
  await server.close();
  await start();
  expect(await remote.request("workspace.list", {})).toEqual([workspace]);
  const localAgain = await copyWorkspace(remote, local.workspaces, workspace.cwd);
  expect(await read(localAgain.workspace.cwd, "untracked")).toBe("new");
}, transferTimeout);
it("round trips a plain folder without adding a Git repository or copying caches", async () => {
  const plain = join(base, "plain");
  await mkdir(join(plain, "node_modules"), { recursive: true });
  await writeFile(join(plain, "node_modules", "dependency"), "skip");
  await writeFile(join(plain, "doc.txt"), "old");
  await writeFile(join(plain, ".env"), "hidden");
  await writeFile(join(plain, ".gitignore"), "ignored\n");
  await writeFile(join(plain, "ignored"), "unshared");
  const { workspace } = await copyWorkspace(local.workspaces, remote, plain, target);
  expect(await read(workspace.cwd, "doc.txt")).toEqual("old");
  for (const name of ["ignored", "node_modules/dependency", ".env"]) await expect(read(workspace.cwd, name)).rejects.toThrow();
  await writeFile(join(workspace.cwd, "doc.txt"), "returned");
  const { from, to } = await receiveChanges(remote, local.workspaces, workspace, plain);
  await local.workspaces.request("workspace.apply", { cwd: plain, from, to });
  expect(await read(plain, "doc.txt")).toBe("returned");
  await local.workspaces.request("workspace.apply", { cwd: plain, from: to, to: from });
  expect(await read(plain, "doc.txt")).toBe("old");
  await expect(read(plain, ".git/HEAD")).rejects.toThrow("ENOENT");
}, transferTimeout);
it("reuses an earlier immutable tree without copying edits or depending on that checkout", async () => {
  await remote.close();
  await server.close();
  restrict = false;
  await start();
  const binary = randomBytes(1_000_000);
  await writeFile(join(source, "data.bin"), binary);
  const first = await copyWorkspace(local.workspaces, remote, source);
  expect(first.bytes).toBeGreaterThan(900000);
  await writeFile(join(first.workspace.cwd, "private-draft"), "first task only");
  git(first.workspace.cwd, "add", ".");
  git(first.workspace.cwd, "commit", "-qm", "other task");
  const repeat = await copyWorkspace(local.workspaces, remote, source, undefined, [], first.workspace);
  expect(repeat.bytes).toBe(0);
  expect(await remote.request("workspace.list", {})).toHaveLength(2);
  expect(await remote.request("workspace.list", { id: first.workspace.id })).toEqual([first.workspace]);
  await expect(remote.request("workspace.list", { id: "../outside" })).rejects.toThrow("Invalid workspace");
  await expect(read(repeat.workspace.cwd, "private-draft")).rejects.toThrow("ENOENT");
  await writeFile(join(source, "changed"), "third task");
  const next = await copyWorkspace(local.workspaces, remote, source, undefined, [], first.workspace);
  expect(next.bytes).toBeGreaterThan(0);
  expect(next.bytes).toBeLessThan(4096);
  await remote.request("workspace.discard", { id: first.workspace.id });
  expect(await read(next.workspace.cwd, "changed")).toBe("third task");
  expect((await readFile(join(next.workspace.cwd, "data.bin"))).equals(binary)).toBe(true);
  git(next.workspace.cwd, "fsck", "--no-dangling");
  expect(await remote.request("workspace.list", { id: first.workspace.id })).toEqual([]);
  const fallback = await copyWorkspace(local.workspaces, remote, source, undefined, [], first.workspace);
  expect(fallback.bytes).toBeGreaterThan(900000);
}, transferTimeout);

it("identifies received copies for the desktop and refuses new sessions after compute is turned off", async () => {
  const { workspace } = await copyWorkspace(local.workspaces, remote, source, target);
  expect(await server.machine.workspaces.locate(target)).toBeUndefined();
  expect(await server.machine.workspaces.locate(workspace.cwd)).toEqual({ ...workspace, project: await realpath(target) });
  enabled = false;
  await expect(server.machine.workspaces.locate(workspace.cwd)).rejects.toThrow("full-auto");
  await expect(remote.request("session.create", { provider: "pi", options: { cwd: workspace.cwd } })).rejects.toThrow(/compute/);
}, transferTimeout);

it("handles the last file being removed from a nested project", async () => {
  const nested = join(repo, "last-file");
  await mkdir(nested);
  await writeFile(join(nested, "only"), "hello");
  git(nested, "add", "only");
  await unlink(join(nested, "only"));
  const { workspace } = await copyWorkspace(local.workspaces, remote, nested, target);
  expect(git(workspace.cwd, "ls-files")).toBe("");
}, transferTimeout);

it("makes each copy a worktree of one private store and leaves the user's own repository alone", async () => {
  const before = [git(target, "worktree", "list"), git(target, "branch", "--all"), git(target, "count-objects", "-v")];
  const [first, second] = await Promise.all([
    copyWorkspace(local.workspaces, remote, source, target), copyWorkspace(local.workspaces, remote, source, target),
  ]);
  const common = (cwd: string) => realpath(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  expect(await common(first.workspace.cwd)).toBe(await common(second.workspace.cwd));
  expect(await common(first.workspace.cwd)).toContain(join("state", "workspaces", ".stores"));
  expect((await stat(join(first.workspace.cwd, ".git"))).isFile()).toBe(true);
  expect([git(target, "worktree", "list"), git(target, "branch", "--all"), git(target, "count-objects", "-v")]).toEqual(before);
  // The store holds the snapshot only, never the project's history.
  expect(git(first.workspace.cwd, "log", "--format=%an %s", first.workspace.branch)).toMatch(/^Klein Workspace from [0-9a-f]{40}$/);
  await writeFile(join(first.workspace.cwd, "mine"), "one");
  expect(git(second.workspace.cwd, "status", "--porcelain")).toBe("");
  const store = await common(first.workspace.cwd);
  await remote.request("workspace.discard", { id: first.workspace.id });
  expect(await read(second.workspace.cwd, "changed")).toBe("new content");
  expect(git(second.workspace.cwd, "worktree", "list")).not.toContain(first.workspace.id);
  expect(git(second.workspace.cwd, "branch", "--list", first.workspace.branch)).toBe("");
  await remote.request("workspace.discard", { id: second.workspace.id });
  await expect(stat(store)).rejects.toThrow("ENOENT");
}, transferTimeout);

it("leaves nothing behind when a copy fails, and keeps a store that another copy uses", async () => {
  await remote.close();
  await server.close();
  restrict = false;
  await start();
  const root = join(base, "state", "workspaces");
  const stores = () => readdir(join(root, ".stores"));
  // The project has arrived in the store by the time this file is refused.
  const refused: WorkspaceChannel = {
    request: (op, params) => remote.request(op, op === "workspace.checkout"
      ? { ...params, snapshot: { ...(params as { snapshot: object }).snapshot, extras: [{ path: "../out", data: "" }] } } as typeof params : params),
  };
  const fail = async (project?: string) => {
    await expect(copyWorkspace(local.workspaces, refused, source, project)).rejects.toThrow("relative file name");
    disk.full = true;
    try {
      await expect(copyWorkspace(local.workspaces, remote, source, project)).rejects.toThrow();
    } finally { disk.full = false; }
  };
  await fail();
  await fail(target);
  expect(await readdir(root)).toEqual([".stores"]);
  expect(await stores()).toEqual([]);

  const { workspace } = await copyWorkspace(local.workspaces, remote, source, target);
  const kept = await stores();
  expect(kept).toHaveLength(1);
  await fail(target);
  expect(await stores()).toEqual(kept);
  expect(await remote.request("workspace.list", {})).toEqual([workspace]);
  expect((await remote.request("workspace.review", { id: workspace.id })).files).toEqual([]);
}, transferTimeout);

it("works where Git may not discover bare repositories", async () => {
  await writeFile(join(base, "gitconfig"), "[safe]\n\tbareRepository = explicit\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(base, "gitconfig"));
  try {
    const { workspace } = await copyWorkspace(local.workspaces, remote, source, target);
    expect(await read(workspace.cwd, "changed")).toBe("new content");
    await remote.request("workspace.discard", { id: workspace.id });
  } finally { vi.unstubAllEnvs(); }
}, transferTimeout);

it("puts approved files into a worktree that exists, without letting them come back", async () => {
  const { workspace } = await copyWorkspace(local.workspaces, remote, source, target);
  await writeFile(join(workspace.cwd, ".npmrc"), "the agent's own");
  const files = await local.workspaces.pick(source, [".env", ".npmrc", ".env.local"]);
  expect((await remote.request("workspace.add", { id: workspace.id, files })).added.sort()).toEqual([".env", ".env.local"]);
  expect(await read(workspace.cwd, ".env")).toBe(".env");
  expect(await read(workspace.cwd, ".npmrc")).toBe("the agent's own");
  expect(git(workspace.cwd, "status", "--porcelain")).toBe("");
  expect((await remote.request("workspace.review", { id: workspace.id })).files).toEqual([]);
  await expect(remote.request("workspace.add", { id: workspace.id, files: [{ path: "../out", data: "" }] })).rejects.toThrow("relative file name");
  await expect(local.workspaces.pick(source, ["../sibling"])).rejects.toThrow("relative file name");
}, transferTimeout);

it("keeps copies from an earlier version usable: review, reuse and discard", async () => {
  const id = "0a0a0a0a-1b1b-4c4c-8d8d-0e0e0e0e0e0e";
  await mkdir(join(base, "state", "workspaces", id), { recursive: true });
  const root = await realpath(join(base, "state", "workspaces"));
  const cwd = join(root, id);
  // The tree to copy, in a repository of its own as version 1.1 made it.
  const { tree, transfer } = await local.workspaces.request("workspace.capture", { cwd: source });
  await local.workspaces.request("workspace.drop", { transfer: transfer! });
  git(cwd, "init", "-q", "-b", "klein/0a0a0a0a");
  for (const name of ["changed", "staged", "untouched", "untracked", ".gitignore"]) await writeFile(join(cwd, name), await read(source, name));
  git(cwd, "add", "-A");
  expect(git(cwd, "write-tree")).toBe(tree);
  git(cwd, "commit", "-qm", "Workspace snapshot");
  const old = { id, cwd, branch: "klein/0a0a0a0a", base: git(cwd, "rev-parse", "HEAD"), tree, createdAt: 1, project: await realpath(target) };
  await writeFile(join(root, id + ".json"), JSON.stringify(old));
  await writeFile(join(cwd, "changed"), "work from before");
  expect((await remote.request("workspace.review", { id })).files).toEqual(["changed"]);
  const next = await copyWorkspace(local.workspaces, remote, source, await realpath(target), [], old);
  expect(next.bytes).toBe(0);
  expect(await read(next.workspace.cwd, "changed")).toBe("new content");
  await remote.request("workspace.discard", { id });
  await expect(stat(cwd)).rejects.toThrow("ENOENT");
  expect(await read(next.workspace.cwd, "untouched")).toBe("untouched");
}, transferTimeout);

it("copies what a snapshot left out between two folders of one computer", { timeout: transferTimeout }, async () => {
  await mkdir(join(target, "keys"));
  await writeFile(join(target, "keys", "dev"), "key");
  await writeFile(join(target, ".env.local"), "there");
  await writeFile(join(repo, "..", "clone", ".git", "info", "exclude"), "keys/\n");
  const { workspace } = await copyWorkspace(remote, remote, target, target);
  expect(await stat(join(workspace.cwd, ".env")).catch(() => undefined)).toBeUndefined();
  const result = await remote.request("workspace.copy", { id: workspace.id, cwd: target, patterns: [".env*", "keys/"] });
  expect(result.copied.sort()).toEqual([".env", ".env.local", ".npmrc", "keys"]);
  expect(result.failed).toEqual([]);
  expect(await read(workspace.cwd, ".env.local")).toBe("there");
  expect(await read(workspace.cwd, "keys/dev")).toBe("key");
  // Neither the chat's commits nor its changes include them.
  expect((await remote.request("workspace.review", { id: workspace.id })).files).toEqual([]);
  expect(git(workspace.cwd, "status", "--porcelain")).toBe("");
  await expect(remote.request("workspace.copy", { id: workspace.id, cwd: repo, patterns: [] })).rejects.toThrow();
});

it("copies them for a plain folder too", async () => {
  const plain = join(base, "plain");
  await mkdir(plain);
  await writeFile(join(plain, "a.txt"), "a");
  await writeFile(join(plain, ".env"), "KEY=1");
  const { workspace, omitted } = await copyWorkspace(local.workspaces, local.workspaces, plain, plain);
  expect(omitted).toBe(1);
  expect(await local.workspaces.leftOut(plain, [".env*"])).toMatchObject({ ignored: [], secrets: [".env"] });
  expect((await local.workspaces.request("workspace.copy", { id: workspace.id, cwd: plain, patterns: [".env*"] })).copied).toEqual([".env"]);
  expect(await read(workspace.cwd, ".env")).toBe("KEY=1");
});
