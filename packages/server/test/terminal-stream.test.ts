import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WS from "ws";
import { connect } from "@klein-kit/client";
import type { KleinClient, RemoteTerminal } from "@klein-kit/client";
import { TERMINAL_WINDOW } from "@klein-kit/protocol";
import type { ServerFrame, TerminalOutputFrame } from "@klein-kit/protocol";
import { startServer } from "../src/index.js";
import type { KleinServer } from "../src/index.js";
import { removeTestDirectory } from "./cleanup.js";

let root: string;
let host: KleinServer;
let client: KleinClient;
let sent: Array<Record<string, unknown>>;
let got: ServerFrame[];
let socket: WS;
let allowed: boolean;
const size = { cols: 80, rows: 24 };

/** `hide`: a server from before streams, which doesn't offer them. */
async function launch({ hide = false } = {}) {
  host = await startServer({ port: 0, compression: false, machine: { allowCompute: () => allowed, directory: join(root, "state") } });
  sent = [];
  got = [];
  client = await connect(host.url, {
    token: host.token, pingIntervalMs: 0,
    webSocket: (url, init) => {
      const made = socket = new WS(url, init.protocols, init as WS.ClientOptions);
      const send = made.send.bind(made) as (data: string) => void;
      made.send = ((data: string) => { sent.push(JSON.parse(data) as Record<string, unknown>); send(data); }) as never;
      const listen = made.addEventListener.bind(made) as (type: string, listener: (event: { data: unknown }) => void) => void;
      made.addEventListener = ((type: string, listener: (event: { data: unknown }) => void) => listen(type, type !== "message" ? listener : (event) => {
        const text = hide ? String(event.data).replace('"terminal-stream",', "") : String(event.data);
        got.push(JSON.parse(text) as ServerFrame);
        listener({ data: text });
      })) as never;
      return made as never;
    },
  });
}
const output = () => got.filter((frame): frame is TerminalOutputFrame => frame.t === "term");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "klein-terminal-test-"));
  allowed = true;
  vi.stubEnv("SHELL", "/bin/sh");
});
afterEach(async () => {
  await client?.close();
  await host?.close();
  vi.unstubAllEnvs();
  await removeTestDirectory(root);
});

async function until(terminal: RemoteTerminal, pattern: RegExp): Promise<string> {
  for (let text = ""; ;) {
    const { data, exitCode } = await terminal.read();
    text += data;
    if (pattern.test(text)) return text;
    if (exitCode !== undefined || !data) throw new Error(`ended with ${JSON.stringify(text.slice(-200))}`);
  }
}

describe.skipIf(process.platform === "win32")("streamed terminals", () => {
  for (const hide of [false, true]) {
    it(`runs a shell, resizes it and reports its exit ${hide ? "on a server without streams" : "without asking for output"}`, async () => {
      await launch({ hide });
      const terminal = await client.openTerminal(size);
      await terminal.write("stty -echo; echo rea''dy\n");
      await until(terminal, /ready/);
      await terminal.resize({ cols: 101, rows: 33 });
      await terminal.write("stty size; echo 日本\n");
      expect(await until(terminal, /日本/)).toContain("33 101");
      await terminal.write("echo by''e; exit 7\n");
      let last = await terminal.read();
      let text = last.data;
      while (last.exitCode === undefined) text += (last = await terminal.read()).data;
      expect(text).toContain("bye");
      expect(last.exitCode).toBe(7);
      expect(host.machine.terminals.active).toBe(0);
      const asked = sent.filter(({ op }) => op === "terminal.read" || op === "terminal.write").length;
      if (hide) expect(asked).toBeGreaterThan(5);
      else expect(asked).toBe(0);
    }, 15_000);
  }

  it("sends one message for a key and gets one for its echo", async () => {
    await launch();
    const terminal = await client.openTerminal(size);
    await terminal.write("echo rea''dy\n");
    await until(terminal, /ready\r\n.*[$#] $/s);
    sent.length = got.length = 0;
    for (const key of "echo hello") {
      await terminal.write(key);
      expect((await terminal.read()).data).toBe(key);
    }
    expect(sent).toHaveLength(10);
    expect(got).toHaveLength(10);
  });

  it("holds a flood back until it is read, then delivers all of it in order", async () => {
    await launch();
    const terminal = await client.openTerminal(size);
    // macOS can turn a newline into "\r\r\n" when it has to wait: no "\r" at all then.
    await terminal.write("stty -echo -opost; echo rea''dy\n");
    await until(terminal, /ready\n.*[$#] $/s);
    got.length = 0;
    await terminal.write("i=0; while [ $i -lt 60000 ]; do echo \"🖥️ line $i\"; i=$((i+1)); done; exit\n");
    await new Promise((done) => setTimeout(done, 1_000));
    const ahead = output().reduce((sum, { data }) => sum + data.length, 0);
    expect(ahead).toBeGreaterThan(TERMINAL_WINDOW / 2);
    expect(ahead).toBeLessThanOrEqual(TERMINAL_WINDOW + 32 * 1024);
    let text = "";
    for (;;) {
      const { data, exitCode } = await terminal.read();
      expect(data.length).toBeLessThanOrEqual(32 * 1024);
      text += data;
      if (exitCode !== undefined) break;
    }
    const lines = text.split("\n").filter((line) => line.includes("line"));
    expect(lines).toEqual(Array.from({ length: 60_000 }, (_, n) => `🖥️ line ${n}`));
  }, 20_000);

  it("gives the output of a shell that ends at once", async () => {
    await launch();
    vi.stubEnv("SHELL", "/usr/bin/true");
    const terminal = await client.openTerminal(size);
    let last = await terminal.read();
    while (last.exitCode === undefined) last = await terminal.read();
    expect(last.exitCode).toBe(0);
    await terminal.write("nobody hears this");
  });

  it("ends with its connection", async () => {
    await launch();
    const terminal = await client.openTerminal(size);
    await terminal.write("stty -echo; echo rea''dy\n");
    await until(terminal, /ready/);
    expect(host.machine.terminals.active).toBe(1);
    const reading = expect((async () => { for (;;) await terminal.read(); })()).rejects.toMatchObject({ code: "CONNECTION_LOST" });
    socket.terminate();
    await reading;
    await expect(terminal.write("x")).rejects.toMatchObject({ code: "CONNECTION_LOST" });
    await vi.waitFor(() => expect(host.machine.terminals.active).toBe(0));
  });

  it("ignores another connection's terminal", async () => {
    await launch();
    const terminal = await client.openTerminal(size);
    await terminal.write("stty -echo; echo rea''dy\n");
    await until(terminal, /ready/);
    const stranger = new WS(host.url, { headers: { authorization: `Bearer ${host.token}` } });
    const heard: string[] = [];
    stranger.on("message", (data) => heard.push(String(data)));
    await new Promise((done) => stranger.once("open", done));
    stranger.send(JSON.stringify({ t: "term", n: 1, data: "echo intru''der\n" }));
    stranger.send(JSON.stringify({ t: "req", id: 1, op: "ping", params: {} }));
    await vi.waitFor(() => expect(heard).toHaveLength(2));
    await terminal.write("echo do''ne\n");
    expect(await until(terminal, /done/)).not.toContain("intruder");
    stranger.terminate();
  });

  it("closes when the host withdraws compute access", async () => {
    await launch();
    const terminal = await client.openTerminal(size);
    allowed = false;
    await terminal.write("echo no\n");
    await expect((async () => { for (;;) await terminal.read(); })()).rejects.toThrow("closed");
    expect(host.machine.terminals.active).toBe(0);
  });
});
