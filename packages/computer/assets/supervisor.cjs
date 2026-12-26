// Klein Computer: the dead-man switch of one Klein's agent desktops.
//
// A nested Hyprland is a child of the user's compositor, not of Klein, so an
// agent desktop outlives a Klein that crashed, was SIGKILLed or quit without
// stopping it: hidden, still rendering, with nobody moving its stray windows
// off the user's screen or killing it before a hang earns the user a focused
// "not responding" dialog. Klein runs this next to it (src/supervisor.ts),
// holding the write end of its stdin. Whatever way Klein ends, the kernel
// closes that end, and this ends every process carrying Klein's owner token,
// compositors first, then exits.
//
// stdin: one JSON line {"owner": "<token>", "procRoot"?: "/proc",
// "graceMs"?: 2000}, then optionally "release": Klein has stopped all its
// desktops and lets this go without ending anything. stdout: "ready".
//
// Self-contained (Node built-ins only): Klein runs it with `-e`, from
// Electron's own binary, so it needs no file of its own on disk.

"use strict";

const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const DESKTOP_MARKER = "KLEIN_COMPUTER_DESKTOP";
const OWNER_MARKER = "KLEIN_COMPUTER_OWNER";

process.title = "klein-computer-supervisor";
// Ctrl-C in Klein's terminal, or the terminal closing, reaches the whole
// process group; Klein decides whether it ends, and its end reaches here.
process.on("SIGINT", () => {});
process.on("SIGHUP", () => {});

let config;
let done = false;

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (config === undefined) {
    config = JSON.parse(line);
    if (typeof config.owner !== "string" || config.owner === "") throw new Error("no owner");
    process.stdout.write("ready\n");
  } else if (line === "release") {
    done = true;
    process.exit(0);
  }
});
lines.on("close", () => void end());
process.stdin.on("error", () => void end());
// SIGTERM is asked of this process alone: do what it is here for.
process.on("SIGTERM", () => void end());

async function end() {
  if (done) return;
  done = true;
  if (config !== undefined) await reap(config);
  process.exit(0);
}

/** Ends every process of the owner's desktops; a few rounds, for anything forked meanwhile. */
async function reap({ owner, procRoot = "/proc", graceMs = 2000 }) {
  for (let round = 0; round < 3; round++) {
    const victims = scan(procRoot, owner);
    if (victims.length === 0) return;
    const compositors = victims.filter((entry) => entry.comm === "Hyprland");
    send(procRoot, compositors, "SIGTERM");
    await waitGone(procRoot, compositors, 1000);
    send(procRoot, victims, "SIGTERM");
    await waitGone(procRoot, victims, graceMs);
    send(procRoot, victims, "SIGKILL");
    await waitGone(procRoot, victims, 500);
  }
}

function scan(procRoot, owner) {
  let entries;
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const env = readEnviron(join(procRoot, entry, "environ"));
    if (!env || !env.has(DESKTOP_MARKER) || env.get(OWNER_MARKER) !== owner) continue;
    const start = liveStartTime(procRoot, entry);
    if (start === undefined) continue;
    let comm = "";
    try {
      comm = readFileSync(join(procRoot, entry, "comm"), "utf8").trim();
    } catch {
      // Gone meanwhile.
    }
    found.push({ pid: Number(entry), start, comm });
  }
  return found;
}

function readEnviron(path) {
  try {
    const env = new Map();
    for (const item of readFileSync(path, "utf8").split("\0")) {
      const eq = item.indexOf("=");
      if (eq > 0) env.set(item.slice(0, eq), item.slice(eq + 1));
    }
    return env;
  } catch {
    return undefined;
  }
}

/** Field 22 of /proc/<pid>/stat; undefined once it exited (a zombie included). */
function liveStartTime(procRoot, pid) {
  try {
    const stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" || fields[0] === "X" ? undefined : fields[19];
  } catch {
    return undefined;
  }
}

// Checked again right before every signal, so a recycled pid is never hit.
const running = (procRoot, entry) => liveStartTime(procRoot, entry.pid) === entry.start;

function send(procRoot, entries, signal) {
  for (const entry of entries) {
    if (!running(procRoot, entry)) continue;
    try {
      process.kill(entry.pid, signal);
    } catch {
      // Already gone.
    }
  }
}

async function waitGone(procRoot, entries, ms) {
  const deadline = Date.now() + ms;
  while (entries.some((entry) => running(procRoot, entry)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
