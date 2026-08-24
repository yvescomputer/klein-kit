import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { createAgent, resumeSession, detectProviders } from "@klein-kit/core";
import type { PermissionMode, ProviderId, SessionOptions } from "@klein-kit/core";
import { validateDefinition } from "@klein-kit/orchestrate";
import {
  CLOSE_UNAUTHORIZED,
  DEFAULT_PORT,
  PROTOCOL_VERSION,
  WS_PATH,
} from "@klein-kit/protocol";
import type {
  EventSubscriber,
} from "./host.js";
import type {
  HelloFrame,
  OpName,
  OpParams,
  OpResult,
  RequestFrame,
  ResponseFrame,
  SessionInfo,
  WireSessionOptions,
  WorkflowSnapshot,
} from "@klein-kit/protocol";
import { SessionHost } from "./host.js";
import { WorkflowHost } from "./workflow-host.js";
import type { WorkflowSubscriber } from "./workflow-host.js";
import { OpError, toWireError } from "./op-error.js";

const SERVER_VERSION = "0.1.0";

export interface KleinServerOptions {
  /** Defaults to 12199 (0x2FA7 — International Klein Blue). 0 picks a free port. */
  port?: number;
  /** Defaults to 127.0.0.1. Bind wider only behind SSH/Tailscale or similar. */
  host?: string;
  /** Bearer token clients must present. Generated and reported when omitted. */
  token?: string;
  /** Replay ring buffer size per session. Default 5000. */
  maxBufferedEvents?: number;
  /** Settled-turn history per session, for gap recovery. Default 256. */
  maxSettledTurns?: number;
  /** How long an ended session stays attachable, ms. Default 300 000. */
  retainClosedMs?: number;
  /** WebSocket keepalive ping interval, ms. 0 disables. Default 30 000. */
  heartbeatMs?: number;
  /** Receives one-line log messages. Default: silent. */
  log?: (line: string) => void;
  /** Working directories advertised to clients for new sessions. Default: none. */
  projects?: () => Array<{ name: string; path: string }>;
  /** Decoded byte cap for client uploads. Default 25 MiB. */
  maxUploadBytes?: number;
}

export interface KleinServer {
  /** WebSocket endpoint clients connect to (without the token). */
  readonly url: string;
  readonly port: number;
  readonly token: string;
  sessions(): SessionInfo[];
  workflows(): WorkflowSnapshot[];
  /** Stop listening. Closes hosted sessions unless closeSessions is false. */
  close(options?: { closeSessions?: boolean }): Promise<void>;
}

interface ClientConn {
  socket: WebSocket;
  alive: boolean;
  /** session host id → subscriber registered on that host. */
  subscriptions: Map<string, EventSubscriber>;
  /** workflow host id → subscriber registered on that host. */
  workflowSubscriptions: Map<string, WorkflowSubscriber>;
}

