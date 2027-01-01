import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** What one read takes at most; a long transcript is caught up with over several. */
const MAX_READ = 4 * 1024 * 1024;

/**
 * Reads the complete JSON lines added to a file since the last read. What
 * isn't there yet, or is only half written, comes with a later one.
 */
export class JsonLinesTail {
  readonly #path: string;
  #offset = 0;
  #rest: Buffer = Buffer.alloc(0);

  constructor(path: string) {
    this.#path = path;
  }

  read(): Record<string, unknown>[] {
    let file: number;
    try {
      file = openSync(this.#path, "r");
    } catch {
      return [];
    }
    try {
      const records: Record<string, unknown>[] = [];
      for (;;) {
        const length = Math.min(fstatSync(file).size - this.#offset, MAX_READ);
        if (length <= 0) return records;
        const chunk = Buffer.allocUnsafe(length);
        const count = readSync(file, chunk, 0, length, this.#offset);
        if (count === 0) return records;
        this.#offset += count;
        const bytes = Buffer.concat([this.#rest, chunk.subarray(0, count)]);
        const end = bytes.lastIndexOf(0x0a);
        this.#rest = bytes.subarray(end + 1);
        if (end < 0) continue;
        for (const line of bytes.toString("utf8", 0, end).split("\n")) {
          if (line.trim() === "") continue;
          try {
            const value: unknown = JSON.parse(line);
            if (value !== null && typeof value === "object" && !Array.isArray(value)) records.push(value as Record<string, unknown>);
          } catch {
            // Not a line of ours to judge: the ones after it still count.
          }
        }
      }
    } catch {
      return [];
    } finally {
      closeSync(file);
    }
  }
}
