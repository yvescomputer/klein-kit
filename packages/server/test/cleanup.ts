import { rm } from "node:fs/promises";

/** Close the server first. A background Git snapshot may still hold its cwd
 * briefly on Windows. Retry transient filesystem errors and surface any leak. */
export function removeTestDirectory(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}
