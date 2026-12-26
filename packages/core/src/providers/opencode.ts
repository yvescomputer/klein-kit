import { randomBytes } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import {
  defaultOpencodePool,
  type SharedOpencodeLease,
} from "./opencode/pool.js";
import { basename, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderAdapter } from "../adapter.js";
import { ProviderNotInstalledError, ProtocolError } from "../errors.js";
import { BaseSession } from "../internal/base-session.js";
import { promptWithDirectories } from "../internal/directories.js";
import { mergeEnvironment, opencodeAuthPath } from "../internal/platform.js";
import { spawnAgentProcess, terminateProcessTree } from "../internal/process.js";
import { probe, which } from "../internal/which.js";
import type { PermissionMode, PermissionRequest, PermissionResponse } from "../types/permissions.js";
import type { ModelInfo, ProviderCapabilities, ProviderStatus } from "../types/provider.js";
import type { McpServerConfig, SessionOptions, TurnOptions, UserInput, UserInputPart } from "../types/session.js";
import {
  arbitrateOpencodePermission,
  createOpencodeTranslatorState,
  OPENCODE_ALWAYS_ASK_PERMISSION,
  opencodePermissionResponseRequest,
  opencodeQuestionResponseRequest,
  opencodeSessionBusy,
  parseOpencodeModel,
  parseOpencodeServerUrl,
  SseFrameDecoder,
  translateOpencodeEvent,
  translateOpencodePermissions,
  translateOpencodeQuestions,
  type OpencodePermissionConfig,
  type OpencodeTranslation,
  type OpencodeTranslatorState,
} from "./opencode/protocol.js";

/** The stream carries no `id:`, so a reconnect is a permanent gap; reconcile after one. */
const EVENT_STREAM_RETRIES = 3;
const EVENT_STREAM_RETRY_DELAY_MS = 250;
const SERVER_READY_TIMEOUT_MS = 60_000;

const capabilities: ProviderCapabilities = {
  fileInput: "native",
  imageInput: "native",
  modelDiscovery: "native",
  checklist: "native",
  permissionCallback: "native",
  permissionModes: "emulated",
  resume: "native",
  subagents: "native",
  reasoningControls: "native",
  usage: "native",
  reasoningStream: "native",
  interrupt: "native",
  mcp: "native",
  midSessionModelChange: "emulated",
  // Stops the running turn and sends the steered prompt next.
  steering: "emulated",
};

interface OpencodeSessionProviderOptions {
  title?: string;
  agents?: Record<string, unknown>;
}

export interface OpencodeRawClient {
  baseUrl: string;
  childProcess: ChildProcess;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  get(path: string): Promise<unknown>;
  post(path: string, body?: unknown): Promise<unknown>;
}

interface StartedServer {
  childProcess: ChildProcess;
  baseUrl: string;
  /** The tail of the server's stderr so far. */
  stderr(): string;
}

