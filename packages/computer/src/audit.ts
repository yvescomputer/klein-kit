// One local JSONL file per chat records permission and outcome metadata.
// Never persist tool payloads, including text, keys, URLs, paths or selections.
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ComputerErrorCode } from "./bridge-protocol.js";

export interface AuditEntry {
  /** ISO time the call started. */
  at: string;
  chat: string;
  tool: string;
  /** Allowlisted non-content controls only. */
  args: Record<string, unknown>;
  /** The app and window it acted on, when there was one. */
  app?: string;
  window?: string;
  /** What policy and the user decided, e.g. "allowed", "denied", "blocked", "approved", "auto-approved". */
  decision?: string;
  /** Who decided: Klein's settings, this chat's earlier answer, what the user asked for in the chat, the user now, or a hard rule. */
  approver?: "settings" | "chat" | "request" | "user" | "policy" | "mode";
  /** What happened on the way, e.g. that the agent brought a window to the front (macOS). */
  note?: string;
  ok: boolean;
  error?: ComputerErrorCode;
  /** Wall time of the call, including any wait for the user. */
  ms: number;
}

/** Keep a closed set of non-content switches, even for malformed calls. */
export function auditArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["include_screenshot", "force", "show"]) {
    if (typeof args[key] === "boolean") out[key] = args[key];
  }
  if (args.button === "left" || args.button === "right" || args.button === "middle") out.button = args.button;
  if (args.count === 1 || args.count === 2 || args.count === 3) out.count = args.count;
  return out;
}

/** A chat id as a file name: kept when it is plain (Klein's are UUIDs), hashed otherwise. */
export function auditFileName(chatId: string): string {
  return /^[A-Za-z0-9-]{1,64}$/.test(chatId) ? `${chatId}.jsonl` : `${createHash("sha256").update(chatId).digest("hex").slice(0, 32)}.jsonl`;
}

export class AuditLog {
  readonly dir: string;
  /** Appends per file, in order. */
  readonly #chains = new Map<string, Promise<void>>();

  constructor(dir: string) {
    this.dir = dir;
  }

  pathFor(chatId: string): string {
    return join(this.dir, auditFileName(chatId));
  }

  write(entry: AuditEntry): Promise<void> {
    const path = this.pathFor(entry.chat);
    // Do not serialize unexpected fields from the caller, helper or a future
    // version of AuditEntry. A helper note can contain a full window title.
    const { at, chat, tool, app, window, decision, approver, ok, error, ms } = entry;
    const note = entry.note?.startsWith("Brought the window to the front")
      ? "Brought the window to the front."
      : entry.note?.startsWith("Waited ") ? "Waited for the user to pause." : undefined;
    const record: AuditEntry = {
      at, chat, tool, ok, ms, args: auditArgs(entry.args),
      ...(app && /^[a-z0-9._:-]{1,255}$/i.test(app) ? { app } : {}),
      ...(window && /^(?:a[0-9]+:[0-9]+|u:0x[0-9a-f]+|m:[0-9]+)$/.test(window) ? { window } : {}),
      ...(decision ? { decision } : {}),
      ...(approver ? { approver } : {}),
      ...(error ? { error } : {}),
      ...(note ? { note } : {}),
    };
    const next = (this.#chains.get(path) ?? Promise.resolve())
      .then(async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await appendFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      })
      .catch(() => console.warn("klein computer: could not write the audit log"));
    this.#chains.set(path, next);
    return next;
  }

  /** Resolves once every entry written so far is on disk. */
  async flush(): Promise<void> {
    await Promise.all(this.#chains.values());
  }

  /** A chat's entries, oldest first. */
  async read(chatId: string): Promise<AuditEntry[]> {
    const text = await readFile(this.pathFor(chatId), "utf8").catch(() => "");
    return text
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as AuditEntry];
        } catch {
          return [];
        }
      });
  }
}
