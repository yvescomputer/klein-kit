import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { privateFile, requireValid, safePath } from "./workspace-git.js";

async function inside(root: string, path: string) {
  safePath(path);
  requireValid(!privateFile(path), "Sensitive paths are hidden.");
  let file = root;
  for (const part of path.split("/")) {
    file = join(file, part);
    requireValid(!(await lstat(file)).isSymbolicLink(), "Cannot browse symbolic links.");
  }
  requireValid(await realpath(file) === file, "File is outside this project.");
  return file;
}

export async function folderContents(root: string, path: string) {
  const dir = await opendir(path === "" ? root : await inside(root, path));
  const entries: { name: string; folder: boolean }[] = [];
  let truncated = false;
  for await (const file of dir) {
    if (!file.isDirectory() && !file.isFile() || privateFile(file.name)) continue;
    try { safePath(file.name); } catch { continue; }
    if (entries.length >= 1500) { truncated = true; break; }
    entries.push({ name: file.name, folder: file.isDirectory() });
  }
  entries.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
  return { entries, truncated };
}

export async function fileChunk(root: string, path: string, offset: number) {
  requireValid(Number.isSafeInteger(offset) && offset >= 0, "Invalid file offset.");
  const name = await inside(root, path);
  const stat = await lstat(name);
  requireValid(stat.isFile() && stat.nlink === 1 && offset <= stat.size, "Choose a regular file inside this project.");
  const handle = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await handle.stat();
    requireValid(current.ino === stat.ino && current.dev === stat.dev && current.nlink === 1 &&
      current.isFile() && current.mtimeMs === stat.mtimeMs && await realpath(name) === name, "File changed. Try again.");
    const bytes = Buffer.alloc(Math.min(256 * 1024, current.size - offset));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
    return { data: bytes.subarray(0, bytesRead).toString("base64"), size: current.size, modified: current.mtimeMs };
  } finally { await handle.close(); }
}
