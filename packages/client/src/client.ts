import type {
  AgentEvent,
  AgentSession,
  CreateAgentOptions,
  ModelInfo,
  PermissionHandler,
  PermissionMode,
  ProviderId,
  ProviderStatus,
  ResumeSessionOptions,
  UserInput,
} from "@klein-kit/core";
import {
  BATCH_WINDOW_HEADER,
  BLOB_PETS_PREFIX,
  BLOB_UPLOAD_PATH,
  CAPABILITIES_HEADER,
  CLOSE_UNAUTHORIZED,
  PROTOCOL_VERSION,
  TOKEN_SUBPROTOCOL_PREFIX,
  WS_SUBPROTOCOL,
} from "@klein-kit/protocol";
import type {
  AppearanceInfo,
  CompactAgentEvent,
  InitialPrompt,
  OpName,
  OpParams,
  OpResult,
  ProjectInfo,
  RemoteHandoff,
  ServerFrame,
  ServerSettings,
  SessionHistory,
  SessionInfo,
  WireAccounts,
  WireCapability,
} from "@klein-kit/protocol";
import { RemoteError, connectionLost, describeSocketFailure, reconstructError } from "./errors.js";
import { connectRemoteScreen } from "./remote-screen.js";
import type { RemoteScreen } from "./remote-screen.js";
import { WideReceiver, canReadWide } from "./wide-compression.js";
import { HistoryCache } from "./history-cache.js";
import { applyListChanges } from "./session-list.js";
import { RemoteAgentSession } from "./session.js";
import type { SessionRpc } from "./session.js";
import { StreamedTerminal, polledTerminal } from "./terminal.js";
import type { RemoteTerminal, TerminalLink } from "./terminal.js";
import { normalizeServerUrl } from "./url.js";
import { RemoteWorkflowMirror } from "./workflow.js";
import type { RemoteWorkflowRun, WorkflowRpc } from "./workflow.js";
import type { WorkflowDefinition } from "@klein-kit/orchestrate";
import type { WorkflowSnapshot } from "@klein-kit/protocol";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "blocked" | "closed";

