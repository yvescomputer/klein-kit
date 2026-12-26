/**
 * Zero-quadratic O(N) newline-delimited stream splitter.
 *
 * Partial lines arriving across many small chunks are accumulated in a chunk
 * array and joined once when `\n` arrives, avoiding repeated O(N^2) string
 * concatenation + indexOf(0) rescans on multi-megabyte lines. Multi-line
 * burst chunks are scanned forward with a cursor index rather than slicing
 * the remaining tail on every line.
 */
export class LineSplitter {
  readonly #parts: string[] = [];

  /** Feed one decoded UTF-8 chunk and invoke `onLine` for every complete line. */
  push(chunk: string, onLine: (line: string) => void): void {
    if (chunk.length === 0) return;
    let nl = chunk.indexOf("\n");
    if (nl < 0) {
      this.#parts.push(chunk);
      return;
    }

    if (this.#parts.length > 0) {
      if (nl > 0) this.#parts.push(chunk.slice(0, nl));
      const first = this.#parts.length === 1 ? this.#parts[0]! : this.#parts.join("");
      this.#parts.length = 0;
      onLine(first);
    } else {
      onLine(chunk.slice(0, nl));
    }

    let start = nl + 1;
    while ((nl = chunk.indexOf("\n", start)) >= 0) {
      onLine(chunk.slice(start, nl));
      start = nl + 1;
    }

    if (start < chunk.length) {
      this.#parts.push(chunk.slice(start));
    }
  }

  /** Feed one decoded UTF-8 chunk and return all complete lines (optionally stripping trailing `\r`). */
  pushCollect(chunk: string, stripCarriageReturn = false): string[] {
    const lines: string[] = [];
    if (chunk.length === 0) return lines;
    let nl = chunk.indexOf("\n");
    if (nl < 0) {
      this.#parts.push(chunk);
      return lines;
    }

    if (this.#parts.length > 0) {
      if (nl > 0) this.#parts.push(chunk.slice(0, nl));
      const first = this.#parts.length === 1 ? this.#parts[0]! : this.#parts.join("");
      this.#parts.length = 0;
      lines.push(stripCarriageReturn && first.endsWith("\r") ? first.slice(0, -1) : first);
    } else {
      const end = stripCarriageReturn && nl > 0 && chunk.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      lines.push(chunk.slice(0, end));
    }

    let start = nl + 1;
    while ((nl = chunk.indexOf("\n", start)) >= 0) {
      const end = stripCarriageReturn && nl > start && chunk.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      lines.push(chunk.slice(start, end));
      start = nl + 1;
    }

    if (start < chunk.length) {
      this.#parts.push(chunk.slice(start));
    }
    return lines;
  }

  /** Flush any trailing unterminated bytes buffered at stream end. */
  flush(onLine: (line: string) => void): void {
    if (this.#parts.length === 0) return;
    const rest = this.#parts.length === 1 ? this.#parts[0]! : this.#parts.join("");
    this.#parts.length = 0;
    if (rest.length > 0) onLine(rest);
  }

  /** Return and clear any trailing unterminated line (or undefined if empty). */
  takeRemainder(stripCarriageReturn = false): string | undefined {
    if (this.#parts.length === 0) return undefined;
    const rest = this.#parts.length === 1 ? this.#parts[0]! : this.#parts.join("");
    this.#parts.length = 0;
    if (rest.length === 0) return undefined;
    return stripCarriageReturn && rest.endsWith("\r") ? rest.slice(0, -1) : rest;
  }

  /** Discard any buffered partial line. */
  clear(): void {
    this.#parts.length = 0;
  }
}

/**
 * Bounded rolling tail buffer for stderr / diagnostic output.
 * Avoids O(N * limit) string slicing on every incoming chunk by retaining
 * chunks and compacting only when buffered bytes exceed `2 * limit`.
 */
export class TailBuffer {
  readonly #limit: number;
  #chunks: string[] = [];
  #total = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  append(chunk: string): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.#limit) {
      this.#chunks = [chunk.slice(-this.#limit)];
      this.#total = this.#limit;
      return;
    }
    this.#chunks.push(chunk);
    this.#total += chunk.length;
    if (this.#total > this.#limit * 2) {
      this.#compact();
    }
  }

  toString(): string {
    if (this.#chunks.length === 0) return "";
    if (this.#total > this.#limit) this.#compact();
    if (this.#chunks.length === 1) return this.#chunks[0]!;
    const joined = this.#chunks.join("");
    this.#chunks = [joined];
    this.#total = joined.length;
    return joined;
  }

  clear(): void {
    this.#chunks = [];
    this.#total = 0;
  }

  #compact(): void {
    const joined = this.#chunks.join("");
    const trimmed = joined.length > this.#limit ? joined.slice(-this.#limit) : joined;
    this.#chunks = trimmed.length > 0 ? [trimmed] : [];
    this.#total = trimmed.length;
  }
}
