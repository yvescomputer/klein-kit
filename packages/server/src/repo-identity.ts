import type { RepoIdentity } from "@klein-kit/protocol";
import { commands } from "./command-thread.js";

const GIT_TIMEOUT_MS = 5000;
/** A history with more first commits than this (merged-in projects) is told apart by these already. */
const MAX_ROOTS = 8;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    commands.exec(
      "git",
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        // Never take the index lock an agent's own git commands may need.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
  });
}

/**
 * A remote's URL as every clone of it writes it: `git@github.com:o/r.git`,
 * `https://user@github.com/o/r` and `ssh://git@github.com:22/o/r.git` all
 * become `github.com/o/r`. Undefined for a path on the machine itself, which
 * names nothing another machine shares.
 */
export function normalizeRemote(url: string): string | undefined {
  let rest = url.trim();
  let host: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(rest);
  if (scheme !== null) {
    if (scheme[1]!.toLowerCase() === "file") return undefined;
    rest = scheme[2]!;
    const slash = rest.indexOf("/");
    if (slash < 0) return undefined;
    host = rest.slice(0, slash);
    rest = rest.slice(slash + 1);
  } else {
    // scp-like `[user@]host:path`; a colon after a slash is a local path's.
    const scp = /^([^/:]+):(?!\/\/)(.*)$/.exec(rest);
    // A drive letter (`C:\repo`) is a path too.
    if (scp === null || /^[a-z]$/i.test(scp[1]!)) return undefined;
    host = scp[1]!;
    rest = scp[2]!;
  }
  host = host.replace(/^.*@/, "").replace(/:\d*$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  const path = rest
    .replace(/^~[^/]*\//, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
  if (host === "" || path === "") return undefined;
  return `${host}/${path}`;
}

/** The folder's repository identity; undefined when it isn't in a repository (or git is missing). */
export async function repoIdentity(path: string): Promise<RepoIdentity | undefined> {
  try {
    await git(path, ["rev-parse", "--git-dir"]);
  } catch {
    return undefined;
  }
  const [roots, urls] = await Promise.all([
    // An empty repository has no commits yet.
    git(path, ["rev-list", "--max-parents=0", "HEAD"]).catch(() => ""),
    // Exit 1 when there are none.
    git(path, ["config", "--get-regexp", "^remote\\..*\\.url$"]).catch(() => ""),
  ]);
  const remotes = new Set<string>();
  for (const line of urls.split("\n")) {
    const url = line.slice(line.indexOf(" ") + 1);
    const normalized = line.includes(" ") ? normalizeRemote(url) : undefined;
    if (normalized !== undefined) remotes.add(normalized);
  }
  return {
    roots: roots.split("\n").map((line) => line.trim()).filter((line) => /^[0-9a-f]{40,64}$/.test(line)).sort().slice(0, MAX_ROOTS),
    remotes: [...remotes].sort(),
  };
}
