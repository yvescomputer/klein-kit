import WebSocket from "ws";
import { createAgent, detectProviders, resumeSession } from "@klein-kit/core";
import type {
  AgentSession,
  CreateAgentOptions,
  ProviderStatus,
  ResumeSessionOptions,
} from "@klein-kit/core";
import { connect } from "@klein-kit/client";
import type { KleinClient, WebSocketLike } from "@klein-kit/client";
import { LOCAL_CONNECTION_ID } from "../shared/ipc.js";
import type { ConnectionInfo, ConnectionStatus } from "../shared/ipc.js";
import type { ServerRecord, WorkspaceStore } from "./store.js";

/**
 * Where a session runs. The local connection uses @klein-kit/core directly;
 * remote ones drive a @klein-kit/server through @klein-kit/client, which hands
 * back objects implementing the same AgentSession interface — so everything
 * downstream of here is transport-blind.
 */
export interface Connection {
  readonly info: ConnectionInfo;
  detect(): Promise<ProviderStatus[]>;
  createAgent(options: CreateAgentOptions): Promise<AgentSession>;
  resumeSession(options: ResumeSessionOptions): Promise<AgentSession>;
  reconnect(): Promise<void>;
  dispose(): Promise<void>;
}

class LocalConnection implements Connection {
  readonly info: ConnectionInfo;

  constructor(label: string) {
    this.info = { id: LOCAL_CONNECTION_ID, kind: "local", label, status: "connected" };
  }

  detect(): Promise<ProviderStatus[]> {
    return detectProviders();
  }

  createAgent(options: CreateAgentOptions): Promise<AgentSession> {
    return createAgent(options);
  }

  resumeSession(options: ResumeSessionOptions): Promise<AgentSession> {
    return resumeSession(options);
  }

  async reconnect(): Promise<void> {
    // Nothing to reconnect to; the agents run in this process.
  }

  async dispose(): Promise<void> {
    // Sessions are closed by the caller.
  }
}

/** Electron's main process is Node 20 — no global WebSocket, so `ws` supplies one. */
const socketFactory = (url: string): WebSocketLike =>
  new WebSocket(url) as unknown as WebSocketLike;

class RemoteConnection implements Connection {
  readonly info: ConnectionInfo;

  #url: string;
  #token: string;
  #client: KleinClient | undefined;
  #connecting: Promise<KleinClient> | undefined;
  #onChange: (info: ConnectionInfo) => void;

  constructor(record: ServerRecord, token: string, onChange: (info: ConnectionInfo) => void) {
    this.#url = record.url;
    this.#token = token;
    this.#onChange = onChange;
    this.info = {
      id: record.id,
      kind: "remote",
      label: record.label,
      url: record.url,
      status: "closed",
    };
  }

  #setStatus(status: ConnectionStatus, error?: string): void {
    this.info.status = status;
    if (error === undefined) delete this.info.error;
    else this.info.error = error;
    this.#onChange({ ...this.info });
  }

  /** Connect on first use; a failed attempt is not cached, so retrying is enough. */
  async #ensure(): Promise<KleinClient> {
    if (this.#client) return this.#client;
    if (this.#connecting) return this.#connecting;
    this.#setStatus("connecting");
    this.#connecting = connect(this.#url, {
      ...(this.#token ? { token: this.#token } : {}),
      webSocket: socketFactory,
    })
      .then((client) => {
        this.#client = client;
        this.#connecting = undefined;
        this.#setStatus(client.state);
        client.onStateChange((state) => {
          this.#setStatus(state, state === "blocked" ? "server rejected the token" : undefined);
          if (state === "closed") this.#client = undefined;
        });
        return client;
      })
      .catch((error: unknown) => {
        this.#connecting = undefined;
        const message = error instanceof Error ? error.message : String(error);
        this.#setStatus("closed", message);
        throw error;
      });
    return this.#connecting;
  }

  async detect(): Promise<ProviderStatus[]> {
    const client = await this.#ensure();
    return client.detect();
  }

  async createAgent(options: CreateAgentOptions): Promise<AgentSession> {
    const client = await this.#ensure();
    return client.createAgent(options);
  }

  async resumeSession(options: ResumeSessionOptions): Promise<AgentSession> {
    const client = await this.#ensure();
    return client.resumeSession(options);
  }

  async reconnect(): Promise<void> {
    await this.dispose();
    await this.#ensure();
  }

  async dispose(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    this.#connecting = undefined;
    await client?.close().catch(() => undefined);
    this.#setStatus("closed");
  }
}

/** Owns the local connection plus one per saved server. */
export class ConnectionRegistry {
  #connections = new Map<string, Connection>();
  #store: WorkspaceStore;
  #onChange: (info: ConnectionInfo) => void;

  constructor(
    store: WorkspaceStore,
    localLabel: string,
    onChange: (info: ConnectionInfo) => void,
  ) {
    this.#store = store;
    this.#onChange = onChange;
    this.#connections.set(LOCAL_CONNECTION_ID, new LocalConnection(localLabel));
    for (const record of store.servers()) this.#adopt(record);
  }

  #adopt(record: ServerRecord): RemoteConnection {
    const connection = new RemoteConnection(
      record,
      this.#store.serverToken(record),
      this.#onChange,
    );
    this.#connections.set(record.id, connection);
    return connection;
  }

  list(): ConnectionInfo[] {
    return [...this.#connections.values()].map((connection) => ({ ...connection.info }));
  }

  /** Falls back to local so a chat saved against a removed server still opens. */
  get(id: string): Connection {
    return this.#connections.get(id) ?? this.#connections.get(LOCAL_CONNECTION_ID)!;
  }

  add(input: { label: string; url: string; token: string }): ConnectionInfo {
    const record = this.#store.addServer(input);
    const connection = this.#adopt(record);
    // Probe immediately: the UI shows the outcome instead of waiting for use.
    void connection.detect().catch(() => undefined);
    return { ...connection.info };
  }

  async remove(id: string): Promise<void> {
    if (id === LOCAL_CONNECTION_ID) return;
    const connection = this.#connections.get(id);
    this.#connections.delete(id);
    this.#store.removeServer(id);
    await connection?.dispose();
  }

  async reconnect(id: string): Promise<void> {
    await this.#connections.get(id)?.reconnect();
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.#connections.values()].map((entry) => entry.dispose()));
  }
}
