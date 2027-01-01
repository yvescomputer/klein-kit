import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AcpRecord } from "./protocol.js";

/**
 * What a swarm keeps on disk, as Antigravity's own Swarm pane reads it. The
 * coordinator is the conversation the user talks to; the folder is in its own:
 *
 * - `members.json`: the title and everyone in it, each with a conversation.
 * - `board.jsonl`: every post, one per line, in order.
 */
export function swarmDir(brainDir: string, conversationId: string): string {
  return join(brainDir, conversationId, ".system_generated", "swarm");
}

export interface SwarmMember {
  name: string;
  conversationId: string;
  model?: string;
  killed: boolean;
}

export interface SwarmRoster {
  title?: string;
  /** The workers; the coordinator is the session itself. */
  members: SwarmMember[];
}

/** Reads the roster when it changed since the last call. */
export class SwarmRosterFile {
  readonly #path: string;
  #seen: string | undefined;

  constructor(dir: string) {
    this.#path = join(dir, "members.json");
  }

  read(): { roster: SwarmRoster; raw: AcpRecord } | undefined {
    try {
      const { mtimeMs, size } = statSync(this.#path);
      const stamp = `${mtimeMs}:${size}`;
      if (stamp === this.#seen) return undefined;
      const raw: unknown = JSON.parse(readFileSync(this.#path, "utf8"));
      if (!isObject(raw)) return undefined;
      this.#seen = stamp;
      return { roster: parseRoster(raw), raw };
    } catch {
      // Not there yet, or caught half written: the next look finds it whole.
      return undefined;
    }
  }
}

export function parseRoster(raw: AcpRecord): SwarmRoster {
  const members: SwarmMember[] = [];
  for (const [name, value] of Object.entries(isObject(raw["members"]) ? raw["members"] : {})) {
    if (!isObject(value) || value["role"] === "coordinator" || name === "coordinator") continue;
    const conversationId = text(value["conversation_id"]);
    // The id goes into a path.
    if (conversationId === undefined || !/^[\w-]+$/.test(conversationId)) continue;
    const model = text(value["model"]);
    members.push({ name, conversationId, killed: value["killed"] === true, ...(model !== undefined ? { model } : {}) });
  }
  const title = text(raw["title"]);
  return { members, ...(title !== undefined ? { title } : {}) };
}

export interface SwarmPost {
  author: string;
  text: string;
  at: number;
  /** The coordinator's brief for the worker of this name. */
  briefFor?: string;
}

export function parsePost(line: AcpRecord): SwarmPost | undefined {
  const author = text(line["agent"]);
  const body = text(line["text"]);
  if (author === undefined || body === undefined) return undefined;
  // The board has the machine's own time without saying so, as Antigravity's pane takes it.
  const time = Date.parse((text(line["time"]) ?? "").replace(" ", "T"));
  const at = Number.isFinite(time) ? time : Date.now();
  const brief = line["kind"] === "brief" ? /^@([\w-]+)\s+([\s\S]+)$/.exec(body) : null;
  return brief !== null ? { author, text: brief[2]!, at, briefFor: brief[1]! } : { author, text: body, at };
}

/**
 * Whether a worker is at work, from its transcript: it sleeps once its turn
 * ended on a reply without a tool call, or on a batch of calls with
 * `swarm_wait` among them, and wakes with the next step.
 */
export class WorkerRun {
  #batch: string[] = [];
  #waits = false;
  waiting = false;

  step(entry: AcpRecord): void {
    const type = entry["type"];
    if (type === "PLANNER_RESPONSE") {
      const calls = Array.isArray(entry["tool_calls"]) ? entry["tool_calls"].filter(isObject) : [];
      this.#batch = calls.map((call) => text(call["name"]) ?? "");
      this.#waits = false;
      this.waiting = calls.length === 0;
    } else if (type === "GENERIC") {
      const name = this.#batch.shift();
      if (name === "swarm_wait" && entry["status"] === "DONE") this.#waits = true;
      if (this.#batch.length === 0 && this.#waits) this.waiting = true;
    } else if (this.waiting) {
      this.waiting = false;
    }
  }
}

const isObject = (value: unknown): value is AcpRecord => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);
