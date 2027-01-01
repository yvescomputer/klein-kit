// What klein-remote/1 costs on the wire, measured with the real server and the
// real client in processes of their own, over pinned TLS, through a TCP proxy
// that counts every byte both ways. See README.md.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
/** A built klein-kit checkout. The server and the client can come from different ones. */
const kits = { server: resolve(arg("server") ?? arg("kit") ?? join(here, "../../..")), client: resolve(arg("client") ?? arg("kit") ?? join(here, "../../..")) };
const load = (kit, name) => import(pathToFileURL(join(kit, "packages", name, "dist/index.js")).href);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---- made-up data ------------------------------------------------------------

/** The same numbers every run. */
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** This repository's own documents and source, handed out once: nothing repeats unless the protocol repeats it. */
function corpus() {
  const read = (dir, ext) => readdirSync(dir).filter((f) => f.endsWith(ext)).sort().map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  const root = join(here, "../../..");
  const sources = { prose: read(join(root, "docs/research"), ".md"), code: ["core/src/providers/codex", "core/src/providers/claude", "core/src/internal", "computer/src", "server/src", "orchestrate/src"].map((d) => read(join(root, "packages", d), ".ts")).join("\n") };
  const at = { prose: 0, code: 0 };
  return (kind, length) => {
    let out = "";
    while (out.length < length) {
      const piece = sources[kind].slice(at[kind], at[kind] + length - out.length);
      at[kind] = (at[kind] + piece.length) % sources[kind].length;
      out += piece;
    }
    return out;
  };
}

/** About what one token is: a word with its space, or a piece of one. */
const tokens = (text) => text.match(/\s?[A-Za-z]{1,7}|\s?[^A-Za-z\s]{1,3}|\s+/g) ?? [];

const id = (rand) => {
  const hex = Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16)).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
};

const CAPABILITIES = {
  fileInput: "native", imageInput: "native", modelDiscovery: "native", checklist: "native", permissionCallback: "native",
  permissionModes: "native", resume: "native", subagents: "native", reasoningControls: "native", usage: "native",
  reasoningStream: "native", interrupt: "native", mcp: "native", midSessionModelChange: "native", steering: "native",
};

