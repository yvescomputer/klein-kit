// Drives the real klein-computer-mac binary over stdin/stdout and checks what
// works on any Mac, with or without Accessibility and Screen Recording (CI's
// macOS runners have neither):
//
//   node apps/klein/native/klein-computer-mac/smoke.mjs <path to klein-computer-mac>
//
// It never acts on an app: it lists, refuses and reports.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const path = process.argv[2];
if (!path) {
  console.error("usage: node smoke.mjs <path to klein-computer-mac>");
  process.exit(2);
}

const child = spawn(path, [], { stdio: ["pipe", "pipe", "inherit"] });
const answers = [];
const waiting = [];
createInterface({ input: child.stdout }).on("line", (line) => {
  const answer = JSON.parse(line);
  const next = waiting.shift();
  if (next) next(answer);
  else answers.push(answer);
});
const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));

function send(line) {
  child.stdin.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${typeof line === "string" ? line : JSON.stringify(line)}`)), 30_000);
    const done = (answer) => {
      clearTimeout(timer);
      resolve(answer);
    };
    if (answers.length > 0) done(answers.shift());
    else waiting.push(done);
  });
}

const code = (answer) => answer.error?.code;
let step = 0;
async function check(name, body) {
  step += 1;
  await body();
  console.log(`ok ${step} - ${name}`);
}

await check("hello reports the protocol and the permissions without prompting", async () => {
  const hello = await send({ id: 1, cmd: "hello", args: { klein_pids: [process.pid] } });
  assert.equal(hello.id, 1);
  assert.equal(hello.ok, true);
  assert.equal(hello.result.protocol, 2);
  assert.equal(typeof hello.result.accessibility, "boolean");
  assert.equal(typeof hello.result.screen_recording, "boolean");
  console.log(`# accessibility=${hello.result.accessibility} screen_recording=${hello.result.screen_recording} macos=${hello.result.macos}`);
  globalThis.permissions = hello.result;
});

await check("a line that is not JSON gets an answer with id null", async () => {
  const answer = await send("not json");
  assert.equal(answer.id, null);
  assert.equal(code(answer), "INVALID_ARGUMENT");
});

await check("answers come back in order, one per request", async () => {
  const ids = ["a", "b", "c"];
  const sent = ids.map((id) => send({ id, cmd: "status" }));
  const got = await Promise.all(sent);
  assert.deepEqual(
    got.map((answer) => answer.id),
    ids,
  );
});

await check("a cancel line gets no answer of its own, and the next request is answered as usual", async () => {
  child.stdin.write(`${JSON.stringify({ cancel: 99 })}\n`);
  const answer = await send({ id: "after-cancel", cmd: "status" });
  assert.equal(answer.id, "after-cancel");
  assert.equal(answer.ok, true, JSON.stringify(answer));
});

await check("unknown commands are refused", async () => {
  assert.equal(code(await send({ id: 2, cmd: "warp_pointer" })), "UNKNOWN_COMMAND");
});

await check("the clipboard is never handed out; paste is the way to use it", async () => {
  const answer = await send({ id: 3, cmd: "clipboard", args: { window_id: 1 } });
  assert.equal(code(answer), "BACKGROUND_UNSUPPORTED");
  assert.match(answer.error.message, /paste/);
});

await check("list_apps names Finder as a warn-gated file manager", async () => {
  const answer = await send({ id: 4, cmd: "list_apps", args: { query: "finder" } });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const finder = answer.result.apps.find((app) => app.app_id === "com.apple.finder");
  assert.ok(finder, "Finder is listed");
  assert.equal(finder.app_class, "file-manager");
});

let windows = [];
await check("list_windows works without permissions", async () => {
  const answer = await send({ id: 5, cmd: "list_windows" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  windows = answer.result.windows;
  console.log(`# ${windows.length} windows`);
});

await check("windows that do not exist are refused before anything else", async () => {
  for (const cmd of ["get_window_state", "click", "type_text", "press_key", "drag", "paste", "select_text", "focus_window"]) {
    const answer = await send({ id: 6, cmd, args: { window_id: 4_000_000_000, x: 1, y: 1, text: "a", keys: "a" } });
    assert.equal(code(answer), "NO_SUCH_WINDOW", cmd);
  }
});

await check("blocked apps are never launched", async () => {
  assert.equal(code(await send({ id: 7, cmd: "launch_app", args: { app_id: "com.apple.keychainaccess" } })), "APP_BLOCKED");
});

await check("without permissions, actions ask for them instead of acting", async () => {
  const usable = windows.find((window) => !window.block_reason);
  if (globalThis.permissions.accessibility || !usable) {
    console.log("# skipped: Accessibility is granted, or there is no window");
    return;
  }
  const answer = await send({ id: 8, cmd: "click", args: { window_id: usable.window_id, x: 1, y: 1 } });
  assert.equal(code(answer), "PERMISSION_REQUIRED", JSON.stringify(answer));
  const state = await send({ id: 9, cmd: "get_window_state", args: { window_id: usable.window_id, include_tree: false } });
  if (!globalThis.permissions.screen_recording) assert.equal(code(state), "PERMISSION_REQUIRED", JSON.stringify(state));
});

await check("it exits when Klein closes its stdin", async () => {
  child.stdin.end();
  const result = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000))]);
  assert.deepEqual(result, { code: 0, signal: null });
});

