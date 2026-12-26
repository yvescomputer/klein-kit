#!/usr/bin/env node
// Stands in for klein-screen: speaks its protocol (docs/remote-control-internals.md)
// and writes down what it was told, in $FAKE_DIR. No screen, no input.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const { FAKE_DIR: dir, FAKE_CRASH: crash, FAKE_LOCKED: lockedAtStart, FAKE_UNAVAILABLE: unavailable, FAKE_STOP_MS: stopMs = "0", FAKE_SOMEONE: someone } = process.env;
const args = process.argv.slice(2);
const note = (line) => appendFileSync(join(dir, "told"), `${JSON.stringify(line)}\n`);
const record = (kind, payload) => {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  process.stdout.write(Buffer.concat([head, payload]));
};
const say = (message) => record(2, Buffer.from(JSON.stringify(message)));

const displays = [
  { id: "ONE", name: "One", width: 1280, height: 720, scale: 2, primary: true },
  { id: "TWO", name: "Two", width: 800, height: 600, scale: 1, primary: false },
];
let locked = lockedAtStart === "1";
const status = (display) => ({
  t: "status", platform: args.includes("--remote-screen") ? "macos" : "linux", locked, displays,
  ...(unavailable ? { available: false, unavailable, message: "No display is connected." } : { available: true, display, cursor: false }),
});

note({ run: args, pid: process.pid });
if (args.includes("--status")) {
  say(status());
  process.exit(0);
}

let credit = 0, kbps = 0, key = true, seq = 0, started = false;
/** "always", or the name of the command that kills it, once. */
const dies = (on) => {
  if (crash === "always" ? on !== "start" : crash !== on || existsSync(join(dir, "crashed"))) return;
  writeFileSync(join(dir, "crashed"), "");
  process.stderr.write("something broke\n");
  process.kill(process.pid, "SIGKILL");
};
setInterval(() => {
  if (!started || credit <= 0) return;
  credit--;
  const frame = Buffer.alloc(16 + Math.max(20, Math.round((kbps * 1000) / 8 / 60)));
  frame[0] = 1;
  frame[1] = key ? 1 : 0;
  frame.writeUInt32BE(++seq, 4);
  frame.writeUInt32BE(Math.round(performance.now()), 8);
  frame.writeUInt16BE(1280, 12);
  frame.writeUInt16BE(720, 14);
  key = false;
  record(1, frame);
  if (seq === 5) dies("frame");
}, 16);

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  note(m);
  if (m.t === "start") {
    started = true;
    say(status(m.display ?? "ONE"));
    dies("start");
  } else if (m.t === "credit") credit += m.n;
  else if (m.t === "bitrate") kbps = m.kbps;
  else if (m.t === "refresh") key = true;
  else if (m.t === "stop") setTimeout(() => process.exit(0), Number(stopMs));
  else if (m.t === "wake" && someone) {
    // Whoever sits there unlocks it.
    locked = false;
    say({ t: "state", locked });
  } else if (m.t === "text") {
    dies("text");
    say({ t: "typed", id: m.id, ok: true });
  } else if (m.t === "unlock") {
    locked = false;
    say({ t: "state", locked });
    say({ t: "unlocked", id: m.id, ok: true });
  }
}).on("close", () => setTimeout(() => process.exit(0), Number(stopMs)));
