import { randomUUID } from "node:crypto";
import { chmod, lstat } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, isAbsolute } from "node:path";
import { TERMINAL_ALIVE_MS, TERMINAL_USED_EVERY, TERMINAL_WINDOW } from "@klein-kit/protocol";
import type { TerminalInputFrame, TerminalOps, TerminalOutputFrame, TerminalSize } from "@klein-kit/protocol";
import type { IPty } from "node-pty";
import { commandEnvironment } from "./machine-jobs.js";
import { OpError } from "./op-error.js";

type Owner = { readonly closed: boolean };
type Output = TerminalOps["terminal.read"]["result"];
const CHUNK = 32 * 1024;
const HIGH_WATER = 4 * CHUNK;
const READ_TIMEOUT = 10_000;
const ABANDONED = 3 * TERMINAL_ALIVE_MS;
/** With this much unused, more output is coming in than the client shows: then only full chunks go, or what an answer makes room for. */
const BUSY = 2 * TERMINAL_USED_EVERY;

function dimensions(size: TerminalSize) {
  if (!Number.isInteger(size?.cols) || size.cols < 2 || size.cols > 1000 ||
      !Number.isInteger(size.rows) || size.rows < 1 || size.rows > 500) {
    throw new OpError("BAD_REQUEST", "Invalid terminal dimensions.");
  }
  return { cols: size.cols, rows: size.rows };
}

function terminalId(params: { id: string }) {
  if (typeof params?.id !== "string" || !params.id) throw new OpError("BAD_REQUEST", "Invalid terminal id.");
  return params.id;
}

function loginShell() {
  if (process.platform === "win32") return process.env["ComSpec"] || "cmd.exe";
  const shell = process.env["SHELL"] || userInfo().shell;
  return shell && isAbsolute(shell) ? shell : "/bin/sh";
}

async function loadPty() {
  // node-pty 1.1 ships its macOS helper as mode 0644. The desktop fixes
  // this before signing. The standalone CLI and development builds use
  // the prebuild from node_modules directly.
  if (process.platform === "darwin" && !import.meta.url.includes(".asar/")) {
    const helper = new URL("../prebuilds/darwin-" + process.arch + "/spawn-helper", import.meta.resolve("node-pty"));
    const info = await lstat(helper).catch(() => undefined);
    if (info?.isFile() && !(info.mode & 0o111)) await chmod(helper, info.mode | 0o100);
  }
  return import("node-pty").catch(() => {
    throw new OpError("INTERNAL", "The terminal helper could not load. Reinstall Klein on the host computer.");
  });
}

class Session {
  private buffer = "";
  private paused = false;
  private waiter: (() => void) | undefined;
  private force: NodeJS.Timeout | undefined;
  private disposed = false;
  /** Sent to a streaming client, and not used yet. */
  private unused = 0;
  private push: ((output: Omit<TerminalOutputFrame, "t" | "n">) => void) | undefined;
  exitCode: number | undefined;
  lastRead = Date.now();

  constructor(readonly owner: Owner, readonly pty: IPty, readonly stream?: number) {
    pty.onData((chunk) => {
      if (this.disposed) return;
      this.buffer += chunk;
      if (!this.paused && this.buffer.length >= HIGH_WATER) {
        this.paused = true;
        pty.pause();
      }
      this.waiter?.();
      this.flow();
    });
    pty.onExit(({ exitCode }) => {
      clearTimeout(this.force);
      this.exitCode = exitCode;
      this.waiter?.();
      this.flow();
    });
  }

  /** Starts sending. Output from before is kept until now. */
  start(push: NonNullable<Session["push"]>) {
    this.push = push;
    this.flow();
  }

  /** The client used `amount` more, or only says that it is there. */
  used(amount: number) {
    this.lastRead = Date.now();
    this.unused = Math.max(0, this.unused - amount);
    this.flow();
  }

  /** What was typed shows at once; only a flood is gathered into chunks, and never by waiting for time to pass. */
  private flow() {
    while (this.push && (this.buffer || this.exitCode !== undefined)) {
      const last = this.exitCode !== undefined;
      if (this.unused >= TERMINAL_WINDOW || (this.unused >= BUSY && this.buffer.length < CHUNK && !last)) return;
      const output = this.take();
      this.unused += output.data.length;
      const { push } = this;
      if (output.exitCode !== undefined) this.push = undefined;
      push(output);
    }
  }

  private take(): Output {
    let end = Math.min(this.buffer.length, CHUNK);
    if (end < this.buffer.length && /[\uD800-\uDBFF]/.test(this.buffer[end - 1]!)) end--;
    const data = this.buffer.slice(0, end);
    this.buffer = this.buffer.slice(end);
    if (this.paused && this.buffer.length < CHUNK && this.exitCode === undefined) {
      this.paused = false;
      this.pty.resume();
    }
    return this.exitCode !== undefined && !this.buffer ? { data, exitCode: this.exitCode } : { data };
  }

  async read(): Promise<Output> {
    if (this.stream !== undefined) throw new OpError("BAD_REQUEST", "This terminal sends its output by itself.");
    if (this.waiter) throw new OpError("BAD_REQUEST", "A read is already pending for this terminal.");
    this.lastRead = Date.now();
    if (!this.buffer && this.exitCode === undefined) {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, READ_TIMEOUT);
        this.waiter = () => { clearTimeout(timeout); resolve(); };
      });
      this.waiter = undefined;
    }
    if (this.disposed) throw new OpError("BAD_REQUEST", "Terminal closed.");
    return this.take();
  }

  close() {
    this.disposed = true;
    this.buffer = "";
    this.push?.({ data: "", error: "Terminal closed." });
    this.push = undefined;
    this.waiter?.();
    if (this.exitCode !== undefined) return;
    if (this.paused) this.pty.resume();
    if (process.platform !== "win32") {
      this.force = setTimeout(() => {
        try { this.pty.kill("SIGKILL"); } catch { /* exited */ }
      }, 1000).unref();
    }
    try { this.pty.kill(); } catch { /* exited */ }
  }
}

