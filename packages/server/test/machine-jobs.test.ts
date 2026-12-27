import { mkdtemp, mkdir, readFile, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WS from "ws";
import { connect, type KleinClient } from "@klein-kit/client";
import { workflow } from "@klein-kit/orchestrate";
import { startServer, type KleinServer, type KleinServerOptions } from "../src/index.js";
import { removeTestDirectory } from "./cleanup.js";

let root: string;
let project: string;
let host: KleinServer;
let client: KleinClient;
function pair() {
  return connect(host.url, { token: host.token, webSocket: (url, init) => new WS(url, init.protocols, init) });
}
async function launch(extra: KleinServerOptions = {}) {
  host = await startServer({
    port: 0, machine: { allowCompute: () => true, directory: join(root, "state"), budget: () => ({ maxTasks: 1 }) },
    projects: () => [{ name: "project", path: project }], ...extra,
  });
  client = await pair();
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "klein-command-test-"));
  project = join(root, "project");
  await mkdir(project);
  if (process.platform !== "win32") vi.stubEnv("SHELL", "/bin/sh");
});
afterEach(async () => {
  await client?.close();
  await host?.close();
  vi.unstubAllEnvs();
  await removeTestDirectory(root);
});

it("doesn't grant raw command access without host authorization and full-auto", async () => {
  for (const settings of [{ machine: {} }, { permissionModes: ["read-only" as const] }]) {
    await launch(settings);
    await expect(client.request("command.run", { id: "test-denied", command: "echo hello", cwd: project })).rejects.toThrow("full-auto");
    await client.close();
    await host.close();
  }
});

it("confines working directories and declared artifacts, including links", async () => {
  await launch();
  const run = { id: "test-directories", cwd: project, command: "echo hello" };
  await symlink(root, join(project, "link"), "junction");
  await expect(client.request("command.run", { ...run, cwd: join(project, "link") })).rejects.toThrow("outside");
  await expect(client.request("command.run", { ...run, artifacts: ["../secret"] })).rejects.toThrow("relative");
  await client.request("command.run", { ...run, artifacts: ["link/state/jobs.json"] });
  await client.request("command.get", { id: run.id, waitMs: 3000 });
  await expect(client.request("command.artifact", { id: run.id, name: "other" })).rejects.toThrow("not available");
  await expect(client.request("command.artifact", { id: run.id, name: "link/state/jobs.json" })).rejects.toThrow("outside");
});

it("reconnects to one job, recovers artifacts, and remembers accepted ids across restarts", async () => {
  await launch();
  const params = { id: "one-retry", cwd: project, command: 'node -e "setTimeout(()=>console.log(123),250)" >> out.txt && echo done', artifacts: ["out.txt"] };
  const [a, b] = await Promise.all([client.request("command.run", params), client.request("command.run", params)]);
  expect(a.startedAt).toBe(b.startedAt);
  await client.close();
  client = await pair();
  const result = await client.request("command.get", { id: params.id, waitMs: 5000 });
  expect(result.status).toBe("completed");
  expect(result.output.trim()).toBe("done");
  const artifact = await client.request("command.artifact", { id: params.id, name: "out.txt" });
  expect(Buffer.from(artifact.data, "base64").toString().trim()).toBe("123");
  await client.close();
  await host.close();
  await launch();
  expect(await client.request("command.run", params)).toEqual(result);
  expect((await readFile(join(project, "out.txt"), "utf8")).trim()).toBe("123");
  await expect(client.request("command.run", { ...params, command: "echo other" })).rejects.toThrow("different command");
});

it("recovers the outcome of a retired background workflow after a restart and deduplicates retries", async () => {
  await launch({ retainClosedMs: 1 });
  const definition = { ...workflow("tests", "Test the project").step("test", "verify", {
    command: `node -e "require('fs').appendFileSync('count','x'); console.log('passed')"`, retries: 0,
  }).build(), session: { cwd: project } };
  const options = { workflowId: "check-once-123", background: true };
  const second = await pair();
  try {
    const [one, two] = await Promise.all([client.runWorkflow(definition, options), second.runWorkflow(definition, options)]);
    expect(one.status).toBe("completed");
    expect(two.status).toBe("completed");
    await vi.waitFor(async () => expect(await second.listWorkflows()).toEqual([]));
    expect((await second.attachWorkflow(options.workflowId)).results.test?.output).toContain("passed");
  } finally { await second.close(); }
  await client.close();
  await host.close();
  await launch();
  expect((await client.attachWorkflow(options.workflowId)).status).toBe("completed");
  expect((await client.runWorkflow(definition, options)).status).toBe("completed");
  expect(await readFile(join(project, "count"), "utf8")).toBe("x");
  await client.close();
  await host.close();
  await launch({ projects: () => [{ path: join(root, "state"), name: "another" }] });
  await expect(Promise.resolve(client.attachWorkflow(options.workflowId))).rejects.toThrow(/outside/);
}, 15000);

