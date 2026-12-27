import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Run `klein serve` as a service would (stdout not a terminal) until it is up, then stop it. */
async function serveOutput(config: string, extra: string[] = []): Promise<string> {
  const child = spawn(process.execPath, [cli, "serve", "--local", "--no-tls", "--port", "0", ...extra], {
    env: { ...process.env, XDG_CONFIG_HOME: config },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`klein serve didn't start:\n${out}`)), 15_000);
    child.stdout.on("data", () => {
      if (out.includes("Ctrl+C to stop")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`klein serve exited (${code}):\n${out}`));
    });
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  child.kill("SIGTERM");
  await exited;
  return out;
}

describe.skipIf(!existsSync(cli))("klein serve output", () => {
  it("keeps the pairing token out of logs unless asked, and `klein token` prints it", async () => {
    const config = await mkdtemp(join(tmpdir(), "klein-cli-"));
    cleanups.push(() => rm(config, { recursive: true, force: true }));

    const out = await serveOutput(config, ["--idle-timeout", "240", "--attach-allow-host", "none"]);
    const identity = JSON.parse(await readFile(join(config, "klein-serve", "identity.json"), "utf8")) as { token: string };
    expect(out).not.toContain(identity.token);
    expect(out).toContain("Token: hidden");
    expect(out).toContain("Idle sessions: closed after 240 min");
    expect(out).toContain("Attachment URLs: off");

    const printed = execFileSync(process.execPath, [cli, "token"], { env: { ...process.env, XDG_CONFIG_HOME: config } }).toString();
    expect(printed.trim()).toBe(identity.token);

    const shown = await serveOutput(config, ["--show-token"]);
    expect(shown).toContain(`Token: ${identity.token}`);
  }, 40_000);

  it("offers only Auto and Full access for new keys and server flags", async () => {
    const config = await mkdtemp(join(tmpdir(), "klein-cli-modes-"));
    cleanups.push(() => rm(config, { recursive: true, force: true }));
    const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], {
      env: { ...process.env, XDG_CONFIG_HOME: config }, stdio: "pipe", timeout: 5000,
    }).toString();
    expect(run("mcp", "create-key", "local", "--max-mode", "auto")).toContain("up to Auto");
    expect(run("mcp", "create-key", "other", "--max-mode", "full-access")).toContain("up to Full access");
    expect(() => run("mcp", "create-key", "old", "--max-mode", "ask")).toThrow(/Choose auto or full-access/);
    expect(() => run("serve", "--local", "--modes", "read-only")).toThrow(/Choose auto or full-access/);
  });

  it("rejects a bad idle timeout", async () => {
    const config = await mkdtemp(join(tmpdir(), "klein-cli-"));
    cleanups.push(() => rm(config, { recursive: true, force: true }));
    expect(() =>
      execFileSync(process.execPath, [cli, "serve", "--local", "--no-tls", "--idle-timeout", "soon"], {
        stdio: "pipe",
        env: { ...process.env, XDG_CONFIG_HOME: config },
      }),
    ).toThrow(/--idle-timeout takes a number of minutes/);
  });
});
