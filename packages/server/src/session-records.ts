import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PermissionMode, ProviderId } from "@klein-kit/core";
import { PROVIDER_IDS } from "@klein-kit/core";

/**
 * What it takes to bring a hosted session back after its agent was closed
 * (idle, a restart): the agent's own conversation id and how it was started.
 */
export interface SessionRecord {
  sessionId: string;
  provider: ProviderId;
  nativeSessionId?: string;
  cwd?: string;
  additionalDirectories?: string[];
  model?: string;
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
  title?: string;
  /** ms since epoch. */
  createdAt: number;
  updatedAt: number;
  /** Set once the agent stopped (closed, idle, error or a server restart). */
  endedAt?: number;
}

/** Where a server keeps its session records between runs. */
export interface SessionRecordStore {
  load(): SessionRecord[];
  save(records: SessionRecord[]): void | Promise<void>;
}

/** Records older than this are forgotten. */
export const RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** Most records kept, newest first. */
export const MAX_RECORDS = 300;

const MODES: readonly string[] = ["read-only", "ask", "accept-edits", "full-auto"];

function parseRecord(raw: unknown): SessionRecord | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const str = (key: string) => (typeof r[key] === "string" && r[key] !== "" ? (r[key] as string) : undefined);
  const sessionId = str("sessionId");
  const provider = str("provider");
  if (sessionId === undefined || provider === undefined || !(PROVIDER_IDS as readonly string[]).includes(provider)) return undefined;
  if (typeof r["createdAt"] !== "number" || typeof r["updatedAt"] !== "number") return undefined;
  const dirs = Array.isArray(r["additionalDirectories"])
    ? (r["additionalDirectories"] as unknown[]).filter((dir): dir is string => typeof dir === "string")
    : undefined;
  const mode = str("permissionMode");
  const optional = {
    nativeSessionId: str("nativeSessionId"),
    cwd: str("cwd"),
    additionalDirectories: dirs !== undefined && dirs.length > 0 ? dirs : undefined,
    model: str("model"),
    reasoningEffort: str("reasoningEffort"),
    permissionMode: mode !== undefined && MODES.includes(mode) ? (mode as PermissionMode) : undefined,
    title: str("title"),
    endedAt: typeof r["endedAt"] === "number" ? r["endedAt"] : undefined,
  };
  return {
    sessionId,
    provider: provider as ProviderId,
    createdAt: r["createdAt"],
    updatedAt: r["updatedAt"],
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };
}

/** Newest first, capped, and without records too old to matter. */
export function pruneRecords(records: Iterable<SessionRecord>, now = Date.now()): SessionRecord[] {
  return [...records]
    .filter((record) => now - record.updatedAt < RECORD_MAX_AGE_MS)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_RECORDS);
}

/** In memory only: sessions come back after an idle close, not after a restart. */
export function memorySessionStore(initial: SessionRecord[] = []): SessionRecordStore {
  let records = [...initial];
  return {
    load: () => [...records],
    save: (next) => {
      records = [...next];
    },
  };
}

/** A JSON file (mode 0600), written atomically and asynchronously via a serialized coalescing queue. */
export function fileSessionStore(path: string): SessionRecordStore {
  let pending: SessionRecord[] | undefined;
  let writing: Promise<void> | undefined;

  const flushLoop = async (): Promise<void> => {
    while (pending !== undefined) {
      const next = pending;
      pending = undefined;
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(next, null, 1)}\n`, { mode: 0o600 });
        await rename(temp, path);
      } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
      }
    }
  };

  return {
    load: () => {
      try {
        const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
        const list = Array.isArray(raw) ? raw : [];
        return list.map(parseRecord).filter((record): record is SessionRecord => record !== undefined);
      } catch {
        return [];
      }
    },
    save: (records) => {
      pending = [...records];
      if (writing === undefined) {
        writing = flushLoop().finally(() => {
          writing = undefined;
        });
      }
      return writing;
    },
  };
}
