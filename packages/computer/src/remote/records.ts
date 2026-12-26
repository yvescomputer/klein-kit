/** One binary frame of `encodeRemoteVideo`'s layout. */
export const VIDEO_RECORD = 1;
/** One JSON message. */
export const MESSAGE_RECORD = 2;

const HEADER = 5;
/** Far above any frame or cursor picture: more means the stream is out of step. */
const MAX_RECORD = 64 * 1024 * 1024;

/**
 * Splits a helper's stdout into its records (u8 kind, u32 BE length, payload).
 * A record that arrived in one chunk is handed out as a view of it; only one
 * spread over several is copied, once.
 */
export class RecordReader {
  #chunks: Buffer[] = [];
  #size = 0;
  /** Bytes the next step needs: a header, or a header with its payload. */
  #need = HEADER;

  constructor(readonly onRecord: (kind: number, payload: Buffer) => void) {}

  /** False when what came can't be records; the stream is of no use then. */
  push(chunk: Buffer): boolean {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    while (this.#size >= this.#need) {
      const all = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks, this.#size);
      this.#chunks = [all];
      const length = all.readUInt32BE(1);
      if (length > MAX_RECORD || (all[0] !== VIDEO_RECORD && all[0] !== MESSAGE_RECORD)) return false;
      this.#need = HEADER + length;
      if (this.#size < this.#need) break;
      const rest = all.subarray(this.#need);
      const payload = all.subarray(HEADER, this.#need);
      this.#chunks = rest.length > 0 ? [rest] : [];
      this.#size = rest.length;
      this.#need = HEADER;
      this.onRecord(all[0]!, payload);
    }
    return true;
  }
}
