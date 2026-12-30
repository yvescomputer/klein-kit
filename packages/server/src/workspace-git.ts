import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { WorkingCopyInfo, WorkspaceFile, WorkspaceReview, WorkspaceSnapshot } from "@klein-kit/protocol";
import { OpError } from "./op-error.js";

export const MAX_PACK = 128 * 1024 * 1024;
const MAX_PATCH = 1024 * 1024;
const MAX_EXTRAS = 2 * 1024 * 1024;
const plainFolder = new AsyncLocalStorage<{ root: string; gitDir: string }>();
const IDENTITY = {
  GIT_AUTHOR_NAME: "Klein", GIT_AUTHOR_EMAIL: "exchange@klein.invalid",
  GIT_COMMITTER_NAME: "Klein", GIT_COMMITTER_EMAIL: "exchange@klein.invalid",
};
const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--no-relative",
  "--src-prefix=a/", "--dst-prefix=b/"];

export function requireValid(ok: unknown, message: string): asserts ok {
  if (!ok) throw new OpError("BAD_REQUEST", message);
}

export class NestedRepositoryError extends OpError {
  constructor() {
    super("BAD_REQUEST", "Klein can’t copy a project containing a submodule or embedded repository. Run it in place or open the nested repository separately.");
  }
}

export function oid(value: unknown): asserts value is string {
  requireValid(typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value), "Invalid Git object id.");
}

export function git(cwd: string, args: string[], input?: Buffer | string, env: Record<string, string> = {}): Promise<Buffer> {
  return new Promise((accept, reject) => {
    const repo = plainFolder.getStore();
    const inherited = { ...process.env };
    for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete inherited[key];
    const child = execFile("git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
      "-c", "core.fsmonitor=false", "-c", "diff.relative=false", ...args], {
      cwd, windowsHide: true, encoding: "buffer", timeout: 120_000, maxBuffer: MAX_PACK,
      env: { ...inherited, ...(repo?.root === cwd && { GIT_DIR: repo.gitDir, GIT_WORK_TREE: cwd }),
        GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1", LC_ALL: "C", ...env },
    }, (error, stdout, stderr) => {
      if (!error) return accept(stdout);
      const detail = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ? "Snapshot exceeds 128 MiB. Open the same revision on both machines to transfer only changes."
        : stderr.toString().trim().slice(0, 1200) || error.message;
      reject(new OpError("BAD_REQUEST", detail));
    });
    child.stdin?.on("error", () => { /* Git may reject a patch before reading all of it. */ });
    child.stdin?.end(input);
  });
}

async function line(cwd: string, args: string[]) {
  return (await git(cwd, args)).toString().replace(/\r?\n$/, "");
}

async function projectRoot(cwd: string): Promise<string> {
  // A plain folder is always its own root. Keep its exact canonical spelling
  // so Git for Windows' forward slashes don't detach the private GIT_DIR.
  return plainFolder.getStore()?.root === cwd ? cwd : line(cwd, ["rev-parse", "--show-toplevel"]);
}

/** A plain project gets a private object store outside its files. Never init a
 * user folder or bypass Git ownership, permissions or damaged-repository checks. */
export async function withProject<T>(root: string, storage: string, work: () => Promise<T>) {
  try {
    requireValid(await line(root, ["rev-parse", "--is-inside-work-tree"]) === "true", "Choose a working directory.");
    return work();
  } catch (error) {
    if (!(error instanceof OpError) || !error.message.includes("not a git repository")) throw error;
  }
  requireValid(root !== dirname(root) && root !== homedir() && storage !== root && !storage.startsWith(root + sep),
    "Select a project folder outside Klein's storage.");
  for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
    const present = await stat(join(dir, ".git")).then(() => true, (err) => {
      if (err.code === "ENOENT") return false;
      throw err;
    });
    requireValid(!present, "This Git working directory is unavailable.");
  }
  const gitDir = join(storage, ".sources", createHash("sha256").update(root).digest("hex"));
  const ready = await stat(join(gitDir, "info", "exclude")).then(() => true, () => false);
  if (!ready) {
    await mkdir(gitDir, { recursive: true, mode: 0o700 });
    await git(root, ["init", "--quiet", "--bare", "--template=", gitDir]);
    await mkdir(join(gitDir, "info"), { recursive: true, mode: 0o700 });
    await writeFile(join(gitDir, "info", "exclude"),
      "node_modules/\n.venv/\n__pycache__/\n.cache/\n.DS_Store\n.next/\n.gradle/\n.svn/\n.hg/\n", { mode: 0o600 });
  }
  return plainFolder.run({ root, gitDir }, work);
}