/** A desktop with chats, as apps/klein's DesktopSessions shows them. */
function desktop(Host, chats) {
  const rand = random(7);
  const text = corpus();
  const listeners = new Set();
  const records = Array.from({ length: chats }, (_, i) => {
    const project = i % 12;
    return {
      sessionId: id(rand), provider: i % 3 ? "claude" : "codex", status: "ended", resumable: true, nativeSessionId: id(rand),
      createdAt: 1_790_000_000_000 + i * 5_400_123, updatedAt: 1_790_000_900_000 + i * 5_400_457,
      cwd: `/home/user/projects/project-${project}/.worktrees/${id(rand).slice(0, 8)}`, projectId: `project-${project}`, projectName: `Project ${project}`,
      title: text("prose", 48).replace(/\s+/g, " ").trim(), lastSeq: 1 + Math.floor(rand() * 4000), model: i % 3 ? "claude-opus-5" : "gpt-6-codex", permissionMode: "full-auto",
      busy: false, pendingPermissions: 0, ...(i % 2 ? { archived: true } : {}),
    };
  });
  const hosts = new Map();
  const host = (index, settledTurns = []) => {
    const record = records[index];
    const session = {
      id: record.sessionId, provider: "codex", capabilities: CAPABILITIES, nativeSessionId: record.nativeSessionId, usage: {}, queuedTurns: [],
      taskState: { goal: "", status: "idle", checklist: [], decisions: [], openQuestions: [], filesTouched: [], history: [] },
      close: async () => undefined, holdQueued: async () => false, prompt: () => { throw new Error("not here"); },
    };
    const made = new Host(session, { maxBufferedEvents: 5000, maxSettledTurns: 100, retainClosedMs: 0, idleSessionTimeoutMs: 0 }, {
      id: record.sessionId, cwd: record.cwd, externalEvents: true, title: record.title, model: record.model, permissionMode: "full-auto", initialSeq: 1, settledTurns,
      onListChange: (urgent) => { for (const listener of listeners) listener(urgent); },
    }, () => undefined);
    hosts.set(record.sessionId, made);
    return made;
  };
  const info = (record) => {
    const live = hosts.get(record.sessionId);
    return live ? { ...live.info(), ...record, busy: live.busy, status: "live", lastSeq: live.lastSeq, updatedAt: live.busy ? live.info().updatedAt : record.updatedAt } : record;
  };
  const source = {
    list: () => records.map(info), get: (key) => hosts.get(key), open: async (key) => hosts.get(key),
    create: async () => { throw new Error("not here"); },
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { source, records, host, rand, text };
}

/** One event of a hosted agent. */
const emitter = (host, turnId) => (event) => host.receive({ provider: "codex", sessionId: host.id, turnId, timestamp: Date.now(), ...event });

/** A finished chat as its desktop keeps it: `turns` turns with their tools. */
function timeline(data, turns) {
  const items = [];
  const messages = [];
  for (let i = 0; i < turns; i++) {
    const turnId = id(data.rand);
    const prompt = data.text("prose", 180);
    items.push({ id: `u${i}`, kind: "user", text: prompt, turnId, at: 1_790_000_000_000 + i * 90_000, turnEndedAt: 1_790_000_060_000 + i * 90_000, turnOutcome: "completed" });
    messages.push({ role: "user", text: prompt, turnId });
    for (let t = 0; t < 8; t++) {
      const toolId = `call_${id(data.rand).replaceAll("-", "").slice(0, 24)}`;
      items.push({ id: `t${i}-${t}`, kind: "tool", name: "commandExecution", toolId, toolKind: "shell", input: { command: `sed -n '${t * 40},${t * 40 + 40}p' src/part-${i}-${t}.ts`, cwd: "/home/user/projects/project-1" }, output: data.text("code", 1800), status: "success" });
    }
    const reply = data.text("prose", 1400);
    items.push({ id: `a${i}`, kind: "assistant", text: reply, streaming: false });
    messages.push({ role: "assistant", text: reply, turnId });
  }
  return { items, messages };
}

// ---- scenarios ---------------------------------------------------------------
// `serve` gives the server's options and what it does on the client's word;
// `run` is the client. Counting is on between `go` and the end of `run`.

const SCENARIOS = {
  "agent-turn": {
    about: "one Codex turn: 1,800 tokens at 100 a second, 16 commands, 8 edits",
    serve(kit) {
      const data = desktop(kit.SessionHost, 40);
      const host = data.host(3);
      return {
        options: { sessionSource: data.source },
        ready: host.id,
        async go() {
          const turnId = id(data.rand);
          const emit = emitter(host, turnId);
          const talk = async (type, count) => {
            const pieces = tokens(data.text("prose", count * 6)).slice(0, count);
            for (const text of pieces) { emit({ type, text }); await sleep(10); }
            return pieces.join("");
          };
          const steps = ["Read the code", "Find where it goes wrong", "Write a failing test", "Fix it", "Run every test", "Sum up what changed"];
          let diff = "";
          emit({ type: "turn.started" });
          let last = "";
          for (let step = 0; step < 8; step++) {
            emit({ type: "checklist.updated", source: "plan", items: steps.map((text, i) => ({ text, status: i < step * 0.75 ? "completed" : i <= step * 0.75 ? "in_progress" : "pending" })) });
            emit({ type: "reasoning.started" });
            await talk("reasoning.delta", 75);
            emit({ type: "reasoning.completed" });
            for (let call = 0; call < 2; call++) {
              const toolId = `call_${id(data.rand).slice(0, 23)}`;
              const command = `/bin/bash -lc "rg -n 'name-${step}-${call}' packages | head -40"`;
              emit({ type: "tool.started", tool: { id: toolId, name: "commandExecution", kind: "shell", input: { command, cwd: "/home/user/projects/project-1" }, title: command } });
              const output = data.text("code", 3600);
              for (let at = 0; at < output.length; at += 600) { emit({ type: "tool.output", toolId, chunk: output.slice(at, at + 600) }); await sleep(15); }
              emit({ type: "tool.completed", toolId, outcome: "success", result: { type: "commandExecution", id: toolId, command, cwd: "/home/user/projects/project-1", processId: String(40_000 + step), status: "completed", commandActions: [{ type: "search", command, query: `name-${step}-${call}`, path: "packages" }], aggregatedOutput: output, exitCode: 0, durationMs: 90 } });
            }
            const added = `diff --git a/src/file-${step}.ts b/src/file-${step}.ts\nindex 1111111..2222222 100644\n--- a/src/file-${step}.ts\n+++ b/src/file-${step}.ts\n@@ -1,4 +1,44 @@\n${data.text("code", 2600).split("\n").map((line) => `+${line}`).join("\n")}\n`;
            const editId = `call_${id(data.rand).slice(0, 23)}`;
            const changes = [{ path: `src/file-${step}.ts`, kind: { type: "update", move_path: null }, diff: added.slice(added.indexOf("@@")) }];
            emit({ type: "tool.started", tool: { id: editId, name: "fileChange", kind: "file_edit", input: { changes } } });
            emit({ type: "tool.completed", toolId: editId, outcome: "success", result: { type: "fileChange", id: editId, changes, status: "completed" } });
            emit({ type: "file.changed", changes: [{ path: `src/file-${step}.ts`, kind: "modify", diff: changes[0].diff }] });
            diff += added;
            emit({ type: "turn.diff", diff });
            last = await talk("message.delta", 150);
            emit({ type: "message.completed", text: last });
            // Codex counts after every model call.
            emit({ type: "usage.updated", usage: { inputTokens: 20_000 + step * 9_000, outputTokens: 900 * step, cachedInputTokens: 18_000 + step * 8_000, reasoningTokens: 70 * step, contextUsed: 21_000 + step * 9_100, contextWindow: 400_000 } });
          }
          emit({ type: "turn.completed", result: { turnId, text: last, stopReason: "completed", filesChanged: [] } });
        },
      };
    },
    async run({ client, ready, go }) {
      const session = await client.attach(ready, { maxSettledTurns: 0 });
      const ended = new Promise((done) => session.on("turn.completed", done));
      const begin = Date.now();
      const late = [];
      for (const type of ["message.delta", "reasoning.delta"]) session.on(type, (event) => late.push(Date.now() - event.timestamp));
      await go();
      await ended;
      return { ms: Date.now() - begin, late };
    },
  },

  "big-output": {
    about: "one command that prints 3 MB, in 4 KB pieces",
    serve(kit) {
      const data = desktop(kit.SessionHost, 40);
      const host = data.host(3);
      return {
        options: { sessionSource: data.source },
        ready: host.id,
        async go() {
          const turnId = id(data.rand);
          const emit = emitter(host, turnId);
          const toolId = `call_${id(data.rand).slice(0, 23)}`;
          emit({ type: "turn.started" });
          emit({ type: "tool.started", tool: { id: toolId, name: "commandExecution", kind: "shell", input: { command: "pnpm build", cwd: "/home/user" } } });
          let output = "";
          for (let n = 0; output.length < 3_000_000; n++) {
            let chunk = "";
            while (chunk.length < 4096) chunk += `[${(n * 0.0137).toFixed(3)}] packages/part-${Math.floor(data.rand() * 900)} build: ${data.text("code", 60).replace(/\s+/g, " ")} (${Math.floor(data.rand() * 90_000)} bytes)\n`;
            emit({ type: "tool.output", toolId, chunk });
            output += chunk;
            if (n % 4 === 3) await sleep(4);
          }
          emit({ type: "tool.completed", toolId, outcome: "success", result: { type: "commandExecution", id: toolId, status: "completed", aggregatedOutput: output, exitCode: 0 } });
          emit({ type: "turn.completed", result: { turnId, text: "", stopReason: "completed", filesChanged: [] } });
        },
      };
    },
    async run({ client, ready, go }) {
      const session = await client.attach(ready, { maxSettledTurns: 0 });
      const ended = new Promise((done) => session.on("turn.completed", done));
      const begin = Date.now();
      await go();
      await ended;
      return { ms: Date.now() - begin };
    },
  },

  "open-chat": {
    about: "open a saved chat of 150 turns and 1,200 tool calls for the first time",
    serve: (kit) => savedChat(kit),
    async run({ client, ready, go }) {
      await go();
      const begin = Date.now();
      await open(client, ready);
      return { ms: Date.now() - begin };
    },
  },

  "reopen-chat": {
    about: "open the same chat again, after one more turn",
    serve: (kit) => savedChat(kit),
    async run({ client, ready, go }) {
      await open(client, ready);
      await go();
      const begin = Date.now();
      await open(client, ready);
      return { ms: Date.now() - begin };
    },
  },

  reconnect: {
    about: "the link drops for 2 seconds while an agent works; 300 chats",
    delay: 30,
    serve(kit) {
      const data = desktop(kit.SessionHost, 300);
      const host = data.host(3);
      return {
        options: { sessionSource: data.source },
        ready: host.id,
        async go() {
          const turnId = id(data.rand);
          const emit = emitter(host, turnId);
          emit({ type: "turn.started" });
          for (const text of tokens(data.text("prose", 2400)).slice(0, 400)) { emit({ type: "message.delta", text }); await sleep(4); }
          for (let call = 0; call < 6; call++) {
            const toolId = `call_${call}`;
            emit({ type: "tool.started", tool: { id: toolId, name: "commandExecution", kind: "shell", input: { command: `cat ${call}` } } });
            const output = data.text("code", 3000);
            emit({ type: "tool.output", toolId, chunk: output });
            emit({ type: "tool.completed", toolId, outcome: "success", result: { type: "commandExecution", id: toolId, aggregatedOutput: output, exitCode: 0 } });
          }
          emit({ type: "turn.completed", result: { turnId, text: "done", stopReason: "completed", filesChanged: [] } });
        },
      };
    },
    async run({ client, ready, go, cut }) {
      await client.listSessions({ stopped: true });
      const session = await client.attach(ready, { maxSettledTurns: 0 });
      const ended = new Promise((done) => session.on("turn.completed", done));
      const back = new Promise((done) => client.onStateChange((state) => { if (state === "connected") done(Date.now()); }));
      await go();
      await cut(2_200);
      const begin = Date.now();
      await back;
      await ended;
      await client.listSessions({ stopped: true });
      return { ms: Date.now() - begin };
    },
  },

  "chat-list": {
    about: "300 chats in the sidebar, none open; four agents start and finish 40 turns",
    serve(kit) {
      const data = desktop(kit.SessionHost, 300);
      const busy = [3, 90, 150, 297].map((index) => data.host(index));
      return {
        options: { sessionSource: data.source },
        ready: null,
        async go() {
          for (let n = 0; n < 40; n++) {
            const host = busy[n % 4];
            const turnId = id(data.rand);
            const emit = emitter(host, turnId);
            emit({ type: "turn.started" });
            await sleep(120);
            emit({ type: "message.completed", text: "Done." });
            emit({ type: "turn.completed", result: { turnId, text: "Done.", stopReason: "completed", filesChanged: [] } });
            await sleep(60);
          }
        },
      };
    },
    async run({ client, go }) {
      await client.listSessions({ stopped: true });
      let pushes = 0;
      client.onSessions(() => { pushes++; });
      await go({ wait: true });
      return { pushes };
    },
  },

  "terminal-typing": {
    about: "240 keys typed into a shell, 25 ms apart, each echoed",
    serve: () => terminalHost(),
    async run({ client, go }) {
      const terminal = await shell(client, { cols: 120, rows: 40 });
      let heard = () => undefined;
      let open = true;
      const reading = (async () => { while (open) { const { data } = await terminal.read(); if (data) heard(data); } })().catch(() => undefined);
      await sleep(400);
      await go();
      const late = [];
      const keys = "echo the quick brown fox jumps over the lazy dog # ".repeat(5).slice(0, 240);
      for (const key of keys) {
        const at = performance.now();
        const echoed = new Promise((done) => { heard = done; });
        await Promise.all([terminal.write(key), echoed]);
        late.push(performance.now() - at);
        await sleep(Math.max(0, 25 - (performance.now() - at)));
      }
      open = false;
      return { late, after: async () => { await terminal.close(); await reading; } };
    },
  },

  "terminal-noise": {
    about: "a command that prints 4 MB of coloured log into a terminal",
    serve: () => terminalHost(true),
    async run({ client, ready, go }) {
      const terminal = await shell(client, { cols: 160, rows: 50 });
      await terminal.read();
      await go();
      const begin = Date.now();
      await terminal.write(`cat ${ready}; echo bench-e""nd\n`);
      for (let seen = ""; !seen.includes("bench-end");) seen = (seen + (await terminal.read()).data).slice(-4096);
      const ms = Date.now() - begin;
      return { ms, after: () => terminal.close() };
    },
  },

  "terminal-far": {
    about: "the same 4 MB on a computer 60 ms away",
    delay: 30,
    serve: () => terminalHost(true),
    run: (context) => SCENARIOS["terminal-noise"].run(context),
  },

  "machine-status": {
    about: "60 looks at a computer's load (the Machines page looks every 4 to 10 seconds)",
    serve: () => ({ options: {}, ready: null, go: async () => undefined }),
    async run({ client, go }) {
      await go();
      for (let n = 0; n < 60; n++) { await client.request("machine.status", {}); await sleep(150); }
      return {};
    },
  },

  idle: {
    about: "connected with nothing going on, for 24 seconds",
    serve: () => ({ options: {}, ready: null, go: async () => undefined }),
    async run({ go }) {
      await go();
      await sleep(24_000);
      return {};
    },
  },

  files: {
    about: "download a 2 MB picture and 1 MB of source through workspace.file",
    serve() {
      const directory = mkdtempSync(join(tmpdir(), "klein-bench-"));
      writeFileSync(join(directory, "picture.png"), randomBytes(2_000_000));
      writeFileSync(join(directory, "source.ts"), corpus()("code", 1_000_000));
      return { options: { machine: { allowCompute: () => true, directory: join(directory, "state") } }, ready: directory, go: async () => undefined, close: () => rmSync(directory, { recursive: true, force: true }) };
    },
    async run({ client, ready, go }) {
      await go();
      const begin = Date.now();
      for (const path of ["picture.png", "source.ts"]) {
        for (let offset = 0, size = 1; offset < size;) {
          const chunk = await client.request("workspace.file", { cwd: ready, path, offset });
          size = chunk.size;
          offset += Buffer.from(chunk.data, "base64").length;
        }
      }
      return { ms: Date.now() - begin };
    },
  },
};

async function open(client, sessionId) {
  // What loadHostedSession in the desktop does.
  await client.listSessions({ stopped: true });
  const history = client.sessionHistory ? await client.sessionHistory(sessionId) : await client.request("session.history", { sessionId });
  if (!history.timeline?.items.length || history.messages.length < 300) throw new Error("history is not whole");
  await client.attach(sessionId, { afterSeq: history.seq, cursorOnly: true }).then((session) => session.detach());
}

/** As the desktop opens one: a client from before `openTerminal` asks for output again and again. */
async function shell(client, size) {
  if (client.openTerminal) return client.openTerminal(size);
  const { id } = await client.request("terminal.open", size);
  return {
    read: () => client.request("terminal.read", { id }), write: (data) => client.request("terminal.write", { id, data }),
    close: () => client.request("terminal.close", { id }),
  };
}

function savedChat(kit) {
  const data = desktop(kit.SessionHost, 40);
  const host = data.host(3);
  const saved = timeline(data, 150);
  data.source.history = async () => ({ seq: host.lastSeq, messages: saved.messages, timeline: { items: saved.items, userOffset: 0 } });
  return {
    options: { sessionSource: data.source },
    ready: host.id,
    async go() {
      const more = timeline(data, 1);
      saved.items.push(...more.items);
      saved.messages.push(...more.messages);
    },
  };
}

function terminalHost(log = false) {
  const directory = mkdtempSync(join(tmpdir(), "klein-bench-"));
  process.env.SHELL = "/bin/sh";
  process.env.HOME = directory;
  const file = join(directory, "log.txt");
  if (log) {
    const rand = random(11);
    const text = corpus();
    let out = "";
    while (out.length < 4_000_000) out += `\u001b[90m${(rand() * 1000).toFixed(3)}\u001b[0m \u001b[3${1 + Math.floor(rand() * 6)}m${rand() < 0.9 ? "info" : "warn"}\u001b[0m ${text("code", 70).replace(/\s+/g, " ")} \u001b[2m(${Math.floor(rand() * 5000)} ms)\u001b[0m\n`;
    writeFileSync(file, out);
  }
  return {
    options: { machine: { allowCompute: () => true, directory: join(directory, "state") } }, ready: file, go: async () => undefined,
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}

// ---- the three processes -------------------------------------------------------

// A run that is killed takes its server and client with it.
if (process.send) process.on("disconnect", () => process.exit(1));
const say = (message) => process.send(message);
const hear = (type) => new Promise((done) => process.on("message", function on(message) {
  if (message.type !== type) return;
  process.off("message", on);
  done(message);
}));

async function server(name) {
  const kit = await load(kits.server, "server");
  const scenario = SCENARIOS[name].serve(kit);
  const { generate } = createRequire(join(kits.server, "packages/server/package.json"))("selfsigned");
  const pem = await generate([{ name: "commonName", value: "bench" }], { keySize: 2048, algorithm: "sha256" });
  const running = await kit.startServer({ port: 0, token: "bench", tls: { cert: pem.cert, key: pem.private }, ...scenario.options });
  process.on("message", async (message) => {
    if (message.type === "go") {
      say({ type: "going" });
      await scenario.go();
      say({ type: "gone" });
    } else if (message.type === "cpu") say({ type: "cpu", usage: process.cpuUsage(), rss: process.memoryUsage().rss });
    else if (message.type === "stop") {
      await running.close();
      scenario.close?.();
      process.exit(0);
    }
  });
  say({ type: "listening", port: running.port, fingerprint: running.certFingerprint, ready: scenario.ready });
}

async function client(name) {
  const { connect } = await load(kits.client, "client");
  const WS = createRequire(join(kits.client, "packages/server/package.json"))("ws");
  const { port, fingerprint, ready } = await hear("connect");
  setInterval(() => undefined, 1000); // The client itself doesn't keep a process alive.
  const link = await connect(`wss://127.0.0.1:${port}/ws`, { token: "bench", fingerprint, webSocket: (url, init) => record(new WS(url, init.protocols, init)) });
  await sleep(150);
  const ask = (type, reply, extra) => { const heard = hear(reply); say({ type, ...extra }); return heard; };
  let before;
  const go = async ({ wait = false } = {}) => {
    await sleep(150);
    await ask("mark", "marked");
    before = process.cpuUsage();
    const gone = wait ? hear("gone") : undefined;
    await ask("go", "going");
    await gone;
  };
  const cut = (ms) => ask("cut", "restored", { ms });
  const { after, ...result } = await SCENARIOS[name].run({ client: link, ready, go, cut });
  const usage = process.cpuUsage(before);
  await sleep(200);
  await ask("done", "counted", { result, cpu: (usage.user + usage.system) / 1000, rss: process.memoryUsage().rss });
  await after?.();
  await link.close();
  process.exit(0);
}

/** With `--dump dir`, keeps what the server says, to try ideas on without running anything. */
function record(socket) {
  const directory = arg("dump");
  if (directory) socket.on("message", (data) => appendFileSync(join(directory, `${arg("scenario")}.jsonl`), `${JSON.stringify(data.toString())}\n`));
  return socket;
}

/** Passes bytes on, `delay` ms late each way, and counts them. */
function proxy(target, delay) {
  const count = { up: 0, down: 0, connections: 0 };
  const pairs = new Set();
  let down = false;
  const listener = net.createServer((near) => {
    if (down) return near.destroy();
    count.connections++;
    const far = net.connect(target, "127.0.0.1");
    near.setNoDelay(true);
    far.setNoDelay(true);
    const pass = (from, to, key) => from.on("data", (data) => {
      count[key] += data.length;
      if (delay > 0) setTimeout(() => to.writable && to.write(data), delay);
      else if (!to.write(data)) { from.pause(); to.once("drain", () => from.resume()); }
    });
    pass(near, far, "up");
    pass(far, near, "down");
    const end = () => { near.destroy(); far.destroy(); pairs.delete(end); };
    pairs.add(end);
    for (const socket of [near, far]) { socket.on("error", end); socket.on("close", end); }
  });
  return new Promise((done) => listener.listen(0, "127.0.0.1", () => done({
    port: listener.address().port, count, close: () => { for (const end of pairs) end(); listener.close(); },
    async cut(ms) { down = true; for (const end of [...pairs]) end(); await sleep(ms); down = false; },
  })));
}

async function measure(name) {
  const scenario = SCENARIOS[name];
  const args = ["--server", kits.server, "--client", kits.client, ...(arg("dump") ? ["--dump", resolve(arg("dump"))] : [])];
  const child = (role) => {
    const made = fork(fileURLToPath(import.meta.url), ["--role", role, "--scenario", name, ...args], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    made.heard = (type) => new Promise((resolve, reject) => {
      made.on("message", function on(message) { if (message.type === type) { made.off("message", on); resolve(message); } });
      made.once("exit", (code) => reject(new Error(`${name}: the ${role} stopped (${code}) before "${type}"`)));
    });
    return made;
  };
  const host = child("server");
  const { port, fingerprint, ready } = await host.heard("listening");
  const between = await proxy(port, scenario.delay ?? 0);
  const device = child("client");
  const cpu = async () => { const answer = host.heard("cpu"); host.send({ type: "cpu" }); return answer; };
  let start;
  let before;
  device.on("message", async (message) => {
    if (message.type === "mark") { start = { ...between.count }; before = await cpu(); device.send({ type: "marked" }); }
    else if (message.type === "go") host.send({ type: "go" });
    else if (message.type === "cut") { await between.cut(message.ms); device.send({ type: "restored" }); }
  });
  host.on("message", (message) => { if (message.type === "going" || message.type === "gone") device.send(message); });
  const done = device.heard("done");
  device.send({ type: "connect", port: between.port, fingerprint, ready });
  const { result, cpu: clientCpu, rss } = await done;
  const after = await cpu();
  const { up, down } = between.count;
  device.send({ type: "counted" });
  await new Promise((resolve) => device.once("exit", resolve));
  host.send({ type: "stop" });
  await new Promise((resolve) => host.once("exit", resolve));
  between.close();
  const { late, ...rest } = result;
  const sorted = late?.sort((a, b) => a - b);
  return {
    scenario: name, up: up - start.up, down: down - start.down, total: up - start.up + down - start.down,
    serverCpuMs: Math.round((after.usage.user + after.usage.system - before.usage.user - before.usage.system) / 1000), clientCpuMs: Math.round(clientCpu),
    serverMB: Math.round(after.rss / 1e6), clientMB: Math.round(rss / 1e6), ...rest,
    ...(sorted ? { p50: +sorted[sorted.length >> 1].toFixed(1), p95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(1) } : {}),
  };
}

const role = arg("role");
if (role === "server") await server(arg("scenario"));
else if (role === "client") await client(arg("scenario"));
else {
  const only = arg("only")?.split(",");
  const names = Object.keys(SCENARIOS).filter((name) => !only || only.includes(name));
  // Each has two processes of its own, so a few side by side don't get in each other's way.
  const width = Number(arg("jobs") ?? 4);
  const queue = [...names];
  const rows = [];
  await Promise.all(Array.from({ length: width }, async () => { for (let name; (name = queue.shift());) rows.push(await measure(name)); }));
  rows.sort((a, b) => names.indexOf(a.scenario) - names.indexOf(b.scenario));
  if (arg("json")) writeFileSync(arg("json"), JSON.stringify(rows, null, 2));
  console.table(Object.fromEntries(rows.map(({ scenario, ...row }) => [scenario, row])));
}