it("enforces the last available slot across clients and supports cancel and timeout", async () => {
  await launch();
  const second = await pair();
  const run = { cwd: project, command: 'node -e "setTimeout(()=>{},20000)"' };
  try {
    const results = await Promise.allSettled([client, second].map((c, n) => c.request("command.run", { ...run, id: "slot-000" + n })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [job] = await second.request("command.list", {});
    expect(job?.status).toBe("running");
    expect((await second.request("command.cancel", { id: job!.id })).status).toBe("canceled");
    const id = "timeout-001";
    await client.request("command.run", { ...run, id, timeoutMs: 80 });
    expect((await client.request("command.get", { id, waitMs: 4000 })).status).toBe("timed-out");
  } finally { await second.close(); }
});
it("allows concurrent reservations without a task cap and still honors pauses", async () => {
  const { MachineHost } = await import("../src/index.js");
  let paused = false;
  const host = new MachineHost({ allowCompute: () => true, budget: () => ({ paused }) }, () => 11);
  const releases = await Promise.all(Array.from({ length: 10 }, () => host.reserve()));
  try {
    expect(await host.status()).toMatchObject({ agents: 21, slots: Number.MAX_SAFE_INTEGER });
    paused = true;
    await expect(host.reserve()).rejects.toThrow("Background work paused");
  } finally {
    for (const release of releases) release();
    await host.jobs.close();
  }
});

it("shares one host's last slot across desktop and paired dispatchers", async () => {
  const { MachineHost } = await import("../src/index.js");
  const options = { allowCompute: () => true, reservations: new Set<symbol>(), budget: () => ({ maxTasks: 1 }) };
  const local = new MachineHost(options, () => 0);
  const incoming = new MachineHost({ ...options, otherCommands: () => local.jobs.active }, () => 0);
  const requests = await Promise.allSettled([local.reserve(), incoming.reserve()]);
  expect(requests.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  for (const result of requests) if (result.status === "fulfilled") result.value();
  const running = await local.jobs.run({ id: "shared-slot", cwd: project, command: 'node -e "setTimeout(()=>{},10000)"' });
  try {
    expect((await incoming.status()).commands).toBe(1);
    await expect(incoming.reserve()).rejects.toThrow(/limit/);
  } finally { await local.jobs.cancel(running.id); await local.jobs.close(); await incoming.jobs.close(); }
});

const size = { cols: 80, rows: 24 };

it("checks host compute permission, full-auto and the project before starting a shell", async () => {
  for (const settings of [{ machine: {} }, { permissionModes: ["read-only" as const] }]) {
    await launch(settings);
    await expect(client.request("terminal.open", size)).rejects.toThrow("full-auto");
    await client.close();
    await host.close();
  }
  await launch();
  await expect(client.request("terminal.open", { ...size, cwd: root })).rejects.toThrow("outside");
  await expect(client.request("terminal.open", { cols: 0, rows: 10 })).rejects.toThrow("dimensions");
  expect(host.machine.terminals.active).toBe(0);
});

it("keeps a PTY private to the opening socket and reclaims the slot on disconnect", async () => {
  await launch();
  const second = await pair();
  try {
    expect(client.serverCapabilities.has("terminal")).toBe(true);
    const { id, cwd } = await client.request("terminal.open", size);
    expect(cwd).toBe(await realpath(project));
    await expect(second.request("terminal.read", { id })).rejects.toThrow("closed");
    await expect(second.request("terminal.write", { id, data: "hello" })).rejects.toThrow("closed");
    await expect(second.request("terminal.resize", { id, ...size })).rejects.toThrow("closed");
    await second.request("terminal.close", { id });
    expect(host.machine.terminals.active).toBe(1);
    await expect(second.request("terminal.open", size)).rejects.toThrow(/limit|slot/i);
    await expect(client.request("terminal.write", { id, data: "a".repeat(40_000) })).rejects.toThrow("input");
    await expect(client.request("terminal.resize", { id, cols: 120, rows: -4 })).rejects.toThrow("dimensions");
    await client.close();
    await vi.waitFor(() => expect(host.machine.terminals.active).toBe(0));
    const next = await second.request("terminal.open", size);
    expect(next.id).not.toBe(id);
    await second.request("terminal.close", { id: next.id });
    expect(host.machine.terminals.active).toBe(0);
  } finally { await second.close(); }
});

it("ends a live terminal when the host withdraws compute access", async () => {
  let enabled = true;
  await launch({ machine: { allowCompute: () => enabled } });
  const { id } = await client.request("terminal.open", size);
  enabled = false;
  await expect(client.request("terminal.write", { id, data: "whoami\r" })).rejects.toThrow("full-auto");
  expect(host.machine.terminals.active).toBe(0);
  enabled = true;
  await expect(client.request("terminal.read", { id })).rejects.toThrow("closed");
});

it.skipIf(process.platform === "win32")("runs a real interactive terminal, handles Ctrl+C and resize and drains output on exit", async () => {
  vi.stubEnv("KLEIN_TEST_CREDENTIAL", "not-for-the-pty");
  await launch();
  const { id } = await client.request("terminal.open", size);
  const send = (data: string) => client.request("terminal.write", { id, data });
  const read = () => client.request("terminal.read", { id });
  const until = async (pattern: RegExp) => {
    let output = "";
    while (!pattern.test(output)) {
      const next = await read();
      output += next.data;
      if (next.exitCode !== undefined || !next.data) break;
    }
    expect(output).toMatch(pattern);
    return output;
  };
  await send("test -t 0 && test -t 1 && printf 'real%s\\n' tty; stty size\r");
  expect(await until(/24 80/)).toContain("realtty");
  // Wait for the foreground child. The directory can exist before the shell runs cd.
  await send("mkdir child && cd child && sh -c 'echo ready-now; exec sleep 30'\r");
  await until(/(?:^|[\r\n])ready-now[\r\n]/);
  await send("\x03");
  await client.request("terminal.resize", { id, rows: 38, cols: 107 });
  await send("pwd; stty size; echo \"$KLEIN_TEST_CREDENTIAL\"; printf 'done%s\\n' now\r");
  const after = await until(/donenow/);
  expect(after).toContain("/child");
  expect(after).toContain("38 107");
  expect(after).not.toContain("not-for-the-pty");
  await send("printf 'bye%s\\n' now; exit 7\r");
  let result, tail = "";
  do {
    result = await read();
    tail += result.data;
  } while (result.exitCode === undefined && result.data);
  expect(result.exitCode).toBe(7);
  expect(tail).toContain("byenow");
  expect(host.machine.terminals.active).toBe(0);
  expect(await client.request("command.list", {})).toEqual([]);
}, 20_000);

it("rejects malformed requests and closes active shells on a full-auto policy change", async () => {
  await launch();
  await expect(client.request("terminal.open", { ...size, cwd: null as never })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const { id } = await client.request("terminal.open", size);
  for (const op of ["terminal.read", "terminal.write", "terminal.resize", "terminal.close"] as const) {
    await expect(client.request(op, null as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  expect(host.machine.terminals.active).toBe(1);
  await client.request("settings.update", { permissionModes: ["read-only"] });
  expect(host.machine.terminals.active).toBe(0);
  await client.request("settings.update", { permissionModes: null });
  await expect(client.request("terminal.write", { id, data: "x" })).rejects.toThrow("closed");
});

it.skipIf(process.platform === "win32")("preserves Unicode and ANSI output beyond the high-water mark without saving a job", async () => {
  await launch();
  const { id } = await client.request("terminal.open", size);
  const unit = "🖥️クライン";
  const count = 21000;
  await client.request("terminal.write", { id, data:
    "stty -echo; printf '\\033[34m'; awk 'BEGIN {for (i=0; i<" + count + "; i++) printf \"" + unit + "\"}'; printf '\\033[0m'; exit\r",
  });
  // Back up the host-side reader before draining all the output.
  await new Promise((resolve) => setTimeout(resolve, 120));
  let output = "";
  for (;;) {
    const next = await client.request("terminal.read", { id });
    expect(next.data.length).toBeLessThanOrEqual(32768);
    expect(next.data).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    output += next.data;
    if (next.exitCode !== undefined) break;
  }
  expect(output.includes("\x1b[34m" + unit.repeat(count) + "\x1b[0m")).toBe(true);
  expect(await client.request("command.list", {})).toEqual([]);
  expect(host.machine.terminals.active).toBe(0);
}, 20_000);
