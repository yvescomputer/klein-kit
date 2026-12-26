// Who is on the other end of a loopback TCP connection, and whether it is the
// agent a token was issued to. On macOS the klein-computer tools are served
// over HTTP on 127.0.0.1 (mcp-http.ts), and the helper behind them holds Klein
// Computer's Accessibility and Screen Recording grants: a URL token alone would
// lend those to any process of the user's that reads it (an agent's argv shows
// it). Being started by Klein is not enough either: the Run panel's commands,
// and the terminal and editor Klein opens, are Klein's children too. So the
// server asks which process holds the connection's client end (lsof), and
// serves a token only to the agent Klein started with it and what that agent
// runs.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { Socket } from "node:net";

/** Absolute paths only: the PATH Klein was started with is not trusted to pick these. */
const LSOF = ["/usr/sbin/lsof", "/usr/bin/lsof"];
const PS = ["/bin/ps", "/usr/bin/ps"];

function run(candidates: readonly string[], args: readonly string[]): Promise<string> {
  const command = candidates.find((path) => existsSync(path));
  if (!command) return Promise.reject(new Error(`none of ${candidates.join(", ")} exists`));
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      // lsof exits 1 when some process could not be read, with what it could read on stdout.
      if (error && !stdout) reject(error);
      else resolve(stdout);
    });
  });
}

/** The processes holding the client end of the loopback connection from `remotePort` to `localPort`. */
export async function loopbackClients(localPort: number, remotePort: number): Promise<number[]> {
  const out = await run(LSOF, ["-nP", `-iTCP@127.0.0.1:${remotePort}`, "-sTCP:ESTABLISHED", "-Fpn"]);
  const clientEnd = `127.0.0.1:${remotePort}->127.0.0.1:${localPort}`;
  const pids = new Set<number>();
  let pid: number | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && line.slice(1) === clientEnd && pid !== undefined && Number.isInteger(pid)) pids.add(pid);
  }
  return [...pids];
}

/** Every process's parent, from ps. */
export async function parents(): Promise<Map<number, number>> {
  const out = await run(PS, ["-ax", "-o", "pid=,ppid="]);
  const map = new Map<number, number>();
  for (const line of out.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid)) map.set(pid!, ppid!);
  }
  return map;
}

/** Whether `pid` is `ancestor` or one of its descendants. */
export function descendsFrom(pid: number, ancestor: number, parentOf: Map<number, number>): boolean {
  const seen = new Set<number>();
  for (let current: number | undefined = pid; current !== undefined && current > 0 && !seen.has(current); current = parentOf.get(current)) {
    if (current === ancestor) return true;
    seen.add(current);
  }
  return false;
}

/**
 * A check for McpHttpServer's `peer`: the connection's client end is held by
 * the token's agent or its descendants, and by nothing else. `agent` gives
 * that process for a token's binding (the agent CLI Klein started with it),
 * or is one pid for every token. Fails closed: a connection whose client
 * Klein cannot find, or a token whose agent it does not know, is refused.
 */
export function startedBy<T>(agent: number | ((binding: T) => number | undefined)): (socket: Socket, binding: T) => Promise<boolean> {
  return async (socket, binding) => {
    const ancestor = typeof agent === "number" ? agent : agent(binding);
    if (ancestor === undefined || !Number.isInteger(ancestor) || ancestor <= 0) return false;
    if (socket.remoteAddress !== "127.0.0.1" || socket.localPort === undefined || socket.remotePort === undefined) return false;
    try {
      const clients = await loopbackClients(socket.localPort, socket.remotePort);
      if (clients.length === 0) return false;
      const parentOf = await parents();
      return clients.every((pid) => descendsFrom(pid, ancestor, parentOf));
    } catch {
      return false;
    }
  };
}
