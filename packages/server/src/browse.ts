import { access, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { DirectoryEntry, DirectoryListing, RepoIdentity } from "@klein-kit/protocol";
import { OpError } from "./op-error.js";
import { containingRoot, projectRoots } from "./policy.js";
import { repoIdentity } from "./repo-identity.js";
import type { SessionPolicy } from "./policy.js";

/** Enough for any sane folder; a node_modules-sized one is cut, not streamed. */
const MAX_ENTRIES = 2000;

/**
 * Resolve a client-supplied directory for browsing. On a restricted server it
 * must sit inside a project root (the same rule session cwds follow); the
 * returned root is the one that contains it. `shown` is the path the client
 * should see and store: the logical one (symlinks kept) on an unrestricted
 * server, so walking into a linked folder doesn't jump to its target, and the
 * resolved one on a restricted server, whose sessions run there and whose
 * crumbs are measured from resolved roots.
 */
async function resolveDirectory(
  policy: SessionPolicy,
  path: string,
): Promise<{ resolved: string; shown: string; root: string | undefined }> {
  if (!isAbsolute(path)) throw new OpError("BAD_REQUEST", "path must be absolute");
  let resolved: string;
  try {
    resolved = await realpath(path);
  } catch {
    throw new OpError("BAD_REQUEST", `"${path}" does not exist`);
  }
  if (!(await stat(resolved)).isDirectory()) throw new OpError("BAD_REQUEST", `"${path}" is not a folder`);
  if (policy.projects === undefined) return { resolved, shown: resolve(path), root: undefined };
  const root = await containingRoot(policy, resolved);
  if (root === undefined) throw new OpError("BAD_REQUEST", `"${path}" is outside the server's projects`);
  return { resolved, shown: resolved, root };
}

async function isRepo(path: string): Promise<boolean> {
  try {
    await access(join(path, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function describe(entries: Array<{ name: string; path: string }>): Promise<DirectoryEntry[]> {
  return Promise.all(
    entries.map(async (entry) => ((await isRepo(entry.path)) ? { ...entry, repo: true } : entry)),
  );
}

export async function listDirectory(policy: SessionPolicy, path: string | undefined): Promise<DirectoryListing> {
  const restricted = policy.projects !== undefined;
  if (path === undefined && restricted) {
    const seen = new Set<string>();
    const roots = (await projectRoots(policy)).filter((root) => !seen.has(root.path) && seen.add(root.path));
    return { path: null, parent: null, restricted, entries: await describe(roots) };
  }
  const { resolved, shown, root } = await resolveDirectory(policy, path ?? homedir());
  let dirents;
  try {
    dirents = await readdir(resolved, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new OpError("BAD_REQUEST", code === "EACCES" ? `no permission to read "${resolved}"` : `cannot read "${resolved}"`);
  }
  const directories: Array<{ name: string; path: string }> = [];
  for (const dirent of dirents) {
    const full = join(shown, dirent.name);
    if (dirent.isDirectory()) directories.push({ name: dirent.name, path: full });
    else if (dirent.isSymbolicLink()) {
      // A link to a folder browses like one; broken links and links to files don't.
      const target = await stat(full).catch(() => undefined);
      if (target?.isDirectory()) directories.push({ name: dirent.name, path: full });
    }
  }
  directories.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  const truncated = directories.length > MAX_ENTRIES;
  const up = dirname(shown);
  return {
    path: shown,
    parent: up === shown || resolved === root ? null : up,
    restricted,
    ...(root !== undefined ? { root } : {}),
    ...(restricted ? {} : { home: homedir() }),
    entries: await describe(directories.slice(0, MAX_ENTRIES)),
    ...(truncated ? { truncated } : {}),
  };
}

/** Most a client asks about at once: every project it has on this server. */
export const MAX_REPO_PATHS = 200;

/** fs.repo: each folder's repository identity, null where there is none or it is off limits. */
export async function repoIdentities(policy: SessionPolicy, paths: readonly string[]): Promise<Array<RepoIdentity | null>> {
  return Promise.all(
    paths.map(async (path) => {
      const resolved = await resolveDirectory(policy, path).catch(() => undefined);
      return resolved === undefined ? null : ((await repoIdentity(resolved.resolved)) ?? null);
    }),
  );
}

export async function makeDirectory(policy: SessionPolicy, parent: string, name: string): Promise<{ path: string }> {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\\0]/.test(trimmed)) {
    throw new OpError("BAD_REQUEST", "folder names cannot be empty or contain slashes");
  }
  // Most file systems cap a name at 255 bytes; say so before echoing a huge path back.
  if (Buffer.byteLength(trimmed) > 255) throw new OpError("BAD_REQUEST", "that folder name is too long");
  const { resolved, shown } = await resolveDirectory(policy, parent);
  try {
    await mkdir(join(resolved, trimmed));
  } catch (error) {
    throw new OpError("BAD_REQUEST", mkdirFailure((error as NodeJS.ErrnoException).code, trimmed, shown));
  }
  return { path: join(shown, trimmed) };
}

/** Plain words for why a folder couldn't be made; raw errno text never reaches the client. */
function mkdirFailure(code: string | undefined, name: string, parent: string): string {
  switch (code) {
    case "EEXIST":
      return `"${name}" already exists`;
    case "EACCES":
    case "EPERM":
      return `no permission to create folders in "${parent}"`;
    case "ENAMETOOLONG":
      return "that folder name is too long";
    case "EROFS":
      return `"${parent}" is on a read-only file system`;
    case "ENOSPC":
    case "EDQUOT":
      return "the server has no space left";
    case "ENOENT":
    case "ENOTDIR":
      return `"${parent}" no longer exists`;
    default:
      return `cannot create "${name}" in "${parent}"`;
  }
}