await check("permissions belong to Klein Computer itself, not to whoever started it", async () => {
  // Without the disclaim, macOS would judge the helper by its responsible
  // process (here the CI runner, in Klein's case Klein.app).
  const inherited = spawn(path, [], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, KLEIN_COMPUTER_NO_DISCLAIM: "1" } });
  const line = await new Promise((resolve, reject) => {
    createInterface({ input: inherited.stdout }).once("line", resolve);
    inherited.once("error", reject);
    inherited.stdin.write(`${JSON.stringify({ id: 1, cmd: "status" })}\n`);
  });
  inherited.stdin.end();
  const theirs = JSON.parse(line).result;
  const ours = globalThis.permissions;
  console.log(`# responsible process: accessibility=${theirs.accessibility} screen_recording=${theirs.screen_recording}`);
  if (!theirs.accessibility && !theirs.screen_recording) {
    console.log("# skipped: the responsible process has no grants either, so this cannot tell them apart");
    return;
  }
  // The responsible process has grants the helper has not been given: the helper is judged on its own.
  assert.ok(
    (theirs.accessibility && !ours.accessibility) || (theirs.screen_recording && !ours.screen_recording),
    "the helper got its parent's permissions",
  );
});

/** Runs the helper with `env` added, sends one status request, and reports how it ended. */
async function runWith(env) {
  const other = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  let stdout = "";
  let stderr = "";
  other.stdout.on("data", (chunk) => (stdout += chunk));
  other.stderr.on("data", (chunk) => (stderr += chunk));
  other.stdin.on("error", () => {});
  other.stdin.write(`${JSON.stringify({ id: 1, cmd: "status" })}\n`);
  // Give an accepted helper time to answer before closing its stdin, which ends it.
  const done = new Promise((resolve) => other.on("exit", (code) => resolve(code)));
  const first = await Promise.race([done, new Promise((resolve) => setTimeout(() => resolve("running"), 5_000))]);
  other.stdin.end();
  const code = first === "running" ? await done : first;
  return { code, stdout, stderr };
}

// A signed helper serves only Klein's main process (and its own disclaimed
// re-exec). This ad-hoc build skips that check unless it is handed a test
// requirement, which a helper with a team ignores.
await check("a launcher that fails the code requirement gets nothing", async () => {
  const result = await runWith({ KLEIN_COMPUTER_TEST_LAUNCHER_REQUIREMENT: 'identifier "com.example.nobody" and anchor apple' });
  assert.equal(result.code, 77, JSON.stringify(result));
  assert.equal(result.stdout, "", "it answered a request");
  assert.match(result.stderr, /refusing to run: the process that started it \(\d+\) is not the test requirement/);
});

await check("setting KLEIN_COMPUTER_DISCLAIMED by hand does not skip the check", async () => {
  // The disclaimed path demands that the parent is the helper itself; here it is node.
  const result = await runWith({ KLEIN_COMPUTER_DISCLAIMED: "1", KLEIN_COMPUTER_TEST_LAUNCHER_REQUIREMENT: "anchor apple generic" });
  assert.equal(result.code, 77, JSON.stringify(result));
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /is not Klein Computer itself/);
});

await check("a launcher that meets the requirement is served, through the disclaimed re-exec", async () => {
  // node's own designated requirement, which node meets by definition.
  let requirement;
  try {
    const { stderr, stdout } = await promisify(execFile)("codesign", ["-d", "-r-", process.execPath]);
    requirement = `${stdout}${stderr}`.match(/designated => (.+)/)?.[1]?.trim();
  } catch {}
  if (!requirement) {
    console.log("# skipped: this node is not signed, so it has no requirement to meet");
    return;
  }
  console.log(`# launcher requirement: ${requirement}`);
  const result = await runWith({ KLEIN_COMPUTER_TEST_LAUNCHER_REQUIREMENT: requirement });
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(JSON.parse(result.stdout.split("\n")[0]).ok, true, result.stdout);
});

console.log(`1..${step}`);