function names(data: Buffer) {
  const text = data.toString();
  requireValid(Buffer.from(text).equals(data), "Workspace synchronization requires UTF-8 file names.");
  return text.split("\0").filter(Boolean);
}

export function safePath(name: string) {
  requireValid(typeof name === "string" && name && !isAbsolute(name) && name.length < 4096 &&
    !/[\x00-\x1f:\\]/.test(name) && name.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"),
    "Expected a relative file name inside this project.");
}

/** Filter both tracked and untracked paths. Never request or transmit project history. */
export function privateFile(name: string) {
  return name.split("/").some((part) =>
    /^(?:\.env(?:$|\.)|\.ssh$|\.aws$|\.gnupg$|\.secrets?$|\.netrc$|\.authinfo$|\.npmrc$|\.pypirc$|\.git-credentials$|\.yarnrc\.yml$|\.docker$|credentials(?:\.json)?$|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$))|\.(?:pem|key|pfx|p12|jks|keystore)$/i.test(part));
}

export async function workingCopy(cwd: string): Promise<WorkingCopyInfo> {
  // One status snapshot supplies both HEAD and the path-scoped change count.
  // Skip upstream divergence walks, especially when inspecting many projects.
  const records = names(await git(cwd, ["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--no-renames", "-z", "--", "."]));
  let head: string | undefined;
  let branch: string | undefined;
  let dirty = 0;
  for (const record of records) {
    if (!record.startsWith("# ")) dirty++;
    else if (record.startsWith("# branch.oid ")) {
      const value = record.slice("# branch.oid ".length);
      if (value !== "(initial)") head = value;
    } else if (record.startsWith("# branch.head ")) {
      const value = record.slice("# branch.head ".length);
      if (value !== "(detached)") branch = value;
    }
  }
  // Resolve against the exact sampled commit, relative to the project folder.
  const tree = head ? await line(cwd, ["rev-parse", "--verify", head + ":./"]).catch(() => undefined) : undefined;
  return { ...(head && { head }), ...(tree && { tree }), ...(branch && { branch }), dirty };
}

/** Scope the tree to the selected directory even if it is nested in a monorepo. */
export async function workingTree(cwd: string, exclude: readonly string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "klein-export-"));
  try {
    const [prefix, index] = await Promise.all([
      line(cwd, ["rev-parse", "--show-prefix"]), line(cwd, ["rev-parse", "--git-path", "index"]),
    ]);
    const file = join(dir, "index");
    const env = { GIT_INDEX_FILE: file };
    await copyFile(resolve(cwd, index), file).catch((error) => { if (error.code !== "ENOENT") throw error; });
    const denied = new Set(exclude);
    // Omit these before staging. Even a temporary index would otherwise
    // leave loose credential blobs in the user's own object database.
    const entries = names(await git(cwd, ["ls-files", "-t", "--stage", "--cached", "--others",
      "--exclude-standard", "-z", "--", "."], undefined, env));
    const omit = new Set<string>();
    for (const entry of entries) {
      // With -t, untracked names start with "? " and index entries carry mode, oid and stage.
      const untracked = entry.startsWith("? ");
      const name = entry.slice(untracked ? 2 : entry.indexOf("\t") + 1);
      // Avoid staging a large project just to discover it cannot be copied.
      if (untracked && name.endsWith("/")) throw new NestedRepositoryError();
      if (privateFile(name) || denied.has(name)) {
        omit.add(name);
        continue;
      }
      // A deleted gitlink or one replaced by a file can still be staged normally.
      if (!untracked && entry.startsWith("160000 ", 2)) {
        const current = await lstat(join(cwd, name)).catch(() => undefined);
        if (current?.isDirectory()) throw new NestedRepositoryError();
      }
    }
    if (omit.size) {
      for (const name of omit) safePath(name);
      const specs = [".", ...Array.from(omit, (name) => ":(exclude,literal)" + name)];
      await git(cwd, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], specs.join("\0") + "\0",
        { ...env, GIT_LITERAL_PATHSPECS: "0" });
    } else await git(cwd, ["add", "-A", "--", "."], undefined, env);
    const paths = names(await git(cwd, ["ls-files", "--stage", "-z", "--", "."], undefined, env));
    const remove: string[] = [];
    for (const entry of paths) {
      const name = entry.slice(entry.indexOf("\t") + 1);
      safePath(name);
      if (privateFile(name) || denied.has(name)) remove.push(name);
      else if (entry.startsWith("160000 ")) throw new NestedRepositoryError();
    }
    if (remove.length) await git(cwd, ["update-index", "--force-remove", "-z", "--stdin"], remove.join("\0") + "\0", env);
    const tree = (await git(cwd, paths.length === remove.length ? ["mktree"] :
      ["write-tree", ...(prefix ? ["--prefix=" + prefix] : [])], undefined, env)).toString().trim();
    oid(tree);
    return { tree, omitted: new Set([...omit, ...remove]).size };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function hasTree(cwd: string, tree: string): Promise<boolean> {
  oid(tree);
  return (await line(cwd, ["cat-file", "-t", tree]).catch(() => "")) === "tree";
}

