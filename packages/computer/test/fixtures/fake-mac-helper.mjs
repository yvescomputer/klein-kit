#!/usr/bin/env node
// A stand-in for klein-computer-mac: answers JSON lines in order, the way the
// real helper does, with commands that misbehave on purpose. {"cancel": id}
// lines are read at once, and end a "until_cancelled" request. When stdin
// ends it finishes what it has, then exits, as the real helper does.
//
// FAKE_MAC_HELPER_ANSWERS: a file each answer is appended to, so a test sees
// answers Klein no longer reads.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });
const queue = [];
let busy = false;
let kleinPids = [];
// pid -> reason, like the real helper's suspended apps: in memory only.
const suspended = new Map();

const cancelled = new Set();
const onCancel = new Map();
const reply = (value) => {
  if (process.env.FAKE_MAC_HELPER_ANSWERS) appendFileSync(process.env.FAKE_MAC_HELPER_ANSWERS, `${JSON.stringify(value)}\n`);
  process.stdout.write(`${JSON.stringify(value)}\n`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return reply({ id: null, ok: false, error: { code: "INVALID_ARGUMENT", message: "request is not JSON" } });
  }
  const { id, cmd, args = {} } = request;
  switch (cmd) {
    case "hello":
      kleinPids = args.klein_pids ?? [];
      for (const entry of args.suspended ?? []) suspended.set(entry.pid, entry.reason);
      return reply({ id, ok: true, result: { protocol: 1, version: "fake", pid: process.pid, macos: "fake", accessibility: false, screen_recording: false } });
    case "violate":
      // An action that took the user's focus.
      suspended.set(args.pid, "TextEdit came to the front");
      return reply({
        id,
        ok: false,
        error: { code: "APP_SUSPENDED", message: "Klein stopped acting on TextEdit", data: { pid: args.pid, app_id: "com.apple.TextEdit", reason: "TextEdit came to the front" } },
      });
    case "act":
      if (suspended.has(args.pid)) {
        return reply({
          id,
          ok: false,
          error: { code: "APP_SUSPENDED", message: "suspended", data: { pid: args.pid, app_id: "com.apple.TextEdit", reason: suspended.get(args.pid) } },
        });
      }
      return reply({ id, ok: true, result: { route: "accessibility" } });
    case "resume":
      if (args.pid === undefined) suspended.clear();
      else suspended.delete(args.pid);
      return reply({ id, ok: true, result: { protocol: 1, version: "fake", accessibility: false, screen_recording: false, suspended: [...suspended.keys()] } });
    case "echo":
      return reply({ id, ok: true, result: { args, kleinPids } });
    case "fail":
      return reply({ id, ok: false, error: { code: args.code, message: args.message ?? "failed" } });
    case "slow":
      await sleep(args.ms ?? 50);
      return reply({ id, ok: true, result: { slept: args.ms } });
    case "hang":
      return new Promise(() => {});
    case "stubborn":
      // Never answers, and never exits by itself either.
      setInterval(() => {}, 1000);
      return new Promise(() => {});
    case "until_cancelled":
      // Runs until Klein cancels it, then answers as the helper does for a stopped action.
      if (!cancelled.has(id)) await new Promise((resolve) => onCancel.set(id, resolve));
      if (args.violate) {
        suspended.set(args.violate, "TextEdit came to the front");
        return reply({
          id,
          ok: false,
          error: { code: "APP_SUSPENDED", message: "Klein stopped acting on TextEdit", data: { pid: args.violate, app_id: "com.apple.TextEdit", reason: "TextEdit came to the front" } },
        });
      }
      return reply({ id, ok: false, error: { code: "FAILED", message: "stopped" } });
    case "cancelled":
      return reply({ id, ok: true, result: { cancelled: [...cancelled] } });
    case "crash":
      process.stderr.write("fake helper: crashing on purpose\n");
      process.exit(3);
      break;
    case "null_id":
      return reply({ id: null, ok: false, error: { code: "INVALID_ARGUMENT", message: "could not read that" } });
    case "garbage":
      return process.stdout.write("this is not json\n");
    case "split":
      // One answer across two writes, then two answers in one write.
      process.stdout.write(`{"id":${id},"ok":tr`);
      await sleep(20);
      return process.stdout.write(`ue,"result":{"part":1}}\n`);
    default:
      return reply({ id, ok: false, error: { code: "UNKNOWN_COMMAND", message: `unknown command ${cmd}` } });
  }
}

async function drain() {
  if (busy) return;
  busy = true;
  while (queue.length > 0) await handle(queue.shift());
  busy = false;
}

lines.on("line", (line) => {
  const cancel = /^\{"cancel":(\d+)\}$/.exec(line.trim());
  if (cancel) {
    cancelled.add(Number(cancel[1]));
    onCancel.get(Number(cancel[1]))?.();
    return;
  }
  queue.push(line);
  void drain();
});
// stdin ended: nothing more comes, and the process exits once the request under way is done.
lines.on("close", () => {});
