import { useCallback, useEffect, useRef, useState } from "react";
import { Folder, History, Loader2, Plus, Trash2 } from "lucide-react";
import type { PermissionMode, ProviderId, ProviderStatus } from "@klein-kit/core";
import type { HistoryEntry, TranscriptMessage } from "../shared/ipc.js";
import { applyEvent, nextId, type TimelineItem } from "./timeline.js";
import { fixtureItems } from "./fixture.js";
import { Composer } from "./composer.js";
import { Markdown, Notice, Permission, Plan, Reasoning, Subagent, ToolCall } from "./items.js";

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  cursor: "Cursor",
  pi: "Pi",
};

interface ActiveSession {
  sessionId: string;
  provider: ProviderId;
  cwd: string;
  historyId: string;
  modelChangeSupported: boolean;
}

function seedTimeline(transcript: TranscriptMessage[]): TimelineItem[] {
  return transcript.map((message) =>
    message.role === "user"
      ? { kind: "user", id: nextId(), text: message.text }
      : { kind: "assistant", id: nextId(), text: message.text, streaming: false },
  );
}

function shortenPath(path: string, homeDir: string): string {
  return homeDir && path.startsWith(homeDir) ? `~${path.slice(homeDir.length)}` : path;
}

function relativeTime(timestamp: number): string {
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function App() {
  const [providers, setProviders] = useState<ProviderStatus[] | null>(null);
  const [homeDir, setHomeDir] = useState("");
  const [cwd, setCwd] = useState("");
  const [session, setSession] = useState<ActiveSession | null>(null);
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState<ProviderId | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [mode, setMode] = useState<PermissionMode>("ask");
  // null = provider default, until a model.changed event names the real one.
  const [model, setModel] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);

  const sessionRef = useRef<ActiveSession | null>(null);
  sessionRef.current = session;
  const modeRef = useRef<PermissionMode>(mode);
  modeRef.current = mode;
  const modelRef = useRef<string | null>(model);
  modelRef.current = model;
  // Resolved model per session id. session.started often arrives before
  // startSession() resolves, so start() reads the map to catch up.
  const modelBySession = useRef(new Map<string, string>());
  const threadRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("fixture")) {
      setSession({
        sessionId: "fixture",
        provider: "claude",
        cwd: "~/Dev/demo",
        historyId: "fixture",
        modelChangeSupported: true,
      });
      setItems(fixtureItems());
      setRunning(true);
    }
    void window.klein.appInfo().then((info) => {
      setHomeDir(info.homeDir);
      setCwd((current) => current || info.homeDir);
    });
    void window.klein.detectProviders().then(setProviders);
  }, []);

  useEffect(() => {
    return window.klein.onEvent(({ sessionId, event }) => {
      if (
        (event.type === "session.started" || event.type === "model.changed") &&
        event.model !== undefined
      ) {
        modelBySession.current.set(sessionId, event.model);
      }
      if (sessionRef.current?.sessionId !== sessionId) return;
      setItems((current) => applyEvent(current, event));
      if (event.type === "session.started" || event.type === "model.changed") {
        setModel(modelBySession.current.get(sessionId) ?? null);
      }
      if (event.type === "turn.started") setRunning(true);
      if (
        event.type === "turn.completed" ||
        event.type === "turn.failed" ||
        event.type === "session.ended" ||
        event.type === "session.error"
      ) {
        setRunning(false);
      }
    });
  }, []);

  useEffect(() => {
    const thread = threadRef.current;
    if (thread && pinnedToBottom.current) thread.scrollTop = thread.scrollHeight;
  }, [items]);

  const start = useCallback(
    async (provider: ProviderId, historyId?: string) => {
      setStarting(provider);
      setStartError(null);
      try {
        if (sessionRef.current) {
          modelBySession.current.delete(sessionRef.current.sessionId);
          void window.klein.closeSession(sessionRef.current.sessionId);
        }
        const request = historyId !== undefined ? { provider, cwd, historyId } : { provider, cwd };
        const result = await window.klein.startSession(request);
        setItems(seedTimeline(result.transcript));
        setRunning(false);
        setMode("ask");
        setModel(modelBySession.current.get(result.sessionId) ?? null);
        const next: ActiveSession = {
          sessionId: result.sessionId,
          provider: result.provider,
          cwd: result.cwd,
          historyId: result.historyId,
          modelChangeSupported: result.modelChangeSupported,
        };
        setSession(next);
        // Update the ref now: events for the new session can arrive before
        // the re-render that would otherwise refresh it.
        sessionRef.current = next;
        pinnedToBottom.current = true;
      } catch (error) {
        setSession(null);
        setStartError(error instanceof Error ? error.message : String(error));
      } finally {
        setStarting(null);
      }
    },
    [cwd],
  );

  const newChat = useCallback(() => {
    setHistoryOpen(false);
    const current = sessionRef.current;
    if (current) {
      void window.klein.closeSession(current.sessionId);
      setSession(null);
      setItems([]);
      setRunning(false);
    }
  }, []);

  const openHistory = useCallback(async () => {
    setHistoryEntries(await window.klein.listHistory());
    setHistoryOpen(true);
  }, []);

  const send = useCallback((text: string) => {
    const current = sessionRef.current;
    if (!current) return;
    setItems((existing) => [...existing, { kind: "user", id: nextId(), text }]);
    setRunning(true);
    pinnedToBottom.current = true;
    void window.klein.prompt(current.sessionId, text).catch((error: unknown) => {
      setRunning(false);
      setItems((existing) => [
        ...existing,
        {
          kind: "notice",
          id: nextId(),
          level: "error",
          message: error instanceof Error ? error.message : String(error),
        },
      ]);
    });
  }, []);

  const respondPermission = useCallback((requestId: string, allow: boolean) => {
    const current = sessionRef.current;
    if (!current) return;
    void window.klein.respondPermission(current.sessionId, requestId, {
      behavior: allow ? "allow" : "deny",
    });
    setItems((existing) =>
      existing.map((item) =>
        item.kind === "permission" && item.request.id === requestId
          ? { ...item, resolved: allow ? "allow" : "deny" }
          : item,
      ),
    );
  }, []);

  const changeMode = useCallback((next: PermissionMode) => {
    const current = sessionRef.current;
    if (!current) {
      setMode(next);
      return;
    }
    const previous = modeRef.current;
    setMode(next);
    void window.klein.setPermissionMode(current.sessionId, next).catch((error: unknown) => {
      setMode(previous);
      setItems((existing) => [
        ...existing,
        {
          kind: "notice",
          id: nextId(),
          level: "warning",
          message: error instanceof Error ? error.message : String(error),
        },
      ]);
    });
  }, []);

  const changeModel = useCallback((next: string) => {
    const current = sessionRef.current;
    if (!current) return;
    const previous = modelRef.current;
    setModel(next);
    void window.klein.setModel(current.sessionId, next).catch((error: unknown) => {
      // A newer selection or a different session supersedes this failure.
      if (sessionRef.current?.sessionId !== current.sessionId || modelRef.current !== next) return;
      setModel(previous);
      setItems((existing) => [
        ...existing,
        {
          kind: "notice",
          id: nextId(),
          level: "warning",
          message: error instanceof Error ? error.message : String(error),
        },
      ]);
    });
  }, []);

  const pickFolder = useCallback(async () => {
    const picked = await window.klein.pickFolder();
    if (picked) setCwd(picked);
  }, []);

  return (
    <div className="app">
      <header className="header">
        {session && (
          <>
            <span className="header-title">{PROVIDER_LABELS[session.provider]}</span>
            <span className="header-sub">{shortenPath(session.cwd, homeDir)}</span>
          </>
        )}
        <div className="header-spacer" />
        <button aria-label="New chat" className="icon-button" title="New chat" onClick={newChat}>
          <Plus size={16} />
        </button>
        <button
          aria-label="Session history"
          className="icon-button"
          title="Session history"
          onClick={() => (historyOpen ? setHistoryOpen(false) : void openHistory())}
        >
          <History size={15} />
        </button>
      </header>

      {session ? (
        <div className="chat">
          <div
            className="thread"
            ref={threadRef}
            onScroll={(event) => {
              const el = event.currentTarget;
              pinnedToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
            }}
          >
            {items.length === 0 ? (
              <div className="thread-empty" style={{ height: "100%" }}>
                Ask {PROVIDER_LABELS[session.provider]} anything
              </div>
            ) : (
              <div className="thread-inner">
                {items.map((item) => {
                  switch (item.kind) {
                    case "user":
                      return <div className="msg-user" key={item.id}>{item.text}</div>;
                    case "assistant":
                      return (
                        <div
                          className={`msg-assistant${item.streaming ? " streaming" : ""}`}
                          key={item.id}
                        >
                          <Markdown text={item.text} />
                        </div>
                      );
                    case "reasoning":
                      return <Reasoning item={item} key={item.id} />;
                    case "tool":
                      return <ToolCall item={item} key={item.id} />;
                    case "subagent":
                      return <Subagent item={item} key={item.id} />;
                    case "plan":
                      return <Plan item={item} key={item.id} />;
                    case "permission":
                      return <Permission item={item} key={item.id} onRespond={respondPermission} />;
                    case "notice":
                      return <Notice item={item} key={item.id} />;
                  }
                })}
              </div>
            )}
          </div>
          <Composer
            mode={mode}
            model={model}
            modelChangeSupported={session.modelChangeSupported}
            provider={session.provider}
            running={running}
            onInterrupt={() => {
              const current = sessionRef.current;
              if (current) void window.klein.interrupt(current.sessionId);
            }}
            onModeChange={changeMode}
            onModelChange={changeModel}
            onSend={send}
          />
        </div>
      ) : (
        <div className="home">
          <div className="home-mark">demo-ui-app</div>
          <div className="home-hint">Pick a coding agent to start a session</div>
          <button className="home-cwd" onClick={() => void pickFolder()}>
            <Folder size={13} />
            <span>{shortenPath(cwd, homeDir) || "…"}</span>
          </button>
          <div className="home-providers">
            {providers === null ? (
              <div className="home-status">
                <Loader2 size={14} className="spin" /> Detecting installed agents…
              </div>
            ) : (
              providers.map((status) => (
                <button
                  className="provider-row"
                  disabled={!status.installed || starting !== null}
                  key={status.provider}
                  onClick={() => void start(status.provider)}
                >
                  <span
                    className="provider-dot"
                    data-ok={status.installed && status.authenticated !== false ? "true" : "false"}
                  />
                  <span className="provider-name">{PROVIDER_LABELS[status.provider]}</span>
                  <span className="provider-meta">
                    {starting === status.provider ? (
                      <Loader2 size={12} className="spin" />
                    ) : !status.installed ? (
                      "not installed"
                    ) : status.authenticated === false ? (
                      "not signed in"
                    ) : (
                      status.version ?? "installed"
                    )}
                  </span>
                </button>
              ))
            )}
          </div>
          {startError && <div className="home-status">{startError}</div>}
        </div>
      )}

      {historyOpen && (
        <>
          <div className="popover-backdrop" onClick={() => setHistoryOpen(false)} />
          <div className="history-pop">
            {historyEntries.length === 0 ? (
              <div className="history-empty">No previous conversations</div>
            ) : (
              historyEntries.map((entry) => (
                <div className="history-row" key={entry.id}>
                  <button
                    className="history-main"
                    style={{ all: "unset", cursor: "pointer", flex: 1, minWidth: 0 }}
                    onClick={() => {
                      setHistoryOpen(false);
                      void start(entry.provider, entry.id);
                    }}
                  >
                    <div className="history-title">{entry.title}</div>
                    <div className="history-meta">
                      {PROVIDER_LABELS[entry.provider]} · {relativeTime(entry.updatedAt)}
                    </div>
                  </button>
                  <button
                    aria-label="Delete conversation"
                    className="history-delete"
                    onClick={() => {
                      void window.klein.deleteHistory(entry.id);
                      setHistoryEntries((entries) =>
                        entries.filter((existing) => existing.id !== entry.id),
                      );
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </div>
  );
}
