import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import WS from "ws";
import { connect, type KleinClient } from "@klein-kit/client";
import { copyWorkspace, MachineHost, receiveChanges, startServer, type KleinServer } from "../src/index.js";
import { removeTestDirectory } from "./cleanup.js";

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

it("keeps several chunks on their way, in order, and stops at a failure without leaving the transfer behind", async () => {
  const bytes = randomBytes(8 * 1024 * 1024);
  await writeFile(join(source, "large"), bytes);
  let waiting = 0;
  let most = 0;
  let failAt = Infinity;
  const offsets: number[] = [];
  const dropped: string[] = [];
  const far = {
    // Answers late, as a distant machine would, and handles requests as they arrive.
    request: async (op: string, params: { offset?: number; transfer?: string }) => {
      if (op === "workspace.drop") dropped.push(params.transfer!);
      if (op !== "workspace.write") return remote.request(op as "workspace.write", params as never);
      offsets.push(params.offset!);
      most = Math.max(most, ++waiting);
      try {
        if (params.offset! >= failAt) throw new Error("The link broke.");
        const answer = await remote.request("workspace.write", params as never);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return answer;
      } finally { waiting--; }
    },
  } as unknown as Parameters<typeof copyWorkspace>[1];
  const { workspace } = await copyWorkspace(local.workspaces, far, source, target);
  expect(await readFile(join(workspace.cwd, "large"))).toEqual(bytes);
  expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  expect(offsets.length).toBeGreaterThan(8);
  expect(most).toBeGreaterThan(1);
  expect(most).toBeLessThanOrEqual(8);

  offsets.length = dropped.length = 0;
  failAt = 1024 * 1024;
  await expect(copyWorkspace(local.workspaces, far, source, target)).rejects.toThrow("The link broke.");
  expect(waiting).toBe(0);
  // Those already on their way may still arrive. No new ones follow.
  expect(offsets.at(-1)).toBeLessThan(failAt + 8 * 512 * 1024);
  expect(dropped).toHaveLength(1);
}, transferTimeout);
