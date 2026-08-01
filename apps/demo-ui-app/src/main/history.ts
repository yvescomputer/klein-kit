import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HistoryEntry } from "../shared/ipc.js";

/** Tiny JSON-file store for past conversations, kept in Electron's userData dir. */
export class HistoryStore {
  private readonly file: string;
  private entries: HistoryEntry[] = [];

  constructor(userDataDir: string) {
    this.file = join(userDataDir, "sessions.json");
    try {
      this.entries = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      this.entries = [];
    }
  }

  list(): HistoryEntry[] {
    return [...this.entries].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): HistoryEntry | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  upsert(entry: HistoryEntry): void {
    const index = this.entries.findIndex((existing) => existing.id === entry.id);
    if (index === -1) this.entries.push(entry);
    else this.entries[index] = entry;
    this.save();
  }

  delete(id: string): void {
    this.entries = this.entries.filter((entry) => entry.id !== id);
    this.save();
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.entries, null, 2));
  }
}
