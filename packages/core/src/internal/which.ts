import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Find an executable on PATH. Returns its absolute path or undefined. */
export async function which(binary: string): Promise<string | undefined> {
  const path = process.env["PATH"] ?? "";
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

/** Run a binary for its version/status output; undefined on any failure. */
export async function probe(
  binary: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(binary, args, { timeout: timeoutMs });
    return stdout.trim();
  } catch {
    return undefined;
  }
}