/** Ephemeral PTYs. The local desktop and each authenticated socket have
 * separate ownership. No input or output is stored in command history. */
export class MachineTerminals {
  #sessions = new Map<string, Session>();
  #sweep: NodeJS.Timeout | undefined;
  #streams = 0;
  #closed = false;

  constructor(private readonly options: {
    resolve: (cwd?: string) => Promise<string>;
    reserve: () => Promise<() => void>;
    enabled: () => boolean;
  }) {}

  get active() {
    let n = 0;
    for (const session of this.#sessions.values()) if (session.exitCode === undefined) n++;
    return n;
  }

  #authorize(owner: Owner) {
    if (this.#closed || owner.closed) throw new OpError("BAD_REQUEST", "Terminal disconnected.");
    if (!this.options.enabled()) {
      this.closeAll();
      throw new OpError("BAD_REQUEST", "On the host, allow full-auto and enable background compute in Settings → Machines → More → Compute. For a standalone server, use klein serve --compute.");
    }
  }

  #lookup(owner: Owner, id: string) {
    this.#authorize(owner);
    const session = this.#sessions.get(id);
    if (!session || session.owner !== owner) throw new OpError("BAD_REQUEST", "Terminal closed.");
    return session;
  }

  async open(owner: Owner, params: TerminalOps["terminal.open"]["params"]) {
    this.#authorize(owner);
    const size = dimensions(params);
    if (params.cwd !== undefined && typeof params.cwd !== "string") throw new OpError("BAD_REQUEST", "Choose a project folder.");
    const cwd = await this.options.resolve(params.cwd);
    const { spawn } = await loadPty();
    const release = await this.options.reserve();
    try {
      this.#authorize(owner);
      if (this.#sessions.size >= 32) throw new OpError("BAD_REQUEST", "Close an existing terminal first.");
      const shell = loginShell();
      const env = commandEnvironment();
      delete env["PWD"];
      delete env["OLDPWD"];
      const pty = spawn(shell, [], {
        ...size, cwd, name: "xterm-256color",
        env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Klein" },
      });
      const id = randomUUID();
      const stream = params.stream === true ? ++this.#streams : undefined;
      this.#sessions.set(id, new Session(owner, pty, stream));
      // A renderer can disappear without ever closing its terminal.
      this.#sweep ??= setInterval(() => {
        for (const [key, session] of this.#sessions) {
          if (session.owner.closed || !this.options.enabled() || Date.now() - session.lastRead > ABANDONED) this.#remove(key);
        }
      }, 5000).unref();
      return { id, shell: basename(shell), cwd, ...(stream !== undefined && { stream }) };
    } finally {
      release();
    }
  }

  /** Output of a streaming terminal goes to `send` from now on. */
  start(owner: Owner, stream: number, send: (frame: TerminalOutputFrame) => void) {
    const found = this.#streaming(owner, stream);
    found?.[1].start((output) => {
      if (output.error === undefined && !this.options.enabled()) return this.closeAll();
      // Out of the list first: closing it then has nothing left to say.
      if (output.exitCode !== undefined) this.#remove(found[0]);
      send({ t: "term", n: stream, ...output });
    });
  }

  /** What a client says about a streaming terminal. One that ended already has been told so. */
  heard(owner: Owner, { n, data, used }: TerminalInputFrame) {
    const found = this.#streaming(owner, n);
    if (!found) return;
    const [id, session] = found;
    if (!this.options.enabled()) return this.closeAll();
    if (data !== undefined) {
      if (typeof data !== "string" || data.length > CHUNK) return this.#remove(id);
      if (session.exitCode === undefined) session.pty.write(data);
    }
    session.used(typeof used === "number" && used > 0 ? used : 0);
  }

  #streaming(owner: Owner, stream: number) {
    return [...this.#sessions].find(([, session]) => session.owner === owner && session.stream === stream);
  }

  async read(owner: Owner, params: TerminalOps["terminal.read"]["params"]) {
    const id = terminalId(params);
    const result = await this.#lookup(owner, id).read();
    this.#authorize(owner);
    if (result.exitCode !== undefined) this.#remove(id);
    return result;
  }

  write(owner: Owner, params: TerminalOps["terminal.write"]["params"]) {
    const session = this.#lookup(owner, terminalId(params));
    const { data } = params;
    if (typeof data !== "string" || data.length > CHUNK) throw new OpError("BAD_REQUEST", "Invalid terminal input.");
    if (session.exitCode === undefined) session.pty.write(data);
    return {};
  }

  resize(owner: Owner, params: TerminalOps["terminal.resize"]["params"]) {
    const { cols, rows } = dimensions(params);
    const session = this.#lookup(owner, terminalId(params));
    if (session.exitCode === undefined) session.pty.resize(cols, rows);
    return {};
  }

  #remove(id: string) {
    const session = this.#sessions.get(id);
    if (!session) return;
    this.#sessions.delete(id);
    session.close();
    if (!this.#sessions.size) {
      clearInterval(this.#sweep);
      this.#sweep = undefined;
    }
  }

  close(owner: Owner, params: TerminalOps["terminal.close"]["params"]) {
    const id = terminalId(params);
    if (this.#sessions.get(id)?.owner === owner) this.#remove(id);
    return {};
  }

  closeAll(owner?: Owner) {
    for (const [id, session] of this.#sessions) if (!owner || session.owner === owner) this.#remove(id);
  }

  shutdown() {
    this.#closed = true;
    this.closeAll();
  }
}