export async function pack(cwd: string, tree: string, basis?: string) {
  oid(tree);
  if (basis) oid(basis);
  if (basis === tree) return Buffer.alloc(0);
  // Exclude complete objects reachable from the peer's tree. No --thin or
  // deltas against secrets/history that the peer doesn't already have.
  return git(cwd, ["pack-objects", "--threads=2", "--stdout", "--revs", "--no-reuse-delta"], tree + "\n" + (basis ? "^" + basis + "\n" : ""));
}

export async function unpack(cwd: string, data: Buffer, tree: string) {
  oid(tree);
  // index-pack resolves existing objects relative to the repository root on some Git versions.
  if (data.length) await git(await projectRoot(cwd), ["index-pack", "--stdin", "--strict"], data);
  requireValid(await hasTree(cwd, tree), "Missing snapshot objects. Refresh and try the transfer again.");
}

/**
 * Klein's own Git store for one project, bare and in its private folder. Every
 * worktree of the project shares it, so an object arrives and is written once.
 * GIT_DIR is set each time: Git may be told not to discover bare repositories.
 */
function inStore(store: string, args: string[], input?: Buffer | string, env: Record<string, string> = {}) {
  return git(store, args, input, { ...env, GIT_DIR: store });
}

export async function openStore(store: string, tree: string) {
  oid(tree);
  if (await stat(join(store, "HEAD")).then(() => true, () => false)) return;
  await mkdir(store, { recursive: true, mode: 0o700 });
  await inStore(store, ["init", "-q", "--bare", "--template=", "--object-format=" + (tree.length === 40 ? "sha1" : "sha256")]);
}

async function stored(store: string, tree: string) {
  return (await inStore(store, ["cat-file", "-t", tree]).catch(() => "")).toString().trim() === "tree";
}

/** Add a worktree of `store` at `cwd`, on its own branch from the snapshot. `source` has the basis when the store does not. */
export async function addWorktree(store: string, cwd: string, snapshot: WorkspaceSnapshot, data: Buffer, branch: string,
  source?: { cwd: string; exact: boolean }) {
  const { tree, basis } = snapshot;
  oid(tree);
  if (basis) {
    oid(basis);
    if (!await stored(store, basis)) {
      requireValid(source && (source.exact || (await workingCopy(source.cwd)).tree === basis), "The destination checkout changed. Refresh before syncing.");
      // An independent pack: never the project's live files, its history, or a link to its objects.
      // It stays on this disk, so looking for smaller deltas would only cost time.
      await mkdir(join(store, "objects", "pack"), { recursive: true });
      await git(source.cwd, ["pack-objects", "-q", "--threads=2", "--window=0", "--revs", join(store, "objects", "pack", "pack")], basis + "\n");
      requireValid(await stored(store, basis), "The cached snapshot is missing. Refresh before syncing.");
    }
  }
  if (data.length) await inStore(store, ["index-pack", "--stdin", "--strict"], data);
  requireValid(await stored(store, tree), "Missing snapshot objects. Refresh and try the transfer again.");
  const message = snapshot.head ? "Workspace from " + snapshot.head : "Workspace snapshot";
  const base = (await inStore(store, ["commit-tree", tree, "-m", message], undefined, IDENTITY)).toString().trim();
  await inStore(store, ["-c", "checkout.workers=0", "-c", "checkout.thresholdForParallelism=1000", "worktree", "add", "-q", "-b", branch, cwd, base]);
  if (snapshot.extras?.length) await writeExtras(cwd, snapshot.extras);
  return base;
}

