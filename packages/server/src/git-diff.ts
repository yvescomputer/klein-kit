import { stat } from "node:fs/promises";
import { join } from "node:path";
import { commands } from "./command-thread.js";

/** The tree a session's diff is taken against: its folder as it was when the session started. */
export interface DiffBase {
  /** A commit holding the working tree at that moment (HEAD when it was clean). */
  commit: string;
  /** Untracked files back then, relative to the repo root; new ones since are the agent's. */
  untracked: Set<string>;
  takenAt: number;
}

export interface WorktreeDiff {
  root: string;
  against: "session_start" | "head";
  files: Array<{ status: string; path: string }>;
  stat: string;
  diff?: string;
  truncated?: boolean;
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_TIMEOUT_MS = 20_000;
/** New untracked files shown in full, and the largest one shown. */
const MAX_NEW_FILES = 40;
const MAX_NEW_FILE_BYTES = 512 * 1024;

class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | undefined,
    readonly stdout: string,
  ) {
    super(message);
  }
}

function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    commands.exec(
      "git",
      ["-c", "core.quotepath=off", "-c", "color.ui=false", ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        // Never take the index lock an agent's own git commands may need.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const code = typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : undefined;
        reject(new GitError(stderr.trim() || error.message, code, stdout));
      },
    );
  });
}

async function repoRoot(cwd: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ["rev-parse", "--show-toplevel"], 5000)).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function headOrEmpty(root: string): Promise<string> {
  try {
    return (await git(root, ["rev-parse", "--verify", "-q", "HEAD"], 5000)).trim() || EMPTY_TREE;
  } catch {
    return EMPTY_TREE; // A repo with no commits yet.
  }
}

async function untrackedFiles(root: string): Promise<string[]> {
  const out = await git(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  return out.split("\0").filter((entry) => entry !== "");
}

/**
 * Remember the folder as it is now, without touching it: `git stash create`
 * writes a commit of the working tree (nothing in refs, the index or the
 * files changes). Undefined outside a git repo or when git fails.
 */
export async function snapshotWorktree(cwd: string): Promise<DiffBase | undefined> {
  const root = await repoRoot(cwd);
  if (root === undefined) return undefined;
  try {
    const [stash, head, untracked] = await Promise.all([
      git(root, ["stash", "create"], 10_000).then((out) => out.trim()),
      headOrEmpty(root),
      untrackedFiles(root),
    ]);
    const commit = stash || head;
    return { commit, untracked: new Set(untracked), takenAt: Date.now() };
  } catch {
    return undefined;
  }
}

/**
 * What changed in the session's repo since `base` (or since HEAD without
 * one): tracked changes from git diff, plus files that became untracked
 * since, shown as new. `path` narrows it to a file or folder.
 */
export async function worktreeDiff(
  cwd: string,
  base: DiffBase | undefined,
  options: { statOnly?: boolean; path?: string; maxChars: number },
): Promise<WorktreeDiff> {
  const root = await repoRoot(cwd);
  if (root === undefined) {
    throw new Error(`${cwd} is not inside a git repository, so there is no diff; get_session's files_changed lists what the agent edited`);
  }
  const against = base?.commit ?? (await headOrEmpty(root));
  const spec = options.path !== undefined ? ["--", options.path] : [];
  const common = ["--no-ext-diff", "--no-textconv", "-M"];
  const [nameStatus, statText] = await Promise.all([
    git(root, ["diff", ...common, "--name-status", "-z", against, ...spec]),
    git(root, ["diff", ...common, "--stat=120", against, ...spec]),
  ]);
  const files: WorktreeDiff["files"] = [];
  const fields = nameStatus.split("\0").filter((field) => field !== "");
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++]!;
    // Renames and copies name the old path, then the new one.
    if (/^[RC]/.test(status)) {
      const from = fields[index++] ?? "";
      const to = fields[index++] ?? "";
      files.push({ status: status[0]!, path: `${from} -> ${to}` });
    } else {
      files.push({ status: status[0]!, path: fields[index++] ?? "" });
    }
  }

  const narrowed = options.path?.replace(/^\.\//, "").replace(/\/+$/, "");
  const added = (await untrackedFiles(root))
    .filter((file) => !(base?.untracked.has(file) ?? false))
    .filter((file) => narrowed === undefined || narrowed === "" || narrowed === "." || file === narrowed || file.startsWith(`${narrowed}/`));
  for (const file of added) files.push({ status: "A", path: file });

  let statOut = statText.trimEnd();
  if (added.length > 0) {
    const listed = added.slice(0, 200).map((file) => ` ${file} (new, untracked)`).join("\n");
    statOut = [statOut, listed, added.length > 200 ? ` … ${added.length - 200} more new files` : ""].filter(Boolean).join("\n");
  }

  const result: WorktreeDiff = {
    root,
    against: base !== undefined ? "session_start" : "head",
    files,
    stat: statOut,
  };
  if (options.statOnly) return result;

  let diff = await git(root, ["diff", ...common, against, ...spec]);
  let shownNew = 0;
  for (const file of added) {
    if (diff.length >= options.maxChars) break;
    if (shownNew >= MAX_NEW_FILES) {
      diff += `\n[… ${added.length - shownNew} more new files not shown]\n`;
      break;
    }
    const info = await stat(join(root, file)).catch(() => undefined);
    if (info === undefined || !info.isFile()) continue;
    shownNew += 1;
    if (info.size > MAX_NEW_FILE_BYTES) {
      diff += `\nnew file ${file} (${info.size} bytes, not shown)\n`;
      continue;
    }
    try {
      diff += await git(root, ["diff", "--no-ext-diff", "--no-index", "--", "/dev/null", file]);
    } catch (error) {
      // --no-index exits 1 when the files differ, which they always do here.
      if (error instanceof GitError && error.exitCode === 1) diff += error.stdout;
    }
  }
  if (diff.length > options.maxChars) {
    result.diff = `${diff.slice(0, options.maxChars)}\n\n[… ${diff.length - options.maxChars} more characters cut; narrow it with path, or use stat_only]`;
    result.truncated = true;
  } else {
    result.diff = diff;
  }
  return result;
}