/** Minimal WebSocket surface; satisfied by browsers, Node >= 22, and `ws`. */
export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Drop the connection without a closing handshake (`ws` has it; browsers don't). */
  terminate?(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number; reason: string }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

/**
 * Handshake details handed to a two-parameter `webSocket` factory. Shaped so
 * the `ws` package takes it as-is: `(url, init) => new WS(url, init.protocols, init)`.
 */
export interface WebSocketInit {
  /** Offer all of these; the token rides along as a subprotocol for browser-style sockets. */
  protocols: string[];
  /** `Authorization: Bearer <token>` when a token is set. */
  headers: Record<string, string>;
  /**
   * RFC 7692 `permessage-deflate` option passed through to `ws` factories
   * (`new WS(url, init.protocols, init)`). Ignored by browser WebSockets.
   */
  perMessageDeflate?: boolean | Record<string, unknown>;
  /** Longest message to accept, in bytes, for `ws` factories. Set for a remote screen's media socket. */
  maxPayload?: number;
  /**
   * Set when `fingerprint` pinning is on: returns the TLS socket the client
   * already opened and verified against the pin, so no CA validation is
   * needed on top. The factory's socket must use it (ws does). A factory
   * that ignores it dials on its own with normal CA validation, which a
   * self-signed server fails; the client also refuses such a connection.
   */
  createConnection?: () => unknown;
}

export interface ConnectOptions {
  /** Bearer token the server printed/was given at startup. */
  token?: string;
  /**
   * WebSocket factory for platforms without a global WebSocket (Node 20/21),
   * or to control the handshake. Declare the second parameter to receive the
   * token as a header and subprotocol:
   * `webSocket: (url, init) => new WS(url, init.protocols, init)` with
   * `import WS from "ws"`. One-parameter factories get the token in the URL
   * query instead (legacy; it can end up in logs).
   */
  webSocket?: (url: string, init: WebSocketInit) => WebSocketLike;
  /**
   * Pin the server's TLS certificate: lowercase hex SHA-256 of its DER
   * (the server's `certFingerprint`; colons and case are ignored). The URL
   * must be wss://. The client opens the TLS connection itself, verifies the
   * fingerprint before anything (including the token) is sent, and fails
   * with UNAUTHORIZED on mismatch. Node only; requires a two-parameter
   * `webSocket` factory that honors `init.createConnection`, such as `ws`.
   */
  fingerprint?: string;
  /** Liveness ping cadence while connected, ms. 0 disables. Default 30 000. */
  pingIntervalMs?: number;
  /** How long the link may be silent, with a ping unanswered, before the socket is declared dead. Default 4 000. */
  pingTimeoutMs?: number;
  /** Reconnect backoff ceiling, ms. Default 16 000. */
  maxBackoffMs?: number;
  /** How long the server has to say hello after the socket opens. Default 10 000. */
  helloTimeoutMs?: number;
  /**
   * How long a request made while reconnecting waits for the connection
   * before failing. Default 10 000.
   */
  reconnectWaitMs?: number;
  /**
   * How long a quick request (interrupt, respond, attach, …) may go
   * unanswered before it fails and the link is checked. Default 20 000.
   * An answer queued behind a long message on a slow link gets longer.
   */
  requestTimeoutMs?: number;
  /**
   * Enable WebSocket RFC 7692 `permessage-deflate` compression when supported
   * by the WebSocket factory (e.g. `ws`). Default true.
   */
  compression?: boolean;
  /**
   * Streaming delta coalescing window requested from servers that support
   * `"event-batch"`, in ms (0..250). Default 16. Set `false` to disable
   * negotiating event batching altogether.
   */
  batchWindowMs?: number | false;
}

export interface RemoteCreateAgentOptions extends Omit<CreateAgentOptions, "onPermissionRequest"> {
  onPermissionRequest?: PermissionHandler;
  /**
   * Optional first prompt dispatched atomically with `session.create` in 1 RTT
   * when the server advertises `"create-with-prompt"` (seamless fallback on older servers).
   */
  initialPrompt?: InitialPrompt;
}

export interface RemoteResumeSessionOptions
  extends Omit<ResumeSessionOptions, "onPermissionRequest"> {
  onPermissionRequest?: PermissionHandler;
  /**
   * Optional prompt dispatched atomically with `session.resume` in 1 RTT
   * when the server advertises `"create-with-prompt"` (seamless fallback on older servers).
   */
  initialPrompt?: InitialPrompt;
}

export interface AttachOptions {
  onPermissionRequest?: PermissionHandler;
  /**
   * The last event seq the caller already has (a previous run's mirror's
   * `lastSeq`): the server replays everything after it, if it still holds
   * those events. Otherwise the mirror starts from the snapshot; `replay`
   * on the session says which happened.
   */
  afterSeq?: number;
  /** That mirror's `epoch`, so a server that started over since doesn't take `afterSeq` for one of its own. */
  epoch?: string;
  /**
   * Optional permission mode to apply atomically during `session.attach`
   * (eliminating a follow-up `setPermissionMode` RTT).
   */
  permissionMode?: PermissionMode;
  /**
   * Hint that the caller already holds the full snapshot: on `replay === "cursor"`,
   * servers supporting `"delta-attach"` omit `settledTurns` and heavy `taskState`
   * arrays from the attach reply.
   */
  cursorOnly?: boolean;
  /** Cap recent `settledTurns` returned in a full snapshot (newest N kept). */
  maxSettledTurns?: number;
}

export interface RequestOptions {
  /**
   * While reconnecting, wait for the connection (bounded by
   * `reconnectWaitMs`). Default true; false fails at once with
   * CONNECTION_LOST, for requests that are pointless once the link is down.
   */
  wait?: boolean;
}

/** A remote session as handed out by the client: core AgentSession plus detach. */
export interface RemoteSession extends AgentSession {
  /** Current provider's settings, including changes made by other clients. */
  readonly model?: string | undefined;
  readonly permissionMode?: PermissionMode | undefined;
  /** Reattach cursor — last event seq folded into this mirror. */
  readonly lastSeq: number;
  /** Which of the server's numberings `lastSeq` is from; pass both to `attach`. Undefined on older servers. */
  readonly epoch: string | undefined;
  readonly pendingPermissions: readonly import("@klein-kit/core").PermissionRequest[];
  /** The turn the hosted session is running, as last seen. */
  readonly activeTurnId: string | undefined;
  /** Turns the server reported settled in the last snapshot. */
  readonly settledTurnIds: readonly string[];
  /** Turns the server reported steered into a running or settled turn. */
  readonly steeredTurnIds: readonly string[];
  /** Input carried on a wire event frame (turn.started / turn.steered) for `turnId`, when present. */
  inputFor(turnId: string): UserInput | undefined;
  /** No more turns: the hosted session ended, or this mirror was closed or detached. */
  readonly closed: boolean;
  /**
   * How an `attach` with `afterSeq` caught up: "cursor" replayed every event
   * after it, "snapshot" started from the current state, so what happened
   * in between wasn't replayed. Undefined for other sessions.
   */
  readonly replay: "cursor" | "snapshot" | undefined;
  /** Stop mirroring but leave the hosted session running on the server. */
  detach(): Promise<void>;
}

interface PendingRequest {
  op: OpName;
  resolve: (value: never) => void;
  reject: (error: Error) => void;
}

interface ParkedPrompt {
  params: OpParams<"prompt">;
  resolve: (value: OpResult<"prompt">) => void;
  reject: (error: Error) => void;
}

const BACKOFF_BASE_MS = 150;
const STABLE_RESET_MS = 20_000;
/** Ping timeout for an on-demand link check: after sleep, waiting the full ping timeout is too slow. */
const CHECK_TIMEOUT_MS = 2_000;
/** A ping's wait is counted in this many looks at the link, not by the clock: a computer that slept isn't fooled. */
const PING_LOOKS = 4;
const CLIENT_WIRE_CAPABILITIES: readonly WireCapability[] = [
  "event-batch",
  "compact-events",
  "delta-attach",
  "http-blobs",
  "push-sync",
  "session-list-changes",
  "create-with-prompt",
  "warm-session",
  "remote-control",
];
/** Where the list that pushes are about is cached. */
const SESSION_LIST = "session.list:stopped";
/** Trigger a fast liveness check if sending a prompt/create after this much inbound silence. */
const IDLE_PROBE_THRESHOLD_MS = 5_000;

/**
 * Ops the server answers straight away. One that goes unanswered points at a
 * dead link, so they time out; the rest (starting agents, probing providers,
 * uploads, prompts that are re-sent anyway) may legitimately take a while.
 */
const QUICK_OPS: ReadonlySet<OpName> = new Set<OpName>([
  "session.attach",
  "session.detach",
  "session.list",
  "session.close",
  "cancelQueued",
  "holdQueued",
  "replaceQueued",
  "steer",
  "interrupt",
  "respond",
  "setModel",
  "listModels",
  "setPermissionMode",
  "session.setAccount",
  "accounts.list",
  "accounts.prefer",
  "remote.close",
  "remote.answer",
]);

/**
 * Connect to a @klein-kit/server. Resolves once the hello handshake
 * completes; afterwards the client reconnects forever on transient failures
 * (exponential backoff, 250 ms → 16 s, jittered, reset after 30 s stable),
 * reattaching every live mirror with its seq cursor and re-sending
 * unacknowledged prompts (idempotent by turnId).
 */
export async function connect(url: string, options: ConnectOptions = {}): Promise<KleinClient> {
  const client = new KleinClient(url, options);
  await client.start();
  return client;
}

export interface RunWorkflowOptions {
  /** Providers allowed for "auto" step selection, probed on the server. */
  autoProviders?: ProviderId[];
  /** Reserve host capacity and keep a compact final result after live replay expires. Requires compute. */
  background?: boolean;
  /** Client-generated id; re-sending with the same id never double-runs. */
  workflowId?: string;
}

export class KleinClient implements SessionRpc, WorkflowRpc {
  readonly url: string;

  #options: ConnectOptions;
  #wsUrl: string;
  #factory: (url: string, init: WebSocketInit) => WebSocketLike;
  /** Legacy one-parameter factories can only carry the token in the query. */
  #legacyFactory: boolean;
  #state: ConnectionState = "connecting";
  #stateListeners = new Set<(state: ConnectionState, reason?: Error) => void>();
  #sessionsListeners = new Set<(sessions: SessionInfo[]) => void>();
  #projectsListeners = new Set<(projects: ProjectInfo[]) => void>();
  #handoffsListeners = new Set<(handoffs: RemoteHandoff[]) => void>();
  #handoffs: RemoteHandoff[] | undefined;
  #screens = new Set<RemoteScreen>();
  /** Why the client last blocked or failed; what blocked requests are rejected with. */
  #lastError: Error | undefined;
  /** Latest measured round-trip latency in ms (from ping/pong). */
  #latencyMs: number | undefined;
  /** Timestamp of the most recent inbound frame. */
  #lastInboundAt = 0;

  #socket: WebSocketLike | undefined;
  /** Bumped per socket so stale event listeners can be ignored. */
  #generation = 0;
  #helloSeen = false;
  /** Said hello at least once: a later failure is a dropped link, worth retrying. */
  #everConnected = false;
  #permissionModes: PermissionMode[] | undefined;
  #maxUploadBytes: number | undefined;
  #serverCapabilities = new Set<WireCapability>();
  #activeCapabilities = new Set<WireCapability>();
  /** A server sent something "zstd" can't read: do without from then on. */
  #wideFailed = false;
  /** Streaming terminals of this connection, by their number on it. */
  #terminals = new Map<number, StreamedTerminal>();
  /** The same by the answer that opened it: one can end before whoever asked gets to run. */
  #openedTerminals = new WeakMap<object, StreamedTerminal>();
  #histories = new HistoryCache();
  #etagCache = new Map<string, { etag: string; value: unknown }>();

  #nextId = 1;
  #pending = new Map<number, PendingRequest>();
  #parkedPrompts: ParkedPrompt[] = [];
  /** Sessions closed while offline; the close is sent once the connection is back. */
  #pendingCloses = new Set<string>();
  #sessions = new Map<string, RemoteAgentSession>();
  #workflows = new Map<string, RemoteWorkflowMirror>();
  /**
   * Events for sessions we haven't adopted yet. A network burst can deliver
   * the frames right behind the reply that introduces the session — all
   * within one synchronous dispatch, before the reply's await continuation
   * runs — so unroutable frames are held and drained on adoption.
   */
  #orphanFrames = new Map<string, Array<{ seq: number; event: AgentEvent; input?: UserInput }>>();

  #attempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #stableTimer: ReturnType<typeof setTimeout> | undefined;
  #pingTimer: ReturnType<typeof setInterval> | undefined;
  #pingInFlight = false;
  #pinnedHttpsAgent: { destroy(): void } | undefined;
  #closedByUser = false;

  constructor(url: string, options: ConnectOptions) {
    this.url = url;
    this.#options = options;
    this.#legacyFactory = options.webSocket !== undefined && options.webSocket.length < 2;
    this.#wsUrl = buildWsUrl(url, this.#legacyFactory ? options.token : undefined);
    this.#factory = options.webSocket ?? defaultFactory;
  }

  /** What to ask servers for. */
  get #wanted(): readonly WireCapability[] {
    return canReadWide && !this.#wideFailed && this.#options.compression !== false
      ? [...CLIENT_WIRE_CAPABILITIES, "zstd"]
      : CLIENT_WIRE_CAPABILITIES;
  }

  #init(): WebSocketInit {
    const token = this.#options.token;
    const perMessageDeflate = this.#options.compression === false ? false : { threshold: 2048 };
    const headers: Record<string, string> = {};
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    // 0-RTT capability activation on upgrade (zero extra RTT on modern servers).
    if (this.#options.batchWindowMs !== false) {
      headers[CAPABILITIES_HEADER] = this.#wanted.join(",");
      if (typeof this.#options.batchWindowMs === "number") {
        headers[BATCH_WINDOW_HEADER] = String(this.#options.batchWindowMs);
      }
    }
    if (token === undefined) return { protocols: [WS_SUBPROTOCOL], headers, perMessageDeflate };
    return {
      protocols: [WS_SUBPROTOCOL, TOKEN_SUBPROTOCOL_PREFIX + base64url(token)],
      headers,
      perMessageDeflate,
    };
  }

  // ---- connection lifecycle ------------------------------------------------

  get state(): ConnectionState {
    return this.#state;
  }

  /** Why the client last blocked or failed to connect, in words a person can act on. */
  get lastError(): Error | undefined {
    return this.#lastError;
  }

  /** The permission modes the server allows, from its last hello; undefined means all. */
  get permissionModes(): readonly PermissionMode[] | undefined {
    return this.#permissionModes;
  }

  /** Largest decoded upload the server accepts, in bytes, from its last hello; undefined on older servers. */
  get maxUploadBytes(): number | undefined {
    return this.#maxUploadBytes;
  }

  /** Optional wire extensions advertised by the server in its last hello; empty on older servers. */
  get serverCapabilities(): ReadonlySet<WireCapability> {
    return this.#serverCapabilities;
  }

  /** Latest measured round-trip latency in milliseconds, if known. */
  get latencyMs(): number | undefined {
    return this.#latencyMs;
  }

  /** Subscribe to real-time server-pushed session list updates (`push-sync`). */
  onSessions(listener: (sessions: SessionInfo[]) => void): () => void {
    this.#sessionsListeners.add(listener);
    return () => this.#sessionsListeners.delete(listener);
  }

  /** Subscribe to real-time server-pushed project list updates (`push-sync`). */
  onProjects(listener: (projects: ProjectInfo[]) => void): () => void {
    this.#projectsListeners.add(listener);
    return () => this.#projectsListeners.delete(listener);
  }

  /**
   * Agents on the server waiting for a person at a screen: called with the
   * whole list whenever it changes, on every (re)connect, and right away when
   * it is already known. Servers without `"remote-control"` never call it.
   */
  onRemoteHandoffs(listener: (handoffs: RemoteHandoff[]) => void): () => void {
    this.#handoffsListeners.add(listener);
    if (this.#handoffs) listener(this.#handoffs);
    return () => this.#handoffsListeners.delete(listener);
  }

  /**
   * See and operate a screen: asks for it with `remote.open`, then connects
   * its media socket the way this client connects, pinned certificate and
   * path prefix included. The screen closes with this client's connection; after a
   * reconnect, open it again. Needs a two-parameter `webSocket` factory that
   * sends `init.headers`, such as `ws`; browser sockets can't.
   */
  async openRemoteScreen(params: OpParams<"remote.open">): Promise<RemoteScreen> {
    if (this.#options.webSocket === undefined || this.#legacyFactory) {
      throw new RemoteError("BAD_REQUEST", "remote control needs a webSocket factory that sends init.headers (e.g. ws)");
    }
    const opened = await this.request("remote.open", params);
    const fingerprint = this.#options.fingerprint;
    let screen: RemoteScreen;
    try {
      screen = await connectRemoteScreen(opened, {
        url: this.#wsUrl,
        factory: this.#factory,
        pinned: fingerprint === undefined ? undefined : () => openPinnedSocket(this.#wsUrl, fingerprint),
        timeoutMs: this.#options.helloTimeoutMs ?? 10_000,
        screens: this.#screens,
      });
    } catch (error) {
      // The host has the screen ready for a viewer that isn't coming.
      void this.request("remote.close", { session: opened.session }, { wait: false }).catch(() => undefined);
      throw error;
    }
    if (this.#closedByUser) {
      screen.close();
      throw connectionLost("client closed");
    }
    return screen;
  }

  /**
   * `reason` comes with "blocked" (and a failed first connect): what stopped
   * the client; and with "reconnecting": why the link dropped.
   */
  onStateChange(listener: (state: ConnectionState, reason?: Error) => void): () => void {
    this.#stateListeners.add(listener);
    return () => this.#stateListeners.delete(listener);
  }

  #setState(state: ConnectionState, reason?: Error): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const listener of [...this.#stateListeners]) listener(state, reason);
  }

  /** Stop for good: retrying can't fix a rejected token, pin, certificate or protocol. */
  #block(error: Error): void {
    this.#lastError = error;
    this.#setState("blocked", error);
    this.#rejectInFlight(error);
    for (const parked of this.#parkedPrompts.splice(0)) parked.reject(error);
  }

  /** First connection attempt; rejects instead of retrying so bad addresses/tokens fail fast. */
  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#openSocket(resolve, (error) => {
        this.#lastError = error;
        if (this.#state !== "blocked") {
          this.#setState(error instanceof RemoteError && error.code === "UNAUTHORIZED" ? "blocked" : "closed", error);
        }
        // connect() rejects and nobody holds this client: make sure nothing
        // that arrives late (a hello, a socket) can bring it back to life.
        this.#closedByUser = true;
        this.#socket?.close();
        this.#socket = undefined;
        reject(error);
      });
    });
  }

  #openSocket(onReady?: () => void, onFail?: (error: Error) => void): void {
    const generation = ++this.#generation;
    this.#helloSeen = false;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (onFail) onFail(error);
      else this.#scheduleReconnect(error);
    };
    const ready = (): void => {
      if (settled) return;
      settled = true;
      onReady?.();
    };

    let socket: WebSocketLike | undefined;
    const helloTimer = setTimeout(() => {
      if (!this.#helloSeen && this.#generation === generation) {
        // Retire this attempt first, so a hello (or a pinned TLS socket)
        // that turns up late is ignored rather than reviving it.
        this.#generation++;
        // The upgrade may be done with nobody answering a closing handshake.
        if (socket?.terminate) socket.terminate();
        else socket?.close();
        fail(connectionLost("server did not say hello in time"));
      }
    }, this.#options.helloTimeoutMs ?? 6_000);
    unref(helloTimer);

    const fingerprint = this.#options.fingerprint;
    if (fingerprint === undefined) {
      socket = this.#attachSocket(generation, this.#init(), helloTimer, ready, fail);
      return;
    }
    if (this.#options.webSocket === undefined) {
      clearTimeout(helloTimer);
      fail(new RemoteError(
        "BAD_REQUEST",
        "fingerprint pinning needs a webSocket factory that honors init.createConnection (e.g. ws)",
      ));
      return;
    }
    // Pinned: verify the certificate on our own TLS socket before the
    // WebSocket handshake (and its token) goes anywhere near it.
    void openPinnedSocket(this.#wsUrl, fingerprint).then(
      (tlsSocket) => {
        if (this.#generation !== generation || this.#closedByUser) {
          tlsSocket.destroy();
          clearTimeout(helloTimer);
          return;
        }
        let used = false;
        const init: WebSocketInit = {
          ...this.#init(),
          createConnection: () => {
            used = true;
            return tlsSocket;
          },
        };
        socket = this.#attachSocket(generation, init, helloTimer, ready, fail, () => {
          if (used) return true;
          tlsSocket.destroy();
          return false;
        });
      },
      (error: unknown) => {
        clearTimeout(helloTimer);
        if (this.#generation !== generation) return;
        const failure = error instanceof Error ? error : new Error(String(error));
        if (failure instanceof RemoteError && failure.code === "UNAUTHORIZED") this.#block(failure);
        fail(failure);
      },
    );
  }

  /**
   * Create the socket and wire its listeners. `verifyPinned`, when given,
   * runs at hello and must confirm the factory used the pinned connection.
   */
  #attachSocket(
    generation: number,
    init: WebSocketInit,
    helloTimer: ReturnType<typeof setTimeout>,
    ready: () => void,
    fail: (error: Error) => void,
    verifyPinned?: () => boolean,
  ): WebSocketLike | undefined {
    let socket: WebSocketLike;
    try {
      socket = this.#factory(this.#wsUrl, init);
    } catch (error) {
      clearTimeout(helloTimer);
      fail(error instanceof Error ? error : new Error(String(error)));
      return undefined;
    }
    this.#socket = socket;
    /** What the socket's error event said; its close event only ever says 1006. */
    let lastError: { code?: string; message: string } | undefined;

    const tuneSocket = (): void => {
      const raw = (socket as {
        _socket?: {
          setNoDelay?: (noDelay?: boolean) => void;
          setKeepAlive?: (enable?: boolean, delay?: number) => void;
        };
      })._socket;
      raw?.setNoDelay?.(true);
      raw?.setKeepAlive?.(true, 10_000);
    };
    tuneSocket();

    socket.addEventListener("open", () => {
      // Eliminate Nagle delay (40-200ms) on unpinned ws sockets too; wait for hello before trusting it.
      tuneSocket();
    });
    const binary = socket as { binaryType?: string };
    if (binary.binaryType === "blob") binary.binaryType = "arraybuffer";
    const wide = new WideReceiver((text) => receive(text), () => {
      if (this.#generation !== generation) return;
      this.#wideFailed = true;
      this.#dropSocket("the server sent something unreadable");
    });
    socket.addEventListener("message", ({ data }) => {
      if (this.#generation !== generation) return;
      this.#lastInboundAt = Date.now();
      // Without "zstd" a server has nothing binary to say, and some factories hand texts over as bytes.
      const compressed = typeof data !== "string" && this.#activeCapabilities.has("zstd");
      if (compressed && data instanceof ArrayBuffer) wide.receive(new Uint8Array(data));
      else if (compressed && data instanceof Uint8Array) wide.receive(data);
      else wide.receive(typeof data === "string" ? data : String(data));
    });
    const receive = (text: string): void => {
      if (this.#generation !== generation) return;
      let frame: ServerFrame;
      try {
        frame = JSON.parse(text) as ServerFrame;
      } catch {
        return;
      }
      if (frame.t === "hello") {
        clearTimeout(helloTimer);
        if (frame.protocol !== PROTOCOL_VERSION) {
          this.#closedByUser = true; // No point retrying a protocol mismatch.
          socket.close();
          const error = new RemoteError("BAD_REQUEST", `server speaks klein-remote/${frame.protocol}, this client speaks /${PROTOCOL_VERSION}`);
          this.#block(error);
          fail(error);
          return;
        }
        if (verifyPinned && !verifyPinned()) {
          this.#closedByUser = true; // Retrying the same factory can't fix this.
          socket.close();
          const error = new RemoteError("BAD_REQUEST", "webSocket factory ignored init.createConnection; fingerprint not enforced");
          this.#block(error);
          fail(error);
          return;
        }
        this.#helloSeen = true;
        this.#permissionModes = Array.isArray(frame.permissionModes) ? frame.permissionModes : undefined;
        this.#maxUploadBytes = typeof frame.maxUploadBytes === "number" ? frame.maxUploadBytes : undefined;
        this.#serverCapabilities = new Set(
          Array.isArray(frame.capabilities)
            ? frame.capabilities.filter((cap): cap is WireCapability => typeof cap === "string")
            : [],
        );
        this.#activeCapabilities = new Set(
          Array.isArray(frame.activeCapabilities)
            ? frame.activeCapabilities.filter((cap): cap is WireCapability => typeof cap === "string")
            : [],
        );
        this.#onConnected();
        ready();
        return;
      }
      this.#onFrame(frame);
    };
    // What came before the close is still delivered before it.
    socket.addEventListener("close", (event) => wide.afterwards(() => {
      wide.close();
      if (this.#generation !== generation) return;
      clearTimeout(helloTimer);
      if (event.code === CLOSE_UNAUTHORIZED) {
        const error = new RemoteError("UNAUTHORIZED", "server rejected the token");
        this.#block(error);
        fail(error);
        return;
      }
      const failure =
        lastError !== undefined && !this.#helloSeen
          ? describeSocketFailure(lastError, this.#wsUrl, this.#options.fingerprint !== undefined)
          : connectionLost(`socket closed (${event.code})`);
      // A certificate this client will never trust is final, like a bad token,
      // on a first connect. Once it has worked, it may be a proxy or captive
      // portal after a wake: say so, but keep trying.
      if (failure.code !== "CONNECTION_LOST") {
        if (this.#everConnected) this.#lastError = failure;
        else this.#block(failure);
      }
      fail(failure);
      this.#handleDisconnect(failure.message);
    }));
    socket.addEventListener("error", (event) => {
      // `ws` says what went wrong here (refused, DNS, certificate, HTTP
      // status); the close event that follows only carries 1006. Browser
      // sockets say nothing, and the close code is all there is.
      if (this.#generation !== generation) return;
      const detail = event as { message?: unknown; error?: { code?: unknown; message?: unknown } };
      const message = typeof detail.message === "string" ? detail.message : detail.error?.message;
      if (typeof message !== "string" || message === "") return;
      const code = detail.error?.code;
      lastError = { message, ...(typeof code === "string" ? { code } : {}) };
    });
    return socket;
  }

  #onConnected(): void {
    this.#everConnected = true;
    this.#lastError = undefined;
    this.#setState("connected");
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#stableTimer = setTimeout(() => {
      this.#attempt = 0;
    }, STABLE_RESET_MS);
    unref(this.#stableTimer);
    this.#startPing();
    this.#negotiateCapabilities();
    // Says which list this client has, so that the next push needs only what changed.
    if (this.#sessionsListeners.size > 0 && this.#etagCache.has(SESSION_LIST) && this.#serverCapabilities.has("session-list-changes")) {
      void this.#syncSessions();
    }
    void this.#reattachAndResend();
  }

  /**
   * Pipeline `client.hello` immediately on connect/reconnect when the server
   * advertised wire extensions. WebSocket framing is FIFO and the server handles
   * `client.hello` synchronously, so this costs zero extra round-trips.
   */
  #negotiateCapabilities(): void {
    if (this.#serverCapabilities.size === 0 || this.#options.batchWindowMs === false) return;
    const requested = this.#wanted.filter((cap) => this.#serverCapabilities.has(cap));
    if (requested.length === 0) return;
    // Already activated at 0-RTT via X-Klein-Capabilities upgrade header: skip client.hello.
    if (requested.every((cap) => this.#activeCapabilities.has(cap))) return;
    const params: OpParams<"client.hello"> = {
      capabilities: requested,
      ...(typeof this.#options.batchWindowMs === "number"
        ? { batchWindowMs: this.#options.batchWindowMs }
        : {}),
    };
    this.#send(
      "client.hello",
      params,
      (reply: OpResult<"client.hello">) => { this.#activeCapabilities = new Set(reply.capabilities); },
      () => undefined,
    );
  }

  async #reattachAndResend(): Promise<void> {
    // Closes the user asked for while we were away go first; nobody is
    // waiting on them, and a failure other than the link means it's gone.
    for (const sessionId of [...this.#pendingCloses]) {
      void this.request("session.close", { sessionId }).then(
        () => this.#pendingCloses.delete(sessionId),
        (error: unknown) => {
          if (!(error instanceof RemoteError && error.code === "CONNECTION_LOST")) {
            this.#pendingCloses.delete(sessionId);
          }
        },
      );
    }
    // Reattach all mirrored sessions and workflows in parallel (1 RTT total instead of N).
    const canPipelineParked = this.#serverCapabilities.has("create-with-prompt");
    const parked = canPipelineParked ? this.#parkedPrompts.splice(0) : [];
    const parkedBySession = new Map<string, ParkedPrompt[]>();
    for (const item of parked) {
      const list = parkedBySession.get(item.params.sessionId) ?? [];
      list.push(item);
      parkedBySession.set(item.params.sessionId, list);
    }

    const attachTasks = [
      ...[...this.#sessions.values()].map(async (mirror) => {
        const attachPromise = this.request("session.attach", {
          sessionId: mirror.id,
          afterSeq: mirror.lastSeq,
          ...(mirror.epoch !== undefined ? { epoch: mirror.epoch } : {}),
          ...(this.#serverCapabilities.has("delta-attach") ? { cursorOnly: true } : {}),
        });
        // On modern servers, pipeline parked prompts immediately behind their
        // session.attach frame on the FIFO socket (0 extra RTT!).
        const sessionParked = parkedBySession.get(mirror.id);
        if (sessionParked !== undefined) {
          parkedBySession.delete(mirror.id);
          for (const prompt of sessionParked) {
            this.#send("prompt", prompt.params, prompt.resolve, prompt.reject);
          }
        }
        try {
          const { snapshot, replay } = await attachPromise;
          if (replay === "snapshot") mirror.applySnapshot(snapshot, true);
        } catch (error) {
          if (error instanceof RemoteError && error.code === "NOT_FOUND") {
            mirror.markDead("hosted session no longer exists on the server");
          }
        }
      }),
      ...[...this.#workflows.values()].map(async (mirror) => {
        if (mirror.pendingRun) {
          this.#sendWorkflowRun(mirror);
          return;
        }
        try {
          const { snapshot, replay } = await this.request("workflow.attach", {
            workflowId: mirror.workflowId,
            afterSeq: mirror.lastSeq,
          });
          mirror.applyAttach(snapshot, replay);
        } catch (error) {
          if (error instanceof RemoteError && error.code === "NOT_FOUND") {
            mirror.markDead("hosted workflow no longer exists on the server");
          }
        }
      }),
    ];

    // Parked prompts for sessions without a local mirror can go out immediately too.
    for (const list of parkedBySession.values()) {
      for (const prompt of list) {
        this.#send("prompt", prompt.params, prompt.resolve, prompt.reject);
      }
    }

    await Promise.all(attachTasks);
    if (!canPipelineParked) {
      const remaining = this.#parkedPrompts.splice(0);
      for (const prompt of remaining) {
        this.#send("prompt", prompt.params, prompt.resolve, prompt.reject);
      }
    }
  }

  #handleDisconnect(reason: string): void {
    this.#stopPing();
    this.#orphanFrames.clear(); // Reattach re-syncs; stale frames are useless.
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#loseTerminals(reason);
    this.#rejectInFlight(connectionLost(reason));
    if (this.#closedByUser) return;
    this.#scheduleReconnect(connectionLost(reason));
  }

  #loseTerminals(reason: string): void {
    for (const terminal of this.#terminals.values()) terminal.lost(connectionLost(reason));
    this.#terminals.clear();
  }

  /** Reject non-prompt in-flight requests; park prompts for idempotent re-send. */
  #rejectInFlight(error: Error): void {
    for (const [id, pending] of [...this.#pending]) {
      this.#pending.delete(id);
      pending.reject(error);
    }
  }

  #scheduleReconnect(cause: Error): void {
    if (this.#closedByUser || this.#state === "blocked" || this.#state === "closed") return;
    if (this.#reconnectTimer) return;
    this.#setState("reconnecting", cause);
    const delay =
      this.#attempt === 0
        ? 0
        : Math.min(this.#options.maxBackoffMs ?? 8_000, BACKOFF_BASE_MS * 2 ** (this.#attempt - 1)) *
          (0.5 + Math.random() * 0.5);
    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closedByUser) return;
      this.#openSocket();
    }, delay);
    unref(this.#reconnectTimer);
  }

  #startPing(): void {
    const interval = this.#options.pingIntervalMs ?? 8_000;
    if (interval <= 0) return;
    this.#pingTimer = setInterval(() => void this.#ping(this.#options.pingTimeoutMs ?? 4_000), interval);
    unref(this.#pingTimer);
  }

  /** Bytes this link has delivered, unfinished messages included. Only `ws` knows; browser sockets don't say. */
  #bytesRead(): number | undefined {
    return (this.#socket as { _socket?: { bytesRead?: number } } | undefined)?._socket?.bytesRead;
  }

  /** Settles once the server answered or the link is gone. */
  #ping(timeoutMs: number): Promise<void> {
    const generation = this.#generation;
    const sentAt = Date.now();
    this.#pingInFlight = true;
    let read = this.#bytesRead();
    let silent = 0;
    const watch = setInterval(() => {
      // On a slow link one long message can take minutes, with the answer
      // queued behind it: what arrives of it proves the socket is alive.
      const now = this.#bytesRead();
      if (now !== read) {
        read = now;
        silent = 0;
        return;
      }
      if (++silent < PING_LOOKS) return;
      clearInterval(watch);
      if (this.#generation === generation) this.#pingInFlight = false;
      // So does a whole message, the only sign a browser's socket gives.
      if (Date.now() - this.#lastInboundAt < timeoutMs) return;
      if (this.#generation === generation && this.#state === "connected") {
        this.#dropSocket("server stopped answering pings");
      }
    }, timeoutMs / PING_LOOKS);
    unref(watch);
    return this.request("ping", {}).then(
      () => {
        clearInterval(watch);
        if (this.#generation === generation) {
          this.#pingInFlight = false;
          this.#latencyMs = Math.max(1, Date.now() - sentAt);
        }
      },
      () => {
        clearInterval(watch);
        if (this.#generation === generation) this.#pingInFlight = false;
      },
    );
  }

  /**
   * Give up on the current socket now. A close() would wait for a closing
   * handshake a dead link never completes (30 s in `ws`), with the client
   * still claiming to be connected all the while.
   */
  #dropSocket(reason: string): void {
    const socket = this.#socket;
    this.#generation++; // Its close event, whenever it comes, is stale.
    this.#socket = undefined;
    if (socket?.terminate) socket.terminate();
    else socket?.close(4000, reason);
    this.#handleDisconnect(reason);
  }

  /**
   * Check the link now rather than at the next ping — after the computer
   * wakes, or when the user asks: a dead socket is dropped and reconnected,
   * and a reconnect waiting out its backoff is tried straight away.
   */
  checkNow(): void {
    if (this.#closedByUser) return;
    if (this.#state === "connected") {
      void this.#ping(CHECK_TIMEOUT_MS);
      return;
    }
    if (this.#state === "reconnecting" && this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
      this.#attempt = 0;
      this.#openSocket();
    }
  }

  #stopPing(): void {
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    this.#pingTimer = undefined;
    this.#pingInFlight = false;
  }

  // ---- frames ---------------------------------------------------------------

  #onFrame(frame: ServerFrame): void {
    if (frame.t === "res") {
      const pending = this.#pending.get(frame.id);
      if (!pending) return;
      this.#pending.delete(frame.id);
      if (frame.ok) {
        // Its first output can come in the same go as this answer.
        if (pending.op === "terminal.open") this.#adoptTerminal(frame.result as OpResult<"terminal.open">);
        pending.resolve(frame.result as never);
      } else {
        pending.reject(
          frame.error
            ? reconstructError(frame.error)
            : new RemoteError("INTERNAL", "malformed error reply"),
        );
      }
      return;
    }
    if (frame.t === "evt") {
      this.#deliverEvent(frame.sessionId, frame.seq, frame.event, frame.input);
      return;
    }
    if (frame.t === "evts") {
      for (const item of frame.events) {
        const event = hydrateEvent(item.event, frame.sessionId, frame.provider);
        this.#deliverEvent(frame.sessionId, item.seq, event, item.input);
      }
      return;
    }
    if (frame.t === "term") {
      if (this.#terminals.get(frame.n)?.receive(frame)) this.#terminals.delete(frame.n);
      return;
    }
    if (frame.t === "wfevt") {
      // Workflow mirrors are pre-registered before their request is sent,
      // so an unroutable workflow frame belongs to nobody we care about.
      this.#workflows.get(frame.workflowId)?.onWireEvent(frame.seq, frame.event);
      return;
    }
    if (frame.t === "sessions") {
      if (frame.etag !== undefined) {
        this.#etagCache.set(SESSION_LIST, { etag: frame.etag, value: frame.sessions });
      }
      for (const listener of [...this.#sessionsListeners]) listener(frame.sessions);
      return;
    }
    if (frame.t === "sessions.changed") {
      const held = this.#etagCache.get(SESSION_LIST) as { etag: string; value: SessionInfo[] } | undefined;
      if (held?.etag !== frame.changes.base) {
        void this.#syncSessions();
        return;
      }
      const sessions = applyListChanges(held.value, frame.changes);
      this.#etagCache.set(SESSION_LIST, { etag: frame.etag, value: sessions });
      for (const listener of [...this.#sessionsListeners]) listener(sessions);
      return;
    }
    if (frame.t === "projects") {
      if (frame.etag !== undefined) {
        this.#etagCache.set("projects.list", { etag: frame.etag, value: frame.projects });
      }
      for (const listener of [...this.#projectsListeners]) listener(frame.projects);
      return;
    }
    if (frame.t === "remote.handoffs") {
      this.#handoffs = frame.handoffs;
      for (const listener of [...this.#handoffsListeners]) listener(frame.handoffs);
    }
  }

  #deliverEvent(sessionId: string, seq: number, event: AgentEvent, input?: UserInput): void {
    const mirror = this.#sessions.get(sessionId);
    if (mirror) {
      mirror.onWireEvent(seq, event, input);
      return;
    }
    let held = this.#orphanFrames.get(sessionId);
    if (!held) {
      held = [];
      this.#orphanFrames.set(sessionId, held);
      // Bound the number of unknown sessions we hold frames for.
      if (this.#orphanFrames.size > 64) {
        const oldest = this.#orphanFrames.keys().next().value;
        if (oldest !== undefined) this.#orphanFrames.delete(oldest);
      }
    }
    held.push({ seq, event, ...(input !== undefined ? { input } : {}) });
    if (held.length > 512) held.shift();
  }

  // ---- SessionRpc ------------------------------------------------------------

  /**
   * Send one op. While the client is reconnecting the request waits for the
   * connection (bounded by `reconnectWaitMs`) instead of failing outright, so
   * a Stop or an Allow clicked during a short blip still lands.
   */
  request<O extends OpName>(
    op: O,
    params: OpParams<O>,
    { wait = true }: RequestOptions = {},
  ): Promise<OpResult<O>> {
    return new Promise<OpResult<O>>((resolve, reject) => {
      const unavailable = this.#unavailable();
      if (unavailable) {
        reject(unavailable);
        return;
      }
      if (this.#state === "connected" && this.#socket) {
        this.#send(op, params, resolve as (value: never) => void, reject);
        return;
      }
      if (!wait) {
        reject(connectionLost("not connected"));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined = undefined;
      const off = this.onStateChange((state) => {
        if (state === "connected") {
          settle();
          this.#send(op, params, resolve as (value: never) => void, reject);
        } else if (state === "blocked" || state === "closed") {
          settle();
          reject(this.#unavailable() ?? connectionLost("not connected"));
        }
      });
      const settle = () => {
        off();
        clearTimeout(timer);
      };
      timer = setTimeout(() => {
        off();
        reject(connectionLost("still reconnecting to the server; try again in a moment"));
      }, this.#options.reconnectWaitMs ?? 10_000);
      unref(timer);
    });
  }

  /** Why nothing can be sent at all: the client is closed or blocked. */
  #unavailable(): Error | undefined {
    if (this.#state === "blocked") {
      return this.#lastError ?? new RemoteError("UNAUTHORIZED", "server rejected the token");
    }
    if (this.#state === "closed" || this.#closedByUser) return connectionLost("client is closed");
    return undefined;
  }

  /** Prompts survive reconnects: parked while offline, re-sent after reattach. */
  requestPrompt(params: OpParams<"prompt">): Promise<OpResult<"prompt">> {
    return new Promise<OpResult<"prompt">>((resolve, reject) => {
      const unavailable = this.#unavailable();
      if (unavailable) {
        reject(unavailable);
        return;
      }
      if (this.#state !== "connected" || !this.#socket) {
        this.#parkedPrompts.push({ params, resolve, reject });
        return;
      }
      this.#send("prompt", params, resolve as (value: never) => void, (error) => {
        // A connection loss parks the prompt instead of failing the turn.
        if (error instanceof RemoteError && error.code === "CONNECTION_LOST" && !this.#unavailable()) {
          this.#parkedPrompts.push({ params, resolve, reject });
          return;
        }
        reject(error);
      });
    });
  }

  #send<O extends OpName>(
    op: O,
    params: OpParams<O>,
    resolve: (value: never) => void,
    reject: (error: Error) => void,
  ): void {
    const socket = this.#socket;
    if (!socket || this.#state !== "connected") {
      reject(connectionLost("not connected"));
      return;
    }
    const id = this.#nextId++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = <T>(then: (value: T) => void) => (value: T): void => {
      clearTimeout(timer);
      then(value);
    };
    this.#pending.set(id, { op, resolve: settle(resolve), reject: settle(reject) });
    if (QUICK_OPS.has(op)) {
      const late = (): void => {
        if (!this.#pending.delete(id)) return;
        reject(connectionLost(`the server didn't answer in time (${op})`));
      };
      timer = setTimeout(() => {
        // Silence on a quick op usually means the link died, but the answer may
        // be queued behind a long message. Answers keep their order: it isn't
        // once a ping sent now has been answered.
        const checked = this.#ping(CHECK_TIMEOUT_MS);
        if (this.#bytesRead() === undefined) late();
        else void checked.then(late);
      }, this.#options.requestTimeoutMs ?? 20_000);
      unref(timer);
    }
    try {
      socket.send(JSON.stringify({ t: "req", id, op, params }));
    } catch (error) {
      this.#pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    // If sending a turn/session start after prolonged silence, kick off a fast
    // liveness probe so a half-open socket is detected in <= 2 s instead of 12 s.
    if (
      (op === "prompt" || op === "session.create" || op === "session.resume") &&
      !this.#pingInFlight &&
      this.#lastInboundAt > 0 &&
      Date.now() - this.#lastInboundAt > IDLE_PROBE_THRESHOLD_MS
    ) {
      void this.#ping(CHECK_TIMEOUT_MS);
    }
  }

  /**
   * End a hosted session. While offline the close is remembered and sent
   * once the connection is back, rather than lost with the agent left
   * running; prompts still parked for the session are dropped.
   */
  async requestClose(sessionId: string): Promise<void> {
    this.dropParked(sessionId, new RemoteError("SESSION_CLOSED", "session closed before turn started"));
    if (this.#unavailable()) return;
    if (this.#state === "connected") {
      try {
        await this.request("session.close", { sessionId });
        return;
      } catch (error) {
        if (!(error instanceof RemoteError && error.code === "CONNECTION_LOST")) throw error;
      }
    }
    this.#pendingCloses.add(sessionId);
  }

  /**
   * Withdraw a session's prompts still waiting for the connection, failing
   * them with `error`. Returns how many there were.
   */
  dropParked(
    sessionId: string,
    error: Error = new RemoteError("INTERRUPTED", "stopped before it reached the server"),
  ): number {
    let dropped = 0;
    for (const parked of [...this.#parkedPrompts]) {
      if (parked.params.sessionId !== sessionId) continue;
      this.#parkedPrompts.splice(this.#parkedPrompts.indexOf(parked), 1);
      parked.reject(error);
      dropped += 1;
    }
    return dropped;
  }

  forget(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  forgetWorkflow(workflowId: string): void {
    this.#workflows.delete(workflowId);
  }

  // ---- public API -------------------------------------------------------------

  async detect(providers?: ProviderId[]): Promise<ProviderStatus[]> {
    const { statuses } = await this.request("detect", providers ? { providers } : {});
    return statuses;
  }

  /** Start a session on the server. Mirrors core's createAgent. */
  async createAgent(options: RemoteCreateAgentOptions): Promise<RemoteSession> {
    const { provider, onPermissionRequest, initialPrompt, ...wire } = options;
    if (onPermissionRequest && wire.permissionMode === undefined) wire.permissionMode = "ask";
    const useCombined = initialPrompt !== undefined && this.#serverCapabilities.has("create-with-prompt");
    const snapshot = await this.request("session.create", {
      provider,
      options: wire,
      ...(useCombined ? { initialPrompt } : {}),
    });
    const session = this.#adopt(snapshot, onPermissionRequest, undefined, useCombined ? initialPrompt : undefined);
    if (initialPrompt !== undefined && !useCombined) {
      // Outcome travels as turn.completed / turn.failed events on the session stream.
      void Promise.resolve(
        session.prompt(initialPrompt.input, { ...initialPrompt.options, turnId: initialPrompt.turnId }),
      ).catch(() => undefined);
    }
    return session;
  }

  /** Resume a provider-persisted session on the server. Mirrors core's resumeSession. */
  async resumeSession(options: RemoteResumeSessionOptions): Promise<RemoteSession> {
    const { provider, sessionId, onPermissionRequest, initialPrompt, ...wire } = options;
    if (onPermissionRequest && wire.permissionMode === undefined) wire.permissionMode = "ask";
    const useCombined = initialPrompt !== undefined && this.#serverCapabilities.has("create-with-prompt");
    const snapshot = await this.request("session.resume", {
      provider,
      nativeSessionId: sessionId,
      options: wire,
      ...(useCombined ? { initialPrompt } : {}),
    });
    const session = this.#adopt(snapshot, onPermissionRequest, undefined, useCombined ? initialPrompt : undefined);
    if (initialPrompt !== undefined && !useCombined) {
      void Promise.resolve(
        session.prompt(initialPrompt.input, { ...initialPrompt.options, turnId: initialPrompt.turnId }),
      ).catch(() => undefined);
    }
    return session;
  }

  /**
   * Speculatively pre-warm a standby session or multiplexed daemon on the
   * server before the user sends a prompt. Returns false on older servers or
   * when disconnected; never throws.
   */
  async warmSession(params: OpParams<"session.warm">): Promise<boolean> {
    if (this.#state !== "connected" || !this.#serverCapabilities.has("warm-session")) return false;
    try {
      const { warmed } = await this.request("session.warm", params, { wait: false });
      return warmed === true;
    } catch {
      return false;
    }
  }

  /** Attach to a session another client (or a previous run) created. */
  async attach(sessionId: string, options: AttachOptions = {}): Promise<RemoteSession> {
    const existing = this.#sessions.get(sessionId);
    if (existing) return existing;
    const { afterSeq, epoch, permissionMode, cursorOnly, maxSettledTurns } = options;
    const { snapshot, replay } = await this.request("session.attach", {
      sessionId,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(afterSeq !== undefined && epoch !== undefined ? { epoch } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(cursorOnly === true && this.#serverCapabilities.has("delta-attach") ? { cursorOnly: true } : {}),
      ...(maxSettledTurns !== undefined && this.#serverCapabilities.has("delta-attach")
        ? { maxSettledTurns }
        : {}),
    });
    const session = this.#adopt(
      snapshot,
      options.onPermissionRequest,
      afterSeq !== undefined ? { replay, afterSeq } : undefined,
    );
    if (
      permissionMode !== undefined &&
      snapshot.permissionMode !== permissionMode &&
      !this.#serverCapabilities.has("create-with-prompt")
    ) {
      await session.setPermissionMode(permissionMode).catch(() => undefined);
    }
    return session;
  }

  /** Open a shell on the server's computer. Fails rather than waits when not connected. */
  async openTerminal(params: Omit<OpParams<"terminal.open">, "stream">): Promise<RemoteTerminal> {
    const stream = this.#serverCapabilities.has("terminal-stream");
    const opened = await this.request("terminal.open", { ...params, ...(stream ? { stream } : {}) }, { wait: false });
    const streamed = this.#openedTerminals.get(opened);
    if (streamed) return streamed;
    return polledTerminal(opened, this.#terminalLink());
  }

  #adoptTerminal(opened: OpResult<"terminal.open">): void {
    if (opened.stream === undefined) return;
    const terminal = new StreamedTerminal(opened, opened.stream, this.#terminalLink());
    this.#terminals.set(opened.stream, terminal);
    this.#openedTerminals.set(opened, terminal);
  }

  #terminalLink(): TerminalLink {
    return {
      request: (op, params) => this.request(op, params, { wait: false }),
      send: (frame) => { if (this.#state === "connected") this.#socket?.send(JSON.stringify(frame)); },
    };
  }

  /** `stopped`: also the sessions whose agent stopped that attach can bring back (servers that don't know it ignore it). */
  async listSessions(options: { stopped?: boolean } = {}): Promise<SessionInfo[]> {
    const stopped = options.stopped === true;
    const key = stopped ? SESSION_LIST : "session.list";
    const cached = this.#etagCache.get(key) as { etag: string; value: SessionInfo[] } | undefined;
    const useEtag = this.#serverCapabilities.has("etag");
    const result = await this.request("session.list", {
      ...(stopped ? { stopped: true } : {}),
      ...(useEtag ? { ifNoneMatch: cached?.etag ?? "" } : {}),
    });
    if (result.notModified === true && cached !== undefined) return cached.value;
    // To the list this asked about, which a push may have replaced meanwhile.
    const sessions = result.changes !== undefined && cached !== undefined
      ? applyListChanges(cached.value, result.changes)
      : result.sessions;
    if (result.etag !== undefined) this.#etagCache.set(key, { etag: result.etag, value: sessions });
    return sessions;
  }

  /** Ask for the session list and tell who listens, if it isn't the one they know. */
  async #syncSessions(): Promise<void> {
    const before = this.#etagCache.get(SESSION_LIST)?.etag;
    const sessions = await this.listSessions({ stopped: true }).catch(() => undefined);
    if (sessions === undefined || this.#etagCache.get(SESSION_LIST)?.etag === before) return;
    for (const listener of [...this.#sessionsListeners]) listener(sessions);
  }

  /**
   * A desktop's saved conversation (servers with `session-history`). Chats
   * opened lately are remembered, and then only what is new in them travels.
   */
  async sessionHistory(sessionId: string): Promise<SessionHistory> {
    if (!this.#serverCapabilities.has("history-changes")) return this.request("session.history", { sessionId });
    const ask = async (etag = ""): Promise<SessionHistory | undefined> =>
      this.#histories.take(sessionId, await this.request("session.history", { sessionId, ifNoneMatch: etag }));
    return (await ask(this.#histories.etag(sessionId)))
      // Two asked at once, and the other's answer took the place of the one this builds on.
      ?? (await ask(this.#histories.etag(sessionId)))
      ?? (await ask())!;
  }

  /** ETag-cached wrapper around `projects.list`. */
  async listProjects(): Promise<ProjectInfo[]> {
    const key = "projects.list";
    const cached = this.#etagCache.get(key) as { etag: string; value: ProjectInfo[] } | undefined;
    const useEtag = this.#serverCapabilities.has("etag");
    const result = await this.request("projects.list", useEtag ? { ifNoneMatch: cached?.etag ?? "" } : {});
    if (result.notModified === true && cached !== undefined) return cached.value;
    if (result.etag !== undefined) this.#etagCache.set(key, { etag: result.etag, value: result.projects });
    return result.projects;
  }

  /** ETag-cached wrapper around `appearance.get`. */
  async getAppearance(): Promise<AppearanceInfo> {
    const key = "appearance.get";
    const cached = this.#etagCache.get(key) as { etag: string; value: AppearanceInfo } | undefined;
    const useEtag = this.#serverCapabilities.has("etag");
    const result = await this.request("appearance.get", useEtag ? { ifNoneMatch: cached?.etag ?? "" } : {});
    if (result.notModified === true && cached !== undefined) return cached.value;
    const { etag, notModified: _notModified, ...info } = result;
    if (etag !== undefined) this.#etagCache.set(key, { etag, value: info });
    return info;
  }

  /** ETag-cached wrapper around `settings.get`. */
  async getSettings(): Promise<ServerSettings> {
    const key = "settings.get";
    const cached = this.#etagCache.get(key) as { etag: string; value: ServerSettings } | undefined;
    const useEtag = this.#serverCapabilities.has("etag");
    const result = await this.request("settings.get", useEtag ? { ifNoneMatch: cached?.etag ?? "" } : {});
    if (result.notModified === true && cached !== undefined) return cached.value;
    const { etag, notModified: _notModified, ...settings } = result;
    if (etag !== undefined) this.#etagCache.set(key, { etag, value: settings });
    return settings;
  }

  /**
   * The accounts of a provider on the server's machine, or undefined when the
   * server is too old to say. Starts no agent there and uses no quota.
   */
  async accounts(provider: ProviderId): Promise<WireAccounts | undefined> {
    if (!this.#serverCapabilities.has("accounts")) return undefined;
    return this.request("accounts.list", { provider });
  }

  /** The account that provider's sessions there run on, but for those with one of their own. */
  async preferAccount(provider: ProviderId, account: string): Promise<void> {
    if (!this.#serverCapabilities.has("accounts")) {
      throw new RemoteError("BAD_REQUEST", "This server runs an older version that can't switch accounts. Update it and try again.");
    }
    await this.request("accounts.prefer", { provider, account });
    this.#etagCache.delete(`models.catalog:${provider}`);
  }

  /** ETag-cached provider model listing (uses `models.catalog` when supported, else `models.list`). */
  async listModels(provider: ProviderId): Promise<ModelInfo[]> {
    if (!this.#serverCapabilities.has("etag")) {
      return this.request("models.list", { provider });
    }
    const key = `models.catalog:${provider}`;
    const cached = this.#etagCache.get(key) as { etag: string; value: ModelInfo[] } | undefined;
    const result = await this.request("models.catalog", {
      provider,
      ifNoneMatch: cached?.etag ?? "",
    });
    if (result.notModified === true && cached !== undefined) return cached.value;
    if (result.etag !== undefined) this.#etagCache.set(key, { etag: result.etag, value: result.models });
    return result.models;
  }

  /**
   * Fetch a pet's sprite sheet as raw bytes, caching by ETag. Uses the binary
   * HTTP `/blobs/pets/:id` endpoint with `If-None-Match` / `304 Not Modified`
   * when advertised (avoiding base64 bloat), falling back to WS `pets.sheet`.
   */
  async fetchPetSheet(id: string): Promise<Uint8Array> {
    const unavailable = this.#unavailable();
    if (unavailable) throw unavailable;
    const key = `pets.sheet:${id}`;
    const cached = this.#etagCache.get(key) as { etag: string; value: Uint8Array } | undefined;
    const httpBase = this.#httpOrigin();
    if (this.#serverCapabilities.has("http-blobs")) {
      const pathAndQuery = `${BLOB_PETS_PREFIX}${encodeURIComponent(id)}`;
      const headers: Record<string, string> = {};
      if (this.#options.token !== undefined) headers.authorization = `Bearer ${this.#options.token}`;
      if (cached !== undefined) headers["if-none-match"] = `"${cached.etag}"`;
      if (this.#options.fingerprint !== undefined) {
        const res = await this.#pinnedHttpRequest("GET", pathAndQuery, headers);
        if (res.status === 304 && cached !== undefined) return cached.value;
        if (res.status === 404) throw new RemoteError("NOT_FOUND", `no pet ${id}`);
        if (res.status === 401) throw new RemoteError("UNAUTHORIZED", "server rejected the token");
        if (res.status < 200 || res.status >= 300) {
          throw new RemoteError("INTERNAL", `pet sheet request failed (${res.status})`);
        }
        const etag = res.etag ? res.etag.replace(/^W\//i, "").replace(/^"|"$/g, "") : undefined;
        if (etag) this.#etagCache.set(key, { etag, value: res.body });
        return res.body;
      }
      if (httpBase !== undefined && typeof globalThis.fetch === "function") {
        const response = await globalThis.fetch(`${httpBase}${pathAndQuery}`, {
          method: "GET",
          headers,
        });
        if (response.status === 304 && cached !== undefined) return cached.value;
        if (response.status === 404) throw new RemoteError("NOT_FOUND", `no pet ${id}`);
        if (response.status === 401) throw new RemoteError("UNAUTHORIZED", "server rejected the token");
        if (!response.ok) throw new RemoteError("INTERNAL", `pet sheet request failed (${response.status})`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const rawEtag = response.headers.get("etag");
        const etag = rawEtag ? rawEtag.replace(/^W\//i, "").replace(/^"|"$/g, "") : undefined;
        if (etag) this.#etagCache.set(key, { etag, value: bytes });
        return bytes;
      }
    }

    const useEtag = this.#serverCapabilities.has("etag");
    const result = await this.request("pets.sheet", {
      id,
      ...(useEtag ? { ifNoneMatch: cached?.etag ?? "" } : {}),
    });
    if (result.notModified === true && cached !== undefined) return cached.value;
    const bytes = fromBase64(result.data);
    if (result.etag !== undefined) this.#etagCache.set(key, { etag: result.etag, value: bytes });
    return bytes;
  }

  /**
   * Upload a file to the server machine for use in file/image prompt parts.
   * Checks the server's advertised `maxUploadBytes` before sending so an
   * oversized payload never trips the WebSocket frame limit. Uses binary HTTP
   * `POST /blobs/upload` (with automatic gzip for compressible data) when the
   * server advertises `"http-blobs"`, eliminating +33% base64 overhead.
   */
  async upload(name: string, data: Uint8Array | ArrayBuffer): Promise<{ path: string }> {
    const unavailable = this.#unavailable();
    if (unavailable) throw unavailable;
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.byteLength === 0) throw new RemoteError("BAD_REQUEST", "upload is empty");
    if (this.#maxUploadBytes !== undefined && bytes.byteLength > this.#maxUploadBytes) {
      throw new RemoteError("BAD_REQUEST", `upload exceeds ${formatUploadLimit(this.#maxUploadBytes)}`);
    }
    const httpBase = this.#httpOrigin();
    if (
      this.#serverCapabilities.has("http-blobs") &&
      (this.#options.fingerprint !== undefined || (httpBase !== undefined && typeof globalThis.fetch === "function"))
    ) {
      let body: Uint8Array = bytes;
      const headers: Record<string, string> = {
        "content-type": "application/octet-stream",
      };
      if (this.#options.token !== undefined) headers.authorization = `Bearer ${this.#options.token}`;
      if (bytes.byteLength >= 1024 && !looksPrecompressed(bytes)) {
        const compressed = await tryGzip(bytes);
        if (compressed !== undefined && compressed.byteLength < bytes.byteLength * 0.9) {
          body = compressed;
          headers["content-encoding"] = "gzip";
        }
      }
      const pathAndQuery = `${BLOB_UPLOAD_PATH}?name=${encodeURIComponent(name)}`;
      if (this.#options.fingerprint !== undefined) {
        const res = await this.#pinnedHttpRequest("POST", pathAndQuery, headers, body);
        if (res.status === 401) throw new RemoteError("UNAUTHORIZED", "server rejected the token");
        if (res.status === 400 || res.status === 413) {
          let errMsg: string | undefined;
          try {
            errMsg = (JSON.parse(new TextDecoder().decode(res.body)) as { error?: string }).error;
          } catch {
            // ignore
          }
          throw new RemoteError("BAD_REQUEST", errMsg ?? `upload failed (${res.status})`);
        }
        if (res.status < 200 || res.status >= 300) {
          throw new RemoteError("INTERNAL", `upload failed (${res.status})`);
        }
        return JSON.parse(new TextDecoder().decode(res.body)) as { path: string };
      }
      const response = await globalThis.fetch(
        `${httpBase}${pathAndQuery}`,
        {
          method: "POST",
          headers,
          body: body as never,
        },
      );
      if (response.status === 401) throw new RemoteError("UNAUTHORIZED", "server rejected the token");
      if (response.status === 400 || response.status === 413) {
        const err = (await response.json().catch(() => ({}))) as { error?: string };
        throw new RemoteError("BAD_REQUEST", err.error ?? `upload failed (${response.status})`);
      }
      if (!response.ok) throw new RemoteError("INTERNAL", `upload failed (${response.status})`);
      return (await response.json()) as { path: string };
    }
    return this.request("upload", { name, data: toBase64(bytes) });
  }

  /**
   * Perform an HTTP(S) blob request over a keep-alive TLS socket pinned to
   * `this.#options.fingerprint`, so Tailscale self-signed servers still use
   * binary `"http-blobs"` instead of falling back to base64 over WebSocket.
   */
  async #pinnedHttpRequest(
    method: "GET" | "POST",
    pathAndQuery: string,
    headers: Record<string, string>,
    body?: Uint8Array,
  ): Promise<{ status: number; body: Uint8Array; etag?: string }> {
    const fingerprint = this.#options.fingerprint;
    if (fingerprint === undefined) throw new RemoteError("INTERNAL", "pinned HTTP request without fingerprint");
    const parsed = new URL(this.#wsUrl);
    if (parsed.protocol !== "wss:") {
      throw new RemoteError("BAD_REQUEST", "fingerprint pinning requires a wss:// URL");
    }
    const https = await import("node:https");
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = parsed.port === "" ? 443 : Number(parsed.port);
    if (this.#pinnedHttpsAgent === undefined) {
      const wsUrl = this.#wsUrl;
      const expectedFp = fingerprint;
      const agent = new https.Agent({ keepAlive: true, maxSockets: 4 });
      (agent as unknown as {
        createConnection: (
          options: unknown,
          callback?: (err: Error | null, stream?: unknown) => void,
        ) => undefined;
      }).createConnection = (_options, callback) => {
        if (typeof callback !== "function") {
          throw new RemoteError("INTERNAL", "PinnedHttpsAgent requires async createConnection callback");
        }
        void openPinnedSocket(wsUrl, expectedFp).then(
          (socket) => callback(null, socket),
          (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
        );
        return undefined;
      };
      this.#pinnedHttpsAgent = agent;
    }
    const reqHeaders: Record<string, string> = { ...headers };
    if (body !== undefined) reqHeaders["content-length"] = String(body.byteLength);
    return new Promise<{ status: number; body: Uint8Array; etag?: string }>((resolve, reject) => {
      const req = https.request(
        {
          host,
          port,
          method,
          path: pathAndQuery,
          headers: reqHeaders,
          agent: this.#pinnedHttpsAgent as never,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const etag = typeof res.headers.etag === "string" ? res.headers.etag : undefined;
            resolve({
              status: res.statusCode ?? 0,
              body: new Uint8Array(Buffer.concat(chunks)),
              ...(etag !== undefined ? { etag } : {}),
            });
          });
          res.on("error", reject);
        },
      );
      req.on("error", (error: Error & { code?: string }) => {
        if (error instanceof RemoteError) reject(error);
        else reject(describeSocketFailure(error, this.#wsUrl, true));
      });
      if (body !== undefined) req.write(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
      req.end();
    });
  }

  /** HTTP(S) origin matching the WS endpoint, when standard fetch can reach it (not pinned self-signed TLS). */
  #httpOrigin(): string | undefined {
    if (this.#options.fingerprint !== undefined) return undefined;
    try {
      const parsed = new URL(this.#wsUrl);
      const protocol = parsed.protocol === "wss:" ? "https:" : parsed.protocol === "ws:" ? "http:" : undefined;
      if (protocol === undefined) return undefined;
      return `${protocol}//${parsed.host}`;
    } catch {
      return undefined;
    }
  }

  /**
   * Run an @klein-kit/orchestrate workflow on the server. Returns the handle
   * synchronously (like core's prompt()): await it for the WorkflowResult,
   * iterate it for live events. The run keeps executing (and is
   * reattachable) if this client disconnects.
   */
  runWorkflow(definition: WorkflowDefinition, options: RunWorkflowOptions = {}): RemoteWorkflowRun {
    const workflowId = options.workflowId ?? globalThis.crypto.randomUUID();
    const mirror = new RemoteWorkflowMirror(this, workflowId, {
      name: definition.name,
      goal: definition.goal,
    });
    // Registered before the request is even sent, so frames arriving in the
    // same network burst as the reply are folded, never dropped.
    this.#workflows.set(workflowId, mirror);
    mirror.pendingRun = {
      workflowId,
      definition,
      ...(options.autoProviders !== undefined || options.background
        ? { options: {
          ...(options.autoProviders !== undefined && { autoProviders: options.autoProviders }),
          ...(options.background && { background: true }),
        } }
        : {}),
    };
    this.#sendWorkflowRun(mirror);
    return mirror;
  }

  #sendWorkflowRun(mirror: RemoteWorkflowMirror): void {
    const params = mirror.pendingRun;
    if (!params) return;
    void this.request("workflow.run", params).then(
      (snapshot) => mirror.applyAttach(snapshot, "snapshot"),
      (error: unknown) => {
        // A lost connection retries via pendingRun on the next reattach.
        if (error instanceof RemoteError && error.code === "CONNECTION_LOST") return;
        mirror.markFailed(error instanceof Error ? error : new Error(String(error)));
      },
    );
  }

  /** Attach to a workflow another client (or a previous run) started. */
  attachWorkflow(workflowId: string): RemoteWorkflowRun {
    const existing = this.#workflows.get(workflowId);
    if (existing) return existing;
    const mirror = new RemoteWorkflowMirror(this, workflowId, { name: "", goal: "" });
    this.#workflows.set(workflowId, mirror);
    void this.request("workflow.attach", { workflowId }).then(
      ({ snapshot, replay }) => mirror.applyAttach(snapshot, replay),
      (error: unknown) => {
        if (error instanceof RemoteError && error.code === "CONNECTION_LOST") return;
        mirror.markFailed(error instanceof Error ? error : new Error(String(error)));
      },
    );
    return mirror;
  }

  async listWorkflows(): Promise<WorkflowSnapshot[]> {
    const { workflows } = await this.request("workflow.list", {});
    return workflows;
  }

  #adopt(
    snapshot: OpResult<"session.create">,
    handler: PermissionHandler | undefined,
    caughtUp?: { replay: "cursor" | "snapshot"; afterSeq: number },
    initialPrompt?: InitialPrompt,
  ): RemoteSession {
    const mirror = new RemoteAgentSession(this, snapshot, handler, caughtUp);
    if (initialPrompt !== undefined) mirror.adoptInitialPrompt(initialPrompt);
    this.#sessions.set(mirror.id, mirror);
    // Deliver frames that raced ahead of the adopting reply; seqs at or
    // below the snapshot are dropped by the mirror's cursor.
    const held = this.#orphanFrames.get(mirror.id);
    if (held) {
      this.#orphanFrames.delete(mirror.id);
      for (const { seq, event, input } of held) mirror.onWireEvent(seq, event, input);
    }
    return mirror;
  }

  /** Close the connection. Hosted sessions keep running on the server. */
  async close(): Promise<void> {
    this.#closedByUser = true;
    this.#setState("closed");
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#stopPing();
    this.#pinnedHttpsAgent?.destroy();
    this.#pinnedHttpsAgent = undefined;
    this.#loseTerminals("client closed");
    this.#rejectInFlight(connectionLost("client closed"));
    for (const parked of this.#parkedPrompts.splice(0)) {
      parked.reject(connectionLost("client closed"));
    }
    this.#pendingCloses.clear();
    this.#etagCache.clear();
    this.#histories.clear();
    for (const mirror of [...this.#sessions.values()]) {
      mirror.markDetached("client closed");
    }
    this.#sessions.clear();
    for (const mirror of [...this.#workflows.values()]) {
      mirror.markDead("client closed");
    }
    this.#workflows.clear();
    for (const screen of [...this.#screens]) screen.close();
    this.#socket?.close(1000, "client closed");
    this.#socket = undefined;
  }
}

function buildWsUrl(url: string, token: string | undefined): string {
  const parsed = new URL(normalizeServerUrl(url));
  if (token !== undefined) parsed.searchParams.set("token", token);
  return parsed.toString();
}

function defaultFactory(url: string, init: WebSocketInit): WebSocketLike {
  const WS = (globalThis as {
    WebSocket?: new (url: string, protocols?: string[]) => WebSocketLike;
  }).WebSocket;
  if (!WS) {
    throw new Error(
      "no global WebSocket (Node < 22?) — pass options.webSocket, e.g. " +
        'webSocket: (url, init) => new WS(url, init.protocols, init) with `import WS from "ws"`',
    );
  }
  // Standard WebSockets can't set headers; the token rides as a subprotocol.
  return new WS(url, init.protocols);
}

function toBase64(bytes: Uint8Array): string {
  const NodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (NodeBuffer !== undefined) return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
  }
  return btoa(chunks.join(""));
}

function fromBase64(text: string): Uint8Array {
  const NodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (NodeBuffer !== undefined) return new Uint8Array(NodeBuffer.from(text, "base64"));
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Skip gzip when magic bytes indicate already-compressed media/archive formats. */
function looksPrecompressed(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  // PNG
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  // WebP (RIFF....WEBP)
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return true;
  // GIF / GZIP / ZIP
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return true;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return true;
  return false;
}

async function tryGzip(bytes: Uint8Array): Promise<Uint8Array | undefined> {
  try {
    const zlib = await import("node:zlib");
    return new Uint8Array(zlib.gzipSync(bytes, { level: 4 }));
  } catch {
    return undefined;
  }
}

function formatUploadLimit(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`;
}

function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Colon-free lowercase hex, so "AB:CD…" and "abcd…" pins compare equal. */
function normalizeFingerprint(value: string): string {
  return value.replace(/:/g, "").toLowerCase();
}

interface PinnedSocket {
  destroy(): void;
}

/** Bounded TLS session ticket cache keyed by `host:port:fingerprint` for 1-RTT TLS resumption. */
const tlsSessionCache = new Map<string, Buffer>();
const MAX_TLS_SESSIONS = 64;

function rememberTlsSession(key: string, session: Buffer): void {
  tlsSessionCache.delete(key);
  tlsSessionCache.set(key, session);
  if (tlsSessionCache.size > MAX_TLS_SESSIONS) {
    const oldest = tlsSessionCache.keys().next().value;
    if (oldest !== undefined) tlsSessionCache.delete(oldest);
  }
}

/**
 * Open a TLS connection to the server with CA validation off, then accept it
 * only if the leaf certificate's SHA-256 matches the pin. Nothing is written
 * to the socket before the check passes. Reuses cached TLS session tickets for
 * fast 1-RTT resumption on reconnect.
 */
async function openPinnedSocket(wsUrl: string, fingerprint: string): Promise<PinnedSocket> {
  const parsed = new URL(wsUrl);
  if (parsed.protocol !== "wss:") {
    throw new RemoteError("BAD_REQUEST", "fingerprint pinning requires a wss:// URL");
  }
  const tls = await import("node:tls");
  const { isIP } = await import("node:net");
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port === "" ? 443 : Number(parsed.port);
  const expected = normalizeFingerprint(fingerprint);
  const cacheKey = `${host}:${port}:${expected}`;
  const cachedSession = tlsSessionCache.get(cacheKey);
  return new Promise<PinnedSocket>((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
      ...(cachedSession !== undefined ? { session: cachedSession } : {}),
      ...(isIP(host) === 0 ? { servername: host } : {}),
    });
    const onError = (error: Error & { code?: string }): void => {
      if (cachedSession !== undefined) tlsSessionCache.delete(cacheKey);
      reject(describeSocketFailure(error, wsUrl, true));
    };
    socket.once("error", onError);
    socket.once("secureConnect", () => {
      socket.off("error", onError);
      socket.setNoDelay?.(true);
      socket.setKeepAlive?.(true, 10_000);
      const presented = socket.getPeerCertificate().fingerprint256;
      const resumed = cachedSession !== undefined && socket.isSessionReused?.() === true;
      if (typeof presented === "string") {
        if (normalizeFingerprint(presented) !== expected) {
          tlsSessionCache.delete(cacheKey);
          socket.destroy();
          reject(new RemoteError("UNAUTHORIZED", "server certificate fingerprint does not match the pin"));
          return;
        }
      } else if (!resumed) {
        tlsSessionCache.delete(cacheKey);
        socket.destroy();
        reject(new RemoteError("UNAUTHORIZED", "server certificate fingerprint does not match the pin"));
        return;
      }
      // Cache session tickets emitted after fingerprint verification passes.
      socket.on("session", (session: Buffer) => rememberTlsSession(cacheKey, session));
      socket.on("error", () => undefined); // The WebSocket layer reports failures from here on.
      resolve(socket);
    });
  });
}

function hydrateEvent(
  event: AgentEvent | CompactAgentEvent,
  sessionId: string,
  provider: ProviderId,
): AgentEvent {
  if (event.sessionId !== undefined && event.provider !== undefined) {
    return event as AgentEvent;
  }
  return {
    ...event,
    sessionId: event.sessionId ?? sessionId,
    provider: event.provider ?? provider,
  } as AgentEvent;
}

function unref(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  (timer as { unref?: () => void }).unref?.();
}