/** Forget a worktree and its branch. Deleting the folder first also works for one Git no longer accepts. */
export async function removeWorktree(store: string, cwd: string, branch: string) {
  await rm(cwd, { recursive: true, force: true });
  await inStore(store, ["worktree", "prune", "--expire=now"]);
  await inStore(store, ["branch", "-q", "-D", branch]).catch(() => { /* Renamed or deleted by the agent. */ });
}

/** Approved files, written beside the checkout and kept out of its commits. A file that is there already stays. */
/** Keep files that came beside a snapshot out of a worktree's commits and reviews. */
export async function exclude(cwd: string, paths: readonly string[]) {
  const info = resolve(cwd, await line(cwd, ["rev-parse", "--git-path", "info/exclude"]));
  const known = new Set((await readFile(info, "utf8").catch(() => "")).split("\n"));
  const missing = paths.map((path) => "/" + path.replace(/([\\*?\[\] ])/g, "\\$1")).filter((rule) => !known.has(rule));
  if (!missing.length) return;
  await mkdir(dirname(info), { recursive: true });
  await appendFile(info, missing.join("\n") + "\n", { mode: 0o600 });
}

export async function writeExtras(cwd: string, extras: WorkspaceFile[]): Promise<string[]> {
  const root = await realpath(cwd);
  const files = extras.map((extra) => {
    safePath(extra?.path);
    requireValid(typeof extra.data === "string", "Invalid shared file.");
    return { path: extra.path, bytes: Buffer.from(extra.data, "base64") };
  });
  requireValid(files.reduce((sum, { bytes }) => sum + bytes.length, 0) <= MAX_EXTRAS, "Shared ignored files exceed 2 MiB.");
  // Ignored before they exist, so nothing can commit them in between.
  await exclude(root, files.map(({ path }) => path));
  const added: string[] = [];
  for (const { path, bytes } of files) {
    // A parent directory from the checkout may itself be a symlink.
    let ancestor = root;
    for (const part of path.split("/").slice(0, -1)) {
      ancestor = join(ancestor, part);
      await mkdir(ancestor, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
      requireValid(await realpath(ancestor) === ancestor, "Shared files cannot traverse symlinks.");
    }
    try {
      await writeFile(join(root, path), bytes, { flag: "wx", mode: 0o600 });
      added.push(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return added;
}

export async function readExtras(cwd: string, paths: string[]): Promise<WorkspaceFile[]> {
  const entries = [];
  let total = 0;
  for (const path of paths) {
    safePath(path);
    const absolute = join(cwd, path);
    requireValid(await realpath(absolute) === absolute, "Shared files cannot be symlinks.");
    const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      total += stat.size;
      requireValid(stat.isFile() && total <= MAX_EXTRAS, "Select regular files totaling at most 2 MiB.");
      const data = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(data);
      requireValid(bytesRead === stat.size, "A shared file changed during transfer.");
      entries.push({ path, data: data.toString("base64") });
    } finally { await handle.close(); }
  }
  return entries;
}

export async function review(cwd: string, from: string, to: string, baseCommit?: string, apply = false): Promise<WorkspaceReview> {
  requireValid(await hasTree(cwd, from) && await hasTree(cwd, to), "Missing workspace snapshot.");
  const files = names(await git(cwd, [...DIFF, "--name-only", "-z", from, to]));
  for (const path of files) {
    safePath(path);
    requireValid(!privateFile(path), "A sensitive path cannot be applied.");
  }
  const patch = await git(cwd, [...DIFF, "--binary", "--full-index", from, to]);
  const conflicts: string[] = [];
  if (!baseCommit && files.length) {
    const current = (await workingTree(cwd)).tree;
    const changed = new Set(names(await git(cwd, [...DIFF, "--name-only", "-z", from, current])));
    conflicts.push(...files.filter((name) => changed.has(name)));
    if (apply && !conflicts.length) {
      const root = await projectRoot(cwd);
      const dir = relative(root, cwd).split(sep).join("/");
      requireValid(dir !== ".." && !dir.startsWith("../") && !isAbsolute(dir), "Folder changed during review.");
      const args = ["apply", "--whitespace=nowarn", ...(dir ? ["--directory=" + dir] : [])];
      await git(root, [...args, "--check"], patch);
      await git(root, args, patch);
    }
  }
  const commits = baseCommit ? (await line(cwd, ["log", "--max-count=100", "--format=%h %s", baseCommit + "..HEAD"])).split("\n").filter(Boolean) : undefined;
  return { from, to, files, conflicts, patch: patch.subarray(0, MAX_PATCH).toString(), truncated: patch.length > MAX_PATCH, ...(commits && { commits }) };
}
