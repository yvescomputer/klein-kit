import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { localConnector } from "./connector.js";
import type { SessionConnector } from "./connector.js";
import type {
  AgentSession,
  PermissionRequest,
  PermissionResponse,
  ProviderId,
  SessionOptions,
  TurnOptions,
  UserInput,
} from "@klein-kit/core";
import { SessionStore, describe } from "./store.js";
import type { SessionSnapshot } from "./store.js";

export interface UseAgentSessionOptions extends Omit<SessionOptions, "onPermissionRequest"> {
  provider: ProviderId;
  /** Resume a persisted session instead of starting a new one. */
  resume?: string;
  /**
   * Decide approvals in code. Omit to surface requests in `permissions` and
   * answer them with `respond()` — the usual choice for a UI.
   */
  onPermissionRequest?: SessionOptions["onPermissionRequest"];
  /** Defer session creation (e.g. until the user picks a provider). */
  enabled?: boolean;
  /**
   * Where the session runs: omit for this process (@klein-kit/core), or pass
   * a `KleinClient` from @klein-kit/client to run it on a remote
   * @klein-kit/server. Must be referentially stable — changing it restarts
   * the session.
   */
  connector?: SessionConnector;
}

export interface UseAgentSessionResult extends SessionSnapshot {
  /** The live session, once ready. */
  session: AgentSession | undefined;
  ready: boolean;
  /** Send a prompt. Safe while streaming — the turn is queued. */
  send: (input: UserInput, options?: TurnOptions) => string | undefined;
  /** Answer a pending approval request. */
  respond: (requestId: string, response: PermissionResponse) => void;
  /** Interrupt the running turn. */
  interrupt: () => void;
  /** Drop a queued turn before it starts. */
  cancelQueued: (turnId: string) => void;
  /** Clear the transcript without touching the underlying session. */
  clear: () => void;
}

/**
 * Drive one local coding-agent session from React.
 *
 * ```tsx
 * const agent = useAgentSession({ provider: "codex", permissionMode: "ask" });
 *
 * return <>
 *   {agent.messages.map((m) => <Bubble key={m.id} {...m} />)}
 *   {agent.permissions.map((p) => (
 *     <Approve key={p.id} request={p}
 *       onAllow={() => agent.respond(p.id, { behavior: "allow" })} />
 *   ))}
 *   <Composer onSend={agent.send} busy={agent.status === "streaming"} />
 * </>;
 * ```
 *
 * The session is created on mount and closed on unmount. Changing `provider`
 * or `resume` starts a new session; other option changes apply to later turns
 * only, matching how the underlying CLIs work.
 */
export function useAgentSession(options: UseAgentSessionOptions): UseAgentSessionResult {
  const {
    provider,
    resume,
    enabled = true,
    onPermissionRequest,
    connector = localConnector,
    ...sessionOptions
  } = options;

  const store = useMemo(() => new SessionStore(), []);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // The live session is state (so arrival re-renders) mirrored into a ref (so
  // the callbacks below stay stable and never fire at a stale session).
  const [session, setSession] = useState<AgentSession | undefined>(undefined);
  const sessionRef = useRef<AgentSession | undefined>(undefined);

  // Options are read at turn time, so re-renders never restart the session.
  const latest = useRef({ sessionOptions, onPermissionRequest });
  latest.current = { sessionOptions, onPermissionRequest };

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    store.reset();

    const create = resume
      ? connector.resumeSession({
          provider,
          sessionId: resume,
          ...latest.current.sessionOptions,
          onPermissionRequest: handler,
        })
      : connector.createAgent({
          provider,
          ...latest.current.sessionOptions,
          onPermissionRequest: handler,
        });

    void create.then(
      (session) => {
        if (disposed) {
          void session.close();
          return;
        }
        sessionRef.current = session;
        setSession(session);
        store.attach(session);
      },
      (error: unknown) => {
        if (!disposed) store.setError(describe(error));
      },
    );

    return () => {
      disposed = true;
      store.detach();
      const active = sessionRef.current;
      sessionRef.current = undefined;
      setSession(undefined);
      void active?.close().catch(() => {});
    };

    /**
     * A user-supplied handler decides; otherwise the request stays pending in
     * `permissions` and the promise resolves when the UI calls `respond()`.
     */
    function handler(request: PermissionRequest): Promise<PermissionResponse> {
      const decide = latest.current.onPermissionRequest;
      if (decide) return Promise.resolve(decide(request));
      return new Promise<PermissionResponse>((resolve) => {
        pending.set(request.id, resolve);
      });
    }
  }, [provider, resume, enabled, store, connector]);

  const pending = useMemo(() => new Map<string, (response: PermissionResponse) => void>(), []);

  const send = useCallback(
    (input: UserInput, turnOptions?: TurnOptions) => {
      const session = sessionRef.current;
      if (!session) return undefined;
      const turn = session.prompt(input, turnOptions);
      const queued = session.queuedTurns.some((q) => q.turnId === turn.turnId);
      store.addUserMessage(turn.turnId, typeof input === "string" ? input : "(structured input)", queued);
      // Failures surface as turn.failed on the stream; nothing to do here.
      void Promise.resolve(turn).catch(() => {});
      return turn.turnId;
    },
    [store],
  );

  const respond = useCallback(
    (requestId: string, response: PermissionResponse) => {
      const resolve = pending.get(requestId);
      if (resolve) {
        pending.delete(requestId);
        resolve(response);
        return;
      }
      void sessionRef.current?.respond(requestId, response).catch(() => {});
    },
    [pending],
  );

  const interrupt = useCallback(() => {
    void sessionRef.current?.interrupt().catch(() => {});
  }, []);

  const cancelQueued = useCallback((turnId: string) => {
    sessionRef.current?.cancelQueued(turnId);
  }, []);

  const clear = useCallback(() => store.reset(), [store]);

  return {
    ...snapshot,
    session,
    ready: session !== undefined,
    send,
    respond,
    interrupt,
    cancelQueued,
    clear,
  };
}
