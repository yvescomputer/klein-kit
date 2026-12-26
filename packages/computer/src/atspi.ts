// The semantic layer on an agent desktop: its apps' accessibility trees,
// read and acted on through AT-SPI on the desktop's own buses (see
// Isolation's a11y setup). The work is done by assets/atspi-helper.py, a
// long-lived libatspi client; this side owns its process, numbers requests
// and turns its answers into typed results and ToolErrors.
//
// Python's libatspi bindings rather than a hand-written D-Bus client: they
// are the reference client every toolkit is tested against (caching, role
// names, the action interface's quirks), and they ship with at-spi2-core on
// any desktop that has accessibility at all.

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readAsset } from "./assets.js";
import { stopChild } from "./proc.js";

function normalizeNode(raw: Partial<AtspiNode>): AtspiNode {
  return {
    ...(raw as AtspiNode),
    name: raw.name ?? "",
    showing: raw.showing ?? true,
  };
}

/** An element as the helper describes it; `frame` is in window coordinates. */
export interface AtspiNode {
  /** Child indices from the window's frame. */
  path: number[];
  role: string;
  name: string;
  depth?: number;
  states?: string[];
  showing?: boolean;
  actions?: string[];
  editable_text?: boolean;
  value_iface?: boolean;
  value?: string;
  frame?: [number, number, number, number];
  password?: boolean;
}

export interface AtspiTree {
  /** The window's own extents (window coordinates, so usually at 0,0). */
  frame: [number, number, number, number] | null;
  title: string;
  nodes: AtspiNode[];
  truncated: boolean;
}

/** A failure the helper reported, with its code (NO_TREE, STALE_ELEMENT, NO_ACTION, HANDOFF_REQUIRED, ...). */
export class AtspiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AtspiError";
  }
}

export interface AtspiOptions {
  /** Where the helper script is written (Python cannot read it inside an asar). */
  stateDir: string;
  /** The desktop's private session bus. */
  busAddress: string;
  /** Its a11y bus. */
  a11yAddress: string;
  /** The private runtime dir, never the user's. */
  runtimeDir: string;
  /** Extra variables, e.g. the desktop's markers so cleanup finds the helper. */
  env?: Record<string, string>;
  python?: string;
  /** Per-request limit (default 8 s): a busy app can keep AT-SPI waiting. */
  timeoutMs?: number;
}

interface Waiting {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class AtspiClient {
  readonly #options: AtspiOptions;
  #child: ChildProcessWithoutNullStreams | undefined;
  #starting: Promise<ChildProcessWithoutNullStreams> | undefined;
  #next = 1;
  readonly #waiting = new Map<number, Waiting>();

  constructor(options: AtspiOptions) {
    this.#options = options;
  }

