import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Accounts and their limits are files in the home folder: no test may touch the real ones.
const directory = mkdtempSync(join(tmpdir(), "klein-accounts-test-"));
process.env["KLEIN_ACCOUNTS_DIR"] = directory;
afterAll(() => rmSync(directory, { recursive: true, force: true }));