export function createOpencodeAdapter(): ProviderAdapter {
  return {
    id: "opencode",
    capabilities,
    detect: detectOpencode,
    async createSession(options) {
      const binary = options.binaryPath ?? await which("opencode");
      if (!binary) throw new ProviderNotInstalledError("opencode");
      const cwd = options.cwd ?? process.cwd();
      const providerOptions = sessionProviderOptions(options.providerOptions);
      const permission = OPENCODE_ALWAYS_ASK_PERMISSION;
      const inlineConfig = inlineConfigFromOptions(options, providerOptions, permission);
      const configJson = JSON.stringify(inlineConfig);
      const permissionJson = JSON.stringify(permission);
      const disablePool = isWarmPoolDisabled(options.providerOptions);

      if (!disablePool) {
        let notifiedPid = false;
        const notifySpawn = (pid: number): void => {
          if (notifiedPid) return;
          notifiedPid = true;
          options.onSpawn?.(pid);
        };
        const lease = await defaultOpencodePool.acquire({
          binary,
          cwd,
          configJson,
          permissionJson,
          env: mergeEnvironment([process.env, options.env]),
          ...(options.env !== undefined ? { explicitEnv: options.env } : {}),
          startServer: async () => {
            const password = randomBytes(24).toString("base64url");
            const server = await startServer(binary, cwd, mergeEnvironment([
              process.env,
              options.env,
              {
                OPENCODE_CONFIG_CONTENT: configJson,
                OPENCODE_PERMISSION: permissionJson,
                OPENCODE_SERVER_PASSWORD: password,
              },
            ]), notifySpawn);
            return { server, request: createRequest(server.baseUrl, password) };
          },
          terminateProcess,
        });
        if (lease.server.childProcess.pid !== undefined) notifySpawn(lease.server.childProcess.pid);

        let session: OpencodeSession | undefined;
        try {
          let sessionInfo: unknown;
          let nativeSessionId: string;
          if (options.resume) {
            nativeSessionId = options.resume;
            sessionInfo = await lease.request.json(`/session/${encodeURIComponent(nativeSessionId)}`);
          } else {
            const body = providerOptions.title === undefined ? {} : { title: providerOptions.title };
            sessionInfo = await lease.request.json("/session", { method: "POST", body: JSON.stringify(body) });
            nativeSessionId = sessionIdFromResponse(sessionInfo);
          }

          session = new OpencodeSession(options, lease.server, nativeSessionId, lease.request, lease);
          session.announceStarted(sessionInfo);
          await session.subscribe();
          return session;
        } catch (error) {
          if (session) await session.close();
          else lease.releaseIfUnused();
          throw error;
        }
      }

      const password = randomBytes(24).toString("base64url");
      const server = await startServer(binary, cwd, mergeEnvironment([
        process.env,
        options.env,
        {
          OPENCODE_CONFIG_CONTENT: configJson,
          // Merged into config.permission after every config layer, so it holds
          // even on a machine with managed/MDM config.
          OPENCODE_PERMISSION: permissionJson,
          OPENCODE_SERVER_PASSWORD: password,
        },
      ]), options.onSpawn);

      let session: OpencodeSession | undefined;
      try {
        const request = createRequest(server.baseUrl, password);
        const eventAbort = new AbortController();
        // Run session creation/resume and global `/event` SSE connection in parallel.
        const sessionPromise = options.resume
          ? request.json(`/session/${encodeURIComponent(options.resume)}`).then((info) => ({
              sessionInfo: info,
              nativeSessionId: options.resume!,
            }))
          : request.json("/session", {
              method: "POST",
              body: JSON.stringify(providerOptions.title === undefined ? {} : { title: providerOptions.title }),
            }).then((info) => ({
              sessionInfo: info,
              nativeSessionId: sessionIdFromResponse(info),
            }));
        const streamPromise = openEventStream(request, eventAbort.signal);

        const [{ sessionInfo, nativeSessionId }, initialStream] = await Promise.all([
          sessionPromise,
          streamPromise,
        ]);

        session = new OpencodeSession(
          options,
          server,
          nativeSessionId,
          request,
          undefined,
          eventAbort,
        );
        session.announceStarted(sessionInfo);
        await session.subscribe(initialStream);
        return session;
      } catch (error) {
        if (session) await session.close();
        else await terminateProcess(server.childProcess);
        throw error;
      }
    },
  };
}