  async tree(pid: number, title: string | undefined, options: { maxNodes?: number; query?: string } = {}): Promise<AtspiTree> {
    const raw = (await this.#request("tree", {
      pid,
      ...(title ? { title } : {}),
      max_nodes: options.maxNodes ?? 400,
      ...(options.query ? { query: options.query } : {}),
    })) as AtspiTree;
    return { ...raw, nodes: raw.nodes.map(normalizeNode) };
  }

  async describe(pid: number, title: string | undefined, path: readonly number[]): Promise<AtspiNode> {
    const raw = (await this.#request("describe", { pid, ...(title ? { title } : {}), path })) as Partial<AtspiNode>;
    return normalizeNode(raw);
  }

  /** Performs an action by name, or the element's first one. */
  action(pid: number, title: string | undefined, path: readonly number[], name?: string): Promise<{ action: string }> {
    return this.#request("action", { pid, ...(title ? { title } : {}), path, ...(name ? { name } : {}) }) as Promise<{ action: string }>;
  }

  setText(pid: number, title: string | undefined, path: readonly number[], text: string, replace: boolean): Promise<{ value: string }> {
    return this.#request("set_text", { pid, ...(title ? { title } : {}), path, text, replace }) as Promise<{ value: string }>;
  }

  setValue(pid: number, title: string | undefined, path: readonly number[], value: number): Promise<{ value: string }> {
    return this.#request("set_value", { pid, ...(title ? { title } : {}), path, value }) as Promise<{ value: string }>;
  }

  focus(pid: number, title: string | undefined, path: readonly number[]): Promise<void> {
    return this.#request("focus", { pid, ...(title ? { title } : {}), path }).then(() => undefined);
  }

  /**
   * The deepest element at a point (window coordinates), or null. Asked
   * before every coordinate click, so a frozen app gets a short limit here
   * rather than holding the click up.
   */
  async atPoint(pid: number, title: string | undefined, x: number, y: number): Promise<AtspiNode | null> {
    const result = (await this.#request("at_point", { pid, ...(title ? { title } : {}), x, y }, 1500)) as { element: Partial<AtspiNode> | null };
    return result.element ? normalizeNode(result.element) : null;
  }

  async stop(): Promise<void> {
    const child = this.#child;
    this.#child = undefined;
    this.#starting = undefined;
    this.#failAll(new AtspiError("FAILED", "accessibility stopped"));
    if (child) await stopChild(child, 1000);
  }

  async #request(cmd: string, args: Record<string, unknown>, timeoutMs = this.#options.timeoutMs ?? 8000): Promise<unknown> {
    const child = await this.#process();
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        // An answer that comes later belongs to nobody, and the helper may be
        // stuck on a frozen app: a fresh one serves the next request.
        void this.stop();
        reject(new AtspiError("TIMEOUT", "the app took too long to answer through accessibility"));
      }, timeoutMs);
      this.#waiting.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
    });
  }

  #process(): Promise<ChildProcessWithoutNullStreams> {
    if (this.#child && this.#child.exitCode === null) return Promise.resolve(this.#child);
    this.#starting ??= this.#start().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #start(): Promise<ChildProcessWithoutNullStreams> {
    const script = join(this.#options.stateDir, "atspi-helper.py");
    const source = await readAsset("atspi-helper.py");
    const existing = await readFile(script, "utf8").catch(() => undefined);
    if (existing !== source) {
      await mkdir(this.#options.stateDir, { recursive: true });
      await writeFile(script, source, { mode: 0o600 });
    }
    const child = spawn(this.#options.python ?? "python3", ["-u", script], {
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        DBUS_SESSION_BUS_ADDRESS: this.#options.busAddress,
        AT_SPI_BUS_ADDRESS: this.#options.a11yAddress,
        XDG_RUNTIME_DIR: this.#options.runtimeDir,
        GSETTINGS_BACKEND: "memory",
        ...this.#options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
    child.on("error", (error) => this.#failAll(new AtspiError("FAILED", `accessibility helper: ${error.message}`)));
    child.on("exit", () => {
      if (this.#child === child) this.#child = undefined;
      this.#failAll(new AtspiError("FAILED", "the accessibility helper exited"));
    });
    const chunks: string[] = [];
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      let pos = 0;
      let nl: number;
      while ((nl = chunk.indexOf("\n", pos)) >= 0) {
        const part = chunk.slice(pos, nl);
        const line = chunks.length === 0 ? part : (chunks.push(part), chunks.splice(0).join(""));
        if (line.length > 0) this.#onLine(line);
        pos = nl + 1;
      }
      if (pos < chunk.length) chunks.push(pos === 0 ? chunk : chunk.slice(pos));
    });
    this.#child = child;
    return child;
  }

  #onLine(line: string): void {
    let answer: { id?: number; ok?: boolean; result?: unknown; error?: { code?: string; message?: string } };
    try {
      answer = JSON.parse(line) as typeof answer;
    } catch {
      return;
    }
    if (typeof answer.id !== "number") return;
    const waiting = this.#waiting.get(answer.id);
    if (!waiting) return;
    this.#waiting.delete(answer.id);
    clearTimeout(waiting.timer);
    if (answer.ok) waiting.resolve(answer.result);
    else waiting.reject(new AtspiError(answer.error?.code ?? "FAILED", answer.error?.message ?? "accessibility failed"));
  }

  #failAll(error: AtspiError): void {
    for (const [id, waiting] of this.#waiting) {
      clearTimeout(waiting.timer);
      this.#waiting.delete(id);
      waiting.reject(error);
    }
  }
}

/** Always-on default AT-SPI states that add token noise without semantic signal. */
const NOISE_STATES = new Set(["enabled", "sensitive", "visible", "showing", "focusable"]);

/** One line per element, for the agent: `e12 button "Send" [focused] @x,y,w,h = value`. */
export function compactTree(
  nodes: readonly AtspiNode[],
  idOf: (node: AtspiNode) => string,
  toImage: (frame: [number, number, number, number]) => [number, number, number, number] | undefined,
): string {
  const lines: string[] = [];
  for (const node of nodes) {
    const indent = " ".repeat(Math.min(node.depth ?? 0, 12));
    const parts = [`${indent}${idOf(node)} ${node.role}`];
    if (node.name) parts.push(JSON.stringify(node.name));
    const meaningful = (node.states ?? []).filter((state) => !NOISE_STATES.has(state));
    const flags = [...meaningful, ...(node.showing === false ? ["offscreen"] : []), ...(node.password ? ["password"] : [])];
    if (flags.length > 0) parts.push(`[${flags.join(",")}]`);
    if (node.actions && node.actions.length > 0) parts.push(`actions:${node.actions.join("|")}`);
    const box = node.frame ? toImage(node.frame) : undefined;
    if (box) parts.push(`@${box.join(",")}`);
    if (node.value !== undefined && !node.password) parts.push(`= ${JSON.stringify(node.value)}`);
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}
