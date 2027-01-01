import { TERMINAL_ALIVE_MS, TERMINAL_USED_EVERY } from "@klein-kit/protocol";
import type { OpName, OpParams, OpResult, TerminalInputFrame, TerminalOps, TerminalOutputFrame, TerminalSize } from "@klein-kit/protocol";
import { RemoteError } from "./errors.js";

export type TerminalOutput = TerminalOps["terminal.read"]["result"];

/** A shell on the server's computer. It ends with the connection. */
export interface RemoteTerminal {
  readonly id: string;
  readonly shell: string;
  readonly cwd: string;
  /**
   * The next output, as soon as there is some. Reading again says that what
   * came before is used up, which is what keeps a flood in check. Resolves
   * with no data after ten quiet seconds. A terminal nobody reads is closed
   * within a minute. Rejects once the terminal is gone.
   */
  read(): Promise<TerminalOutput>;
  /** At most 32,768 characters. Resolves once it is on its way: a terminal that is gone says so in `read`. */
  write(data: string): Promise<void>;
  resize(size: TerminalSize): Promise<void>;
  close(): Promise<void>;
}

/** What a terminal needs from its client. */
export interface TerminalLink {
  request<O extends OpName>(op: O, params: OpParams<O>): Promise<OpResult<O>>;
  send(frame: TerminalInputFrame): void;
}

const QUIET_MS = 10_000;
/** In one read or write, UTF-16 units. */
const MAX_TEXT = 32 * 1024;

/** Asks for output again and again: what servers without "terminal-stream" know. */
export function polledTerminal({ id, shell, cwd }: TerminalOps["terminal.open"]["result"], link: TerminalLink): RemoteTerminal {
  return {
    id, shell, cwd,
    read: () => link.request("terminal.read", { id }),
    write: async (data) => { await link.request("terminal.write", { id, data }); },
    resize: async ({ cols, rows }) => { await link.request("terminal.resize", { id, cols, rows }); },
    close: async () => { await link.request("terminal.close", { id }); },
  };
}

/** Gets its output without asking, and says only now and then how much of it is used. */
export class StreamedTerminal implements RemoteTerminal {
  readonly id: string;
  readonly shell: string;
  readonly cwd: string;
  readonly #n: number;
  readonly #link: TerminalLink;
  #data: string[] = [];
  /** Given to the reader, who may still be at it. */
  #reading = 0;
  #used = 0;
  #saidAt = Date.now();
  #exitCode: number | undefined;
  #error: Error | undefined;
  #wake: (() => void) | undefined;

  constructor({ id, shell, cwd }: TerminalOps["terminal.open"]["result"], n: number, link: TerminalLink) {
    this.id = id;
    this.shell = shell;
    this.cwd = cwd;
    this.#n = n;
    this.#link = link;
  }

  /** From the wire. True when it was the last. */
  receive({ data, exitCode, error }: TerminalOutputFrame): boolean {
    if (data) this.#data.push(data);
    this.#exitCode = exitCode;
    if (error !== undefined) this.#error = new RemoteError("BAD_REQUEST", error);
    this.#wake?.();
    return exitCode !== undefined || error !== undefined;
  }

  /** The connection it lived on is gone. */
  lost(error: Error): void {
    if (this.#exitCode !== undefined) return; // It had ended by itself.
    this.#error ??= error;
    this.#wake?.();
  }

  async read(): Promise<TerminalOutput> {
    if (this.#wake) throw new RemoteError("BAD_REQUEST", "A read is already pending for this terminal.");
    this.#used += this.#reading;
    this.#reading = 0;
    if (this.#used >= TERMINAL_USED_EVERY || Date.now() - this.#saidAt >= TERMINAL_ALIVE_MS) this.#say({});
    if (this.#data.length === 0 && this.#exitCode === undefined && !this.#error) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, QUIET_MS);
        this.#wake = () => { clearTimeout(timer); resolve(); };
      });
      this.#wake = undefined;
    }
    let data = this.#data.shift() ?? "";
    while (this.#data.length > 0 && data.length + this.#data[0]!.length <= MAX_TEXT) data += this.#data.shift()!;
    if (!data && this.#error) throw this.#error;
    this.#reading = data.length;
    return { data, ...(this.#exitCode !== undefined && this.#data.length === 0 ? { exitCode: this.#exitCode } : {}) };
  }

  async write(data: string): Promise<void> {
    if (data.length > MAX_TEXT) throw new RemoteError("BAD_REQUEST", "Invalid terminal input.");
    if (this.#error) throw this.#error;
    this.#say({ data });
  }

  async resize({ cols, rows }: TerminalSize): Promise<void> {
    await this.#link.request("terminal.resize", { id: this.id, cols, rows });
  }

  async close(): Promise<void> {
    await this.#link.request("terminal.close", { id: this.id });
  }

  #say(frame: { data?: string }): void {
    if (this.#error || this.#exitCode !== undefined) return;
    const used = this.#used;
    this.#used = 0;
    this.#saidAt = Date.now();
    this.#link.send({ t: "term", n: this.#n, ...frame, ...(used > 0 ? { used } : {}) });
  }
}