/** Eagerly warm the shared persistent `opencode serve` daemon + SSE stream for this config. */
export async function warmOpencodeServer(options: SessionOptions): Promise<boolean> {
  const binary = options.binaryPath ?? await which("opencode");
  if (!binary) return false;
  const cwd = options.cwd ?? process.cwd();
  const providerOptions = sessionProviderOptions(options.providerOptions);
  const permission = OPENCODE_ALWAYS_ASK_PERMISSION;
  const inlineConfig = inlineConfigFromOptions(options, providerOptions, permission);
  const configJson = JSON.stringify(inlineConfig);
  const permissionJson = JSON.stringify(permission);
  return defaultOpencodePool.warm({
    binary,
    cwd,
    configJson,
    permissionJson,
    env: mergeEnvironment([process.env, options.env]),
    ...(options.env !== undefined ? { explicitEnv: options.env } : {}),
    ...(options.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
    startServer: async () => {
      const password = randomBytes(24).toString("base64url");
      const server = await startServer(binary, cwd, mergeEnvironment([
        process.env,
        options.env,
        {
          OPENCODE_CONFIG_CONTENT: configJson,
          OPENCODE_PERMISSION: permissionJson,
          OPENCODE_SERVER_PASSWORD: password,
        },
      ]), options.onSpawn);
      return { server, request: createRequest(server.baseUrl, password) };
    },
    terminateProcess,
  });
}

function isWarmPoolDisabled(providerOptions: unknown): boolean {
  return isRecord(providerOptions) && providerOptions["disableWarmPool"] === true;
}

async function openEventStream(
  request: ReturnType<typeof createRequest>,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const response = await request.fetch("/event", { signal });
  if (!response.ok || !response.body) {
    throw new ProtocolError(
      "opencode",
      `OpenCode event subscription failed: HTTP ${response.status}`,
    );
  }
  return response.body;
}

class OpencodeSession extends BaseSession {
  readonly #server: StartedServer;
  readonly #request: ReturnType<typeof createRequest>;
  readonly #nativeId: string;
  readonly #translator: OpencodeTranslatorState;
  readonly #eventAbort: AbortController;
  readonly #lease: SharedOpencodeLease | undefined;
  #detachLease: (() => void) | undefined;
  #eventLoop: Promise<void> | undefined;
  /** The prompt POST in flight; an abort that overtook it would stop nothing. */
  #promptPost: Promise<unknown> | undefined;
  #interruptRequested = false;
  #model: string | undefined;

  constructor(
    options: SessionOptions,
    server: StartedServer,
    nativeId: string,
    request: ReturnType<typeof createRequest>,
    lease?: SharedOpencodeLease,
    eventAbort = new AbortController(),
  ) {
    super("opencode", capabilities, options);
    this.#server = server;
    this.#nativeId = nativeId;
    this.#request = request;
    this.#lease = lease;
    this.#eventAbort = eventAbort;
    this.#translator = createOpencodeTranslatorState(nativeId);
    this.#model = options.model;

    if (!lease) {
      server.childProcess.once("exit", (code, signal) => {
        const stderr = server.stderr().trim().slice(-2_048);
        const detail = code === 0
          ? undefined
          : `OpenCode server exited${code !== null ? ` with code ${code}` : ""}${signal ? ` (${signal})` : ""}`
            + `${stderr ? `: ${stderr}` : ""}`;
        this.handleBackendExit(detail, { stderr });
      });
      server.childProcess.once("error", (error) => this.handleBackendExit(error.message));
    }
  }

  announceStarted(raw: unknown): void {
    this.emit({
      type: "session.started",
      nativeSessionId: this.#nativeId,
      ...(this.#model !== undefined ? { model: this.#model } : {}),
      raw,
    });
  }

  override async listModels(): Promise<ModelInfo[]> {
    return parseOpencodeModels(await this.#request.json("/config/providers"));
  }

  override async setModel(model: string): Promise<void> {
    parseOpencodeModel(model);
    this.#model = model;
    this.emit({ type: "model.changed", model, raw: { model } });
  }

  override async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
    this.emit({ type: "mode.changed", mode });
  }

  async subscribe(initialStream?: ReadableStream<Uint8Array>): Promise<void> {
    if (this.#lease !== undefined) {
      this.#detachLease = await this.#lease.subscribe({
        rootSessionId: this.#nativeId,
        onParsedEvent: (parsed) => {
          this.#applyTranslation(translateOpencodeEvent(parsed, this.#translator));
        },
        onInvalidFrame: (raw) => {
          this.emit({ type: "unknown", nativeType: "invalid-sse-json", raw });
        },
        onReconnectNotice: (message) => {
          this.emit({ type: "notice", level: "warning", message });
        },
        onReconcile: () => this.#reconcile(),
        onBackendExit: (detail, stderr) => {
          this.handleBackendExit(detail, stderr !== undefined ? { stderr } : {});
        },
      });
      return;
    }
    const stream = initialStream ?? await this.#openEventStream();
    this.#eventLoop = this.#runEventStream(stream).catch((error: unknown) => {
      this.handleBackendExit(
        `OpenCode event loop crashed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /**
   * The turn is reconstructed entirely from the event stream. The synchronous
   * `/message` endpoint returns only the final assistant message, which drops
   * every tool call and under-reports tokens on multi-message turns.
   */
  protected async sendNative(input: UserInput, turnOptions: TurnOptions): Promise<void> {
    this.#interruptRequested = false;
    const model = turnOptions.model ?? this.#model;
    const effort = turnOptions.reasoningEffort ?? this.options.reasoningEffort;
    const providerBody = isRecord(turnOptions.providerOptions) ? turnOptions.providerOptions : {};
    const system = promptWithDirectories(this.options);
    const body: Record<string, unknown> = {
      ...providerBody,
      parts: inputParts(input, this.options.cwd ?? process.cwd()),
      ...(model !== undefined ? { model: parseOpencodeModel(model) } : {}),
      ...(system !== undefined ? { system } : {}),
      ...(effort !== undefined ? { variant: effort } : {}),
    };

    // Until the run shows up, a lone `session.error` is this prompt's failure.
    this.#translator.awaitingRun = true;
    const post = this.#request.json(
      `/session/${encodeURIComponent(this.#nativeId)}/prompt_async`,
      { method: "POST", body: JSON.stringify(body) },
    );
    this.#promptPost = post;
    try {
      await post;
    } finally {
      if (this.#promptPost === post) this.#promptPost = undefined;
    }
  }

  protected async respondNative(
    request: PermissionRequest,
    response: PermissionResponse,
  ): Promise<void> {
    const mapped = request.kind === "question"
      ? opencodeQuestionResponseRequest(request, response)
      : opencodePermissionResponseRequest(request.id, response);
    await this.#request.json(mapped.path, {
      method: "POST",
      body: JSON.stringify(mapped.body ?? {}),
    });
  }

  protected async interruptNative(): Promise<void> {
    this.#interruptRequested = true;
    // The prompt and the abort travel on separate connections; one that lands
    // first finds the session idle and the prompt then runs to the end.
    await this.#promptPost?.catch(() => undefined);
    try {
      await this.#request.json(`/session/${encodeURIComponent(this.#nativeId)}/abort`, {
        method: "POST",
        body: "{}",
      });
    } catch (error) {
      this.#interruptRequested = false;
      throw error;
    }
  }

  protected async closeNative(): Promise<void> {
    if (this.#lease !== undefined) {
      this.#detachLease?.();
      this.#detachLease = undefined;
      return;
    }
    this.#eventAbort.abort();
    const child = this.#server.childProcess;
    // A server that already exited (closed after a crash) has nothing to dispose.
    if (child.exitCode === null && child.signalCode === null) {
      try {
        await this.#request.json("/global/dispose", {
          method: "POST",
          body: "{}",
          signal: AbortSignal.timeout(2_000),
        });
      } catch {
        // Process termination below is the cleanup backstop.
      }
    }
    await terminateProcess(child);
    await this.#eventLoop?.catch(() => undefined);
  }

  raw<T = unknown>(): T {
    const raw: OpencodeRawClient = {
      baseUrl: this.#server.baseUrl,
      childProcess: this.#server.childProcess,
      fetch: this.#request.fetch,
      get: (path) => this.#request.json(path),
      post: (path, body = {}) => this.#request.json(path, {
        method: "POST",
        body: JSON.stringify(body),
      }),
    };
    return raw as T;
  }

  async #openEventStream(): Promise<ReadableStream<Uint8Array>> {
    const response = await this.#request.fetch("/event", { signal: this.#eventAbort.signal });
    if (!response.ok || !response.body) {
      throw new ProtocolError(
        "opencode",
        `OpenCode event subscription failed: HTTP ${response.status}`,
      );
    }
    return response.body;
  }

  async #runEventStream(initial: ReadableStream<Uint8Array>): Promise<void> {
    let stream = initial;
    for (let attempt = 1; ; attempt += 1) {
      const failure = await this.#consumeEventStream(stream).then(
        () => "the stream ended",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      if (this.closed || this.#eventAbort.signal.aborted) return;

      if (attempt > EVENT_STREAM_RETRIES) {
        await this.#abandon(`OpenCode event stream failed: ${failure}`);
        return;
      }
      this.emit({
        type: "notice",
        level: "warning",
        message: `OpenCode event stream dropped (${failure}); reconnecting.`
          + " Frames carry no id, so events during the gap are unrecoverable.",
      });
      try {
        await delay(EVENT_STREAM_RETRY_DELAY_MS, this.#eventAbort.signal);
        stream = await this.#openEventStream();
      } catch (error) {
        if (this.closed || this.#eventAbort.signal.aborted) return;
        await this.#abandon(
          `OpenCode event stream could not be reopened: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      await this.#reconcile();
    }
  }

  async #consumeEventStream(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const sse = new SseFrameDecoder();
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        const text = decoder.decode(item.value, { stream: true });
        for (const frame of sse.push(text)) this.#consumeFrame(frame);
      }
      const tail = decoder.decode();
      if (tail) {
        for (const frame of sse.push(tail)) this.#consumeFrame(frame);
      }
    } finally {
      reader.releaseLock();
    }
  }

  #consumeFrame(data: string): void {
    try {
      this.#applyTranslation(translateOpencodeEvent(JSON.parse(data) as unknown, this.#translator));
    } catch {
      this.emit({ type: "unknown", nativeType: "invalid-sse-json", raw: data });
    }
  }

  /**
   * Recover the state a reconnect gap can deadlock on: an unanswered
   * permission request, and a `session.idle` that ended the turn while we
   * were disconnected.
   */
  async #reconcile(): Promise<void> {
    try {
      const [pending, questions, status] = await Promise.all([
        this.#request.json("/permission"),
        this.#request.json("/question"),
        this.#request.json("/session/status"),
      ]);
      this.#applyTranslation(translateOpencodePermissions(pending, this.#translator));
      this.#applyTranslation(translateOpencodeQuestions(questions, this.#translator));
      if (!opencodeSessionBusy(status, this.#nativeId) && this.turnActive) {
        this.#translator.turnSettled = true;
        this.#translator.awaitingRun = false;
        this.completeTurn({ raw: status });
      }
    } catch (error) {
      this.emit({
        type: "notice",
        level: "warning",
        message: `OpenCode state could not be reconciled after reconnect: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async #abandon(message: string): Promise<void> {
    this.handleBackendExit(message);
    await terminateProcess(this.#server.childProcess);
  }

  async #autoReply(requestId: string, behavior: "allow" | "deny"): Promise<void> {
    const mapped = opencodePermissionResponseRequest(requestId, {
      behavior,
      ...(behavior === "deny" ? { message: "session is read-only" } : {}),
    });
    try {
      await this.#request.json(mapped.path, {
        method: "POST",
        body: JSON.stringify(mapped.body),
      });
    } catch (error) {
      this.emit({
        type: "notice",
        level: "warning",
        message: `OpenCode permission "${requestId}" could not be auto-${behavior === "allow" ? "approved" : "denied"}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  #applyTranslation(translation: OpencodeTranslation): void {
    for (const event of translation.events) {
      if (event.type === "permission.requested") {
        const behavior = arbitrateOpencodePermission(this.permissionMode, event.request.kind);
        if (behavior !== undefined) {
          void this.#autoReply(event.request.id, behavior);
          continue;
        }
      }
      this.emit(event);
    }
    if (translation.settled !== undefined) {
      const { requestId, behavior, answers, scope } = translation.settled;
      this.withdrawPermission(requestId, behavior, answers, scope);
    }
    // OpenCode drops a stopped run's open requests without a word, and nothing
    // outlives the run that asked, so its end settles them.
    if (translation.turn !== undefined && this.turnActive) this.withdrawPermissions();
    if (translation.turn?.kind === "complete") {
      const stopReason = translation.turn.stopReason
        ?? (this.#interruptRequested ? "interrupted" : undefined);
      this.completeTurn({
        raw: translation.turn.raw,
        ...(stopReason !== undefined ? { stopReason } : {}),
      });
      this.#interruptRequested = false;
    } else if (translation.turn?.kind === "fail") {
      // Only the turn reports the failure; with no turn to fail, the session does.
      if (!this.turnActive) {
        this.emit({ type: "session.error", error: { message: translation.turn.message }, raw: translation.turn.raw });
      }
      this.failTurn(translation.turn.message);
      this.#interruptRequested = false;
    }
  }
}

async function detectOpencode(): Promise<ProviderStatus> {
  const path = await which("opencode");
  if (!path) return { provider: "opencode", installed: false };

  const status: ProviderStatus = { provider: "opencode", installed: true, path };
  const notes: string[] = [];
  // Never read the credential file's contents — its existence is the only
  // signal detection needs, and its absence proves nothing (built-in free or
  // local providers work without it), so leave `authenticated` unknown then.
  const [version, authStat] = await Promise.all([
    probe(path, ["--version"]),
    stat(opencodeAuthPath()).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);
  if (version) status.version = version;

  if (authStat.ok) {
    status.authenticated = true;
    status.authMethod = "local credentials";
  } else if (isNodeError(authStat.error) && authStat.error.code === "ENOENT") {
    notes.push("No OpenCode auth file found; built-in free or local providers may still work");
  } else {
    notes.push("Could not inspect the OpenCode auth file");
  }
  if (notes.length > 0) status.notes = notes;
  return status;
}

function createRequest(baseUrl: string, password: string) {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const fetchFromServer = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", authorization);
    if (init.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    return fetch(new URL(path, baseUrl), { ...init, headers });
  };
  const json = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const response = await fetchFromServer(path, init);
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 2_000);
      throw new ProtocolError(
        "opencode",
        `OpenCode HTTP ${response.status} for ${init.method ?? "GET"} ${path}${detail ? `: ${detail}` : ""}`,
      );
    }
    if (response.status === 204) return undefined;
    const text = await response.text();
    return text ? JSON.parse(text) as unknown : undefined;
  };
  return { fetch: fetchFromServer, json };
}

async function startServer(
  binary: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  onSpawn?: (pid: number) => void,
): Promise<StartedServer> {
  const childProcess = spawnAgentProcess(binary, ["serve", "--port=0", "--hostname=127.0.0.1"], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Report PID immediately before server readiness so loopback HTTP MCP peer checks
  // authorize connections made during `opencode serve` startup.
  if (childProcess.pid !== undefined) onSpawn?.(childProcess.pid);
  let stdout = "";
  let stderr = "";

  const baseUrl = await new Promise<string>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (error?: Error, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) rejectPromise(error);
      else if (url) resolvePromise(url);
    };
    const inspectStdout = (chunk: Buffer | string) => {
      stdout = (stdout + chunk.toString()).slice(-64_000);
      const url = parseOpencodeServerUrl(stdout);
      if (url) finish(undefined, url);
    };
    childProcess.stdout?.on("data", inspectStdout);
    childProcess.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-64_000);
    });
    childProcess.once("error", (error) => finish(error));
    childProcess.once("exit", (code, signal) => {
      finish(new Error(
        `OpenCode server exited before readiness${code !== null ? ` with code ${code}` : ""}`
          + `${signal ? ` (${signal})` : ""}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
      ));
    });
    // A first run against a new version migrates the session database, which
    // takes far longer than a warm start.
    const timeout = setTimeout(() => {
      finish(new Error(
        `Timed out waiting ${SERVER_READY_TIMEOUT_MS / 1_000} seconds for OpenCode server readiness`
          + `${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
      ));
    }, SERVER_READY_TIMEOUT_MS);
  }).catch(async (error: unknown) => {
    await terminateProcess(childProcess);
    throw error;
  });

  return { childProcess, baseUrl, stderr: () => stderr };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      rejectPromise(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function terminateProcess(child: ChildProcess): Promise<void> {
  await terminateProcessTree(child, { graceMs: 1_500, killGraceMs: 1_500 });
}

function sessionIdFromResponse(value: unknown): string {
  if (isRecord(value) && typeof value["id"] === "string") return value["id"];
  throw new ProtocolError("opencode", "OpenCode session create response did not contain an id", value);
}

/**
 * A file goes as text/plain whatever it holds: that is the one mime OpenCode
 * expands through its Read tool (text inlined, PDFs and images attached, a
 * binary refused with a clear error). Any other mime is forwarded to the model
 * as an opaque blob that most providers reject. Its own TUI does the same.
 */
export function inputParts(input: UserInput, cwd: string): Record<string, unknown>[] {
  const parts = typeof input === "string" ? [{ type: "text", text: input } satisfies UserInputPart] : input;
  return parts.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    const absolutePath = resolve(cwd, part.path);
    return {
      type: "file",
      mime: part.type === "image" ? imageMimeType(absolutePath) : "text/plain",
      filename: basename(absolutePath),
      url: pathToFileURL(absolutePath).href,
    };
  });
}

/** SVG is text to the models, not an image they accept, so it is read like a file. */
function imageMimeType(path: string): string {
  const known: Record<string, string> = {
    ".gif": "image/gif",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
  };
  return known[extname(path).toLowerCase()] ?? "text/plain";
}

/**
 * MCP servers in OpenCode's config shape: `remote` for a URL, `local` for a
 * command. OpenCode asks only about shell commands and edits, so a server's
 * tools run without a prompt of its own, as `autoApprove` servers expect.
 */
export function opencodeMcpConfig(servers: readonly McpServerConfig[]): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const server of servers) {
    if (server.url !== undefined) {
      config[server.name] = { type: "remote", url: server.url, enabled: true };
    } else if (server.command !== undefined) {
      config[server.name] = {
        type: "local",
        command: [server.command, ...(server.args ?? [])],
        ...(server.env !== undefined ? { environment: server.env } : {}),
        enabled: true,
      };
    }
  }
  return config;
}

function inlineConfigFromOptions(
  options: SessionOptions,
  providerOptions: OpencodeSessionProviderOptions,
  permission: OpencodePermissionConfig,
): Record<string, unknown> {
  let inherited: Record<string, unknown> = {};
  const configured = options.env?.["OPENCODE_CONFIG_CONTENT"]
    ?? process.env["OPENCODE_CONFIG_CONTENT"];
  if (configured) {
    try {
      const parsed = JSON.parse(configured) as unknown;
      if (isRecord(parsed)) inherited = parsed;
    } catch {
      throw new Error("SessionOptions.env.OPENCODE_CONFIG_CONTENT must contain valid JSON");
    }
  }
  const mcp = opencodeMcpConfig(options.mcpServers ?? []);
  return {
    ...inherited,
    share: "disabled",
    autoupdate: false,
    permission,
    ...(Object.keys(mcp).length > 0
      ? { mcp: { ...(isRecord(inherited["mcp"]) ? inherited["mcp"] : {}), ...mcp } }
      : {}),
    ...(providerOptions.agents !== undefined ? { agent: providerOptions.agents } : {}),
  };
}

function sessionProviderOptions(value: unknown): OpencodeSessionProviderOptions {
  if (!isRecord(value)) return {};
  return {
    ...(typeof value["title"] === "string" ? { title: value["title"] } : {}),
    ...(isRecord(value["agents"]) ? { agents: value["agents"] } : {}),
  };
}

export function parseOpencodeModels(value: unknown): ModelInfo[] {
  if (!isRecord(value) || !Array.isArray(value["providers"]) || !isRecord(value["default"])) {
    throw new ProtocolError("opencode", "OpenCode /config/providers response is malformed");
  }
  const defaults = value["default"];
  const models: ModelInfo[] = [];
  value["providers"].forEach((entry, providerIndex) => {
    if (!isRecord(entry)) {
      throw new ProtocolError("opencode", `OpenCode provider at index ${providerIndex} is malformed`);
    }
    const provider = typeof entry["id"] === "string" ? entry["id"] : undefined;
    if (!provider || !isRecord(entry["models"])) {
      throw new ProtocolError("opencode", `OpenCode provider at index ${providerIndex} has no models`);
    }
    for (const [modelKey, nativeModel] of Object.entries(entry["models"])) {
      if (!isRecord(nativeModel)) {
        throw new ProtocolError("opencode", `OpenCode model ${provider}/${modelKey} is malformed`);
      }
      const modelId = typeof nativeModel["id"] === "string" ? nativeModel["id"] : modelKey;
      const id = `${provider}/${modelId}`;
      const status = nativeModel["status"];
      const normalizedStatus = status === "active" || status === "alpha" || status === "beta"
        || status === "deprecated" ? status : undefined;
      const limits = isRecord(nativeModel["limit"]) ? nativeModel["limit"] : {};
      const capabilities = isRecord(nativeModel["capabilities"])
        ? nativeModel["capabilities"]
        : {};
      const input = isRecord(capabilities["input"]) ? capabilities["input"] : {};
      const variants = isRecord(nativeModel["variants"])
        ? Object.keys(nativeModel["variants"])
        : [];
      models.push({
        id,
        displayName: typeof nativeModel["name"] === "string" ? nativeModel["name"] : modelId,
        provider,
        ...(defaults[provider] === modelId ? { isDefault: true } : {}),
        ...(normalizedStatus !== undefined ? { status: normalizedStatus } : {}),
        ...(variants.length > 0 ? { reasoningEfforts: variants } : {}),
        ...(typeof limits["context"] === "number" ? { contextWindow: limits["context"] } : {}),
        ...(typeof input["image"] === "boolean" ? { supportsImages: input["image"] } : {}),
      });
    }
  });
  return models;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}