/** Start a klein-remote/1 server that hosts sessions for remote clients. */
export async function startServer(options: KleinServerOptions = {}): Promise<KleinServer> {
  const host = options.host ?? "127.0.0.1";
  const token = options.token ?? randomBytes(24).toString("base64url");
  const limits = {
    maxBufferedEvents: options.maxBufferedEvents ?? 5000,
    maxSettledTurns: options.maxSettledTurns ?? 256,
    retainClosedMs: options.retainClosedMs ?? 300_000,
  };
  const log = options.log ?? (() => undefined);

  const hosts = new Map<string, SessionHost>();
  const workflowHosts = new Map<string, WorkflowHost>();
  const conns = new Set<ClientConn>();

  const retire = (retired: SessionHost): void => {
    retired.dispose();
    hosts.delete(retired.id);
    for (const conn of conns) conn.subscriptions.delete(retired.id);
    log(`session ${retired.id} retired`);
  };

  const retireWorkflow = (retired: WorkflowHost): void => {
    retired.dispose();
    workflowHosts.delete(retired.id);
    for (const conn of conns) conn.workflowSubscriptions.delete(retired.id);
    log(`workflow ${retired.id} retired`);
  };

  const getWorkflowHost = (workflowId: unknown): WorkflowHost => {
    const found = typeof workflowId === "string" ? workflowHosts.get(workflowId) : undefined;
    if (!found) throw new OpError("NOT_FOUND", `unknown workflow "${String(workflowId)}"`);
    return found;
  };

  const getHost = (sessionId: unknown): SessionHost => {
    const found = typeof sessionId === "string" ? hosts.get(sessionId) : undefined;
    if (!found) throw new OpError("NOT_FOUND", `unknown session "${String(sessionId)}"`);
    return found;
  };

  const hostSession = async (
    provider: ProviderId,
    wireOptions: WireSessionOptions | undefined,
    resume?: string,
  ): Promise<SessionHost> => {
    // The permission callback never crosses the wire: requests stay pending on
    // the hosted session and surface to clients as permission.requested events.
    const sessionOptions: SessionOptions = { ...wireOptions };
    delete (sessionOptions as { onPermissionRequest?: unknown }).onPermissionRequest;
    const session =
      resume !== undefined
        ? await resumeSession({ ...sessionOptions, provider, sessionId: resume })
        : await createAgent({ ...sessionOptions, provider });
    const created = new SessionHost(
      session,
      limits,
      {
        ...(sessionOptions.cwd !== undefined ? { cwd: sessionOptions.cwd } : {}),
        ...(sessionOptions.model !== undefined ? { model: sessionOptions.model } : {}),
      },
      retire,
    );
    hosts.set(created.id, created);
    log(`session ${created.id} created (${provider})`);
    return created;
  };

  const sendFrame = (conn: ClientConn, frame: unknown): void => {
    if (conn.socket.readyState === WebSocket.OPEN) conn.socket.send(JSON.stringify(frame));
  };

  /**
   * Attach synchronously: subscriber registration, snapshot, and replay are
   * computed with no awaits in between, so the event stream has no seams.
   * Frames (replay and live alike) are held until the request's own reply is
   * on the wire — the subscriber buffers until the afterReply flush runs, so
   * a client never sees a session event before the response that attached it.
   */
  const attachConn = (
    conn: ClientConn,
    target: SessionHost,
    afterReply: Array<() => void>,
    afterSeq?: number,
  ): { snapshot: OpResult<"session.attach">["snapshot"]; replay: "cursor" | "snapshot" } => {
    const existing = conn.subscriptions.get(target.id);
    if (existing) target.detach(existing);
    let ready = false;
    const held: unknown[] = [];
    const subscriber: EventSubscriber = (frame) => {
      if (ready) sendFrame(conn, frame);
      else held.push(frame);
    };
    const { snapshot, replay, frames } = target.attach(subscriber, afterSeq);
    held.push(...frames); // Replay first; nothing live can precede this line.
    conn.subscriptions.set(target.id, subscriber);
    afterReply.push(() => {
      ready = true;
      for (const frame of held.splice(0)) sendFrame(conn, frame);
    });
    return { snapshot, replay };
  };

  /** Same attach contract as sessions, for workflow hosts. */
  const attachWorkflowConn = (
    conn: ClientConn,
    target: WorkflowHost,
    afterReply: Array<() => void>,
    afterSeq?: number,
  ): { snapshot: WorkflowSnapshot; replay: "cursor" | "snapshot" } => {
    const existing = conn.workflowSubscriptions.get(target.id);
    if (existing) target.detach(existing);
    let ready = false;
    const held: unknown[] = [];
    const subscriber: WorkflowSubscriber = (frame) => {
      if (ready) sendFrame(conn, frame);
      else held.push(frame);
    };
    const { snapshot, replay, frames } = target.attach(subscriber, afterSeq);
    held.push(...frames);
    conn.workflowSubscriptions.set(target.id, subscriber);
    afterReply.push(() => {
      ready = true;
      for (const frame of held.splice(0)) sendFrame(conn, frame);
    });
    return { snapshot, replay };
  };

  const handlers: {
    [O in OpName]: (
      conn: ClientConn,
      params: OpParams<O>,
      afterReply: Array<() => void>,
    ) => Promise<OpResult<O>> | OpResult<O>;
  } = {
    ping: () => ({}),
    detect: async (_conn, params) => ({
      statuses: await detectProviders(params?.providers),
    }),
    "session.create": async (conn, params, afterReply) => {
      if (typeof params?.provider !== "string") {
        throw new OpError("BAD_REQUEST", "session.create requires a provider");
      }
      const created = await hostSession(params.provider, params.options);
      return attachConn(conn, created, afterReply).snapshot;
    },
    "session.resume": async (conn, params, afterReply) => {
      if (typeof params?.provider !== "string" || typeof params?.nativeSessionId !== "string") {
        throw new OpError("BAD_REQUEST", "session.resume requires provider and nativeSessionId");
      }
      const resumed = await hostSession(params.provider, params.options, params.nativeSessionId);
      return attachConn(conn, resumed, afterReply).snapshot;
    },
    "session.attach": (conn, params, afterReply) =>
      attachConn(conn, getHost(params?.sessionId), afterReply, params?.afterSeq),
    "session.detach": (conn, params) => {
      const target = getHost(params?.sessionId);
      const subscriber = conn.subscriptions.get(target.id);
      if (subscriber) {
        target.detach(subscriber);
        conn.subscriptions.delete(target.id);
      }
      return {};
    },
    "session.list": () => ({ sessions: [...hosts.values()].map((entry) => entry.info()) }),
    "session.close": async (_conn, params) => {
      await getHost(params?.sessionId).session.close();
      return {};
    },
    prompt: (_conn, params) => {
      if (typeof params?.turnId !== "string" || params.input === undefined) {
        throw new OpError("BAD_REQUEST", "prompt requires turnId and input");
      }
      return getHost(params.sessionId).prompt(params.turnId, params.input, params.options);
    },
    cancelQueued: (_conn, params) => {
      if (typeof params?.turnId !== "string") {
        throw new OpError("BAD_REQUEST", "cancelQueued requires turnId");
      }
      return { canceled: getHost(params.sessionId).session.cancelQueued(params.turnId) };
    },
    interrupt: async (_conn, params) => {
      await getHost(params?.sessionId).session.interrupt();
      return {};
    },
    respond: async (_conn, params) => {
      if (typeof params?.requestId !== "string" || params.response === undefined) {
        throw new OpError("BAD_REQUEST", "respond requires requestId and response");
      }
      await getHost(params.sessionId).respond(params.requestId, params.response);
      return {};
    },
    setModel: async (_conn, params) => {
      if (typeof params?.model !== "string") {
        throw new OpError("BAD_REQUEST", "setModel requires model");
      }
      await getHost(params.sessionId).session.setModel(params.model);
      return {};
    },
    listModels: (_conn, params) => getHost(params?.sessionId).session.listModels(),
    upload: async (_conn, params) => {
      if (typeof params?.name !== "string" || typeof params?.data !== "string") {
        throw new OpError("BAD_REQUEST", "upload requires name and data");
      }
      const bytes = Buffer.from(params.data, "base64");
      const cap = options.maxUploadBytes ?? 25 * 1024 * 1024;
      if (bytes.byteLength === 0) throw new OpError("BAD_REQUEST", "upload is empty");
      if (bytes.byteLength > cap) {
        throw new OpError("BAD_REQUEST", `upload exceeds ${Math.floor(cap / 1024 / 1024)} MiB`);
      }
      const dir = join(tmpdir(), "klein-uploads");
      await mkdir(dir, { recursive: true });
      // Basename plus a strict character set: uploads never traverse or collide.
      const safe = basename(params.name).replace(/[^\w.\- ]/g, "_").slice(-80) || "attachment";
      const path = join(dir, `${randomUUID().slice(0, 8)}-${safe}`);
      await writeFile(path, bytes);
      log(`upload ${safe} (${bytes.byteLength} bytes) -> ${path}`);
      return { path };
    },
    "projects.list": () => {
      const seen = new Set<string>();
      const projects = (options.projects?.() ?? []).filter((entry) => {
        if (seen.has(entry.path)) return false;
        seen.add(entry.path);
        return true;
      });
      return { projects };
    },
    setPermissionMode: async (_conn, params) => {
      if (typeof params?.mode !== "string") {
        throw new OpError("BAD_REQUEST", "setPermissionMode requires mode");
      }
      await getHost(params.sessionId).session.setPermissionMode(params.mode as PermissionMode);
      return {};
    },
    "workflow.run": (conn, params, afterReply) => {
      if (typeof params?.workflowId !== "string" || params.definition === undefined) {
        throw new OpError("BAD_REQUEST", "workflow.run requires workflowId and definition");
      }
      const existing = workflowHosts.get(params.workflowId);
      if (existing) return attachWorkflowConn(conn, existing, afterReply).snapshot; // idempotent re-send
      try {
        validateDefinition(params.definition.steps);
      } catch (error) {
        throw new OpError(
          "BAD_REQUEST",
          error instanceof Error ? error.message : String(error),
        );
      }
      const created = new WorkflowHost(
        params.workflowId,
        params.definition,
        params.options,
        limits,
        retireWorkflow,
      );
      workflowHosts.set(created.id, created);
      log(`workflow ${created.id} started (${created.name})`);
      return attachWorkflowConn(conn, created, afterReply).snapshot;
    },
    "workflow.attach": (conn, params, afterReply) =>
      attachWorkflowConn(conn, getWorkflowHost(params?.workflowId), afterReply, params?.afterSeq),
    "workflow.detach": (conn, params) => {
      const target = getWorkflowHost(params?.workflowId);
      const subscriber = conn.workflowSubscriptions.get(target.id);
      if (subscriber) {
        target.detach(subscriber);
        conn.workflowSubscriptions.delete(target.id);
      }
      return {};
    },
    "workflow.cancel": (_conn, params) => {
      getWorkflowHost(params?.workflowId).cancel();
      return {};
    },
    "workflow.list": () => ({
      workflows: [...workflowHosts.values()].map((entry) => entry.snapshot()),
    }),
  };

  const dispatch = async (conn: ClientConn, raw: string): Promise<void> => {
    let frame: RequestFrame;
    try {
      frame = JSON.parse(raw) as RequestFrame;
    } catch {
      return; // Not JSON; nothing to reply to.
    }
    if (frame?.t !== "req" || typeof frame.id !== "number") return;

    let response: ResponseFrame;
    const afterReply: Array<() => void> = [];
    const handler = handlers[frame.op];
    if (!handler) {
      response = {
        t: "res",
        id: frame.id,
        ok: false,
        error: { code: "BAD_REQUEST", message: `unknown op "${String(frame.op)}"` },
      };
    } else {
      try {
        // Params shape is trusted per-op past the guards above; the values
        // came from JSON so they can't be anything exotic.
        const result = await handler(conn, frame.params as never, afterReply);
        response = { t: "res", id: frame.id, ok: true, result };
      } catch (error) {
        response = { t: "res", id: frame.id, ok: false, error: toWireError(error) };
      }
    }
    if (conn.socket.readyState === WebSocket.OPEN) conn.socket.send(JSON.stringify(response));
    // Release frames held by attach subscriptions only after the reply is on
    // the wire, so events for a session/workflow never precede the response
    // that attached it.
    for (const flush of afterReply) flush();
  };

  const httpServer: HttpServer = createHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "klein-kit-server", protocol: PROTOCOL_VERSION }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== WS_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const authorized = checkToken(req, url, token);
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!authorized) {
        // Complete the upgrade first so the client can observe a
        // deterministic close code instead of an opaque handshake failure.
        ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (socket: WebSocket) => {
    const conn: ClientConn = {
      socket,
      alive: true,
      subscriptions: new Map(),
      workflowSubscriptions: new Map(),
    };
    conns.add(conn);
    const hello: HelloFrame = { t: "hello", protocol: PROTOCOL_VERSION, version: SERVER_VERSION };
    socket.send(JSON.stringify(hello));

    socket.on("pong", () => {
      conn.alive = true;
    });
    socket.on("message", (data) => {
      void dispatch(conn, typeof data === "string" ? data : data.toString("utf8"));
    });
    socket.on("close", () => {
      for (const [hostId, subscriber] of conn.subscriptions) {
        hosts.get(hostId)?.detach(subscriber);
      }
      for (const [workflowId, subscriber] of conn.workflowSubscriptions) {
        workflowHosts.get(workflowId)?.detach(subscriber);
      }
      conns.delete(conn);
    });
    socket.on("error", () => undefined);
  });

  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          for (const conn of conns) {
            if (!conn.alive) {
              conn.socket.terminate();
              continue;
            }
            conn.alive = false;
            conn.socket.ping();
          }
        }, heartbeatMs)
      : undefined;
  heartbeat?.unref?.();

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port ?? DEFAULT_PORT, host, () => resolve());
  });

  const address = httpServer.address();
  const port = typeof address === "object" && address !== null ? address.port : (options.port ?? DEFAULT_PORT);
  const url = `ws://${formatHost(host)}:${port}${WS_PATH}`;
  log(`klein-kit server listening on ${url}`);

  return {
    url,
    port,
    token,
    sessions: () => [...hosts.values()].map((entry) => entry.info()),
    workflows: () => [...workflowHosts.values()].map((entry) => entry.snapshot()),
    close: async (closeOptions?: { closeSessions?: boolean }) => {
      if (heartbeat) clearInterval(heartbeat);
      for (const conn of conns) conn.socket.close(1001, "server shutting down");
      wss.close();
      for (const entry of workflowHosts.values()) entry.cancel();
      if (closeOptions?.closeSessions !== false) {
        await Promise.all(
          [...hosts.values()].map((entry) => entry.session.close().catch(() => undefined)),
        );
      }
      for (const entry of hosts.values()) entry.dispose();
      hosts.clear();
      for (const entry of workflowHosts.values()) entry.dispose();
      workflowHosts.clear();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function formatHost(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

function checkToken(req: IncomingMessage, url: URL, expected: string): boolean {
  const header = req.headers.authorization;
  const bearer = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
  const presented = url.searchParams.get("token") ?? bearer;
  if (presented === null || presented === undefined) return false;
  // Hash both sides so timingSafeEqual sees equal lengths.
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
