import { useState } from "react";
import { Loader2, Plus, RefreshCw, Server, Trash2, X } from "lucide-react";
import { LOCAL_CONNECTION_ID } from "../shared/ipc.js";
import type { AddServerRequest, ConnectionInfo } from "../shared/ipc.js";

const STATUS_TEXT: Record<ConnectionInfo["status"], string> = {
  connected: "connected",
  connecting: "connecting…",
  reconnecting: "reconnecting…",
  blocked: "token rejected",
  closed: "offline",
};

/**
 * Manage @klein-kit/server connections. Sessions started on one keep running
 * there when this app quits, and reattach when it comes back.
 */
export function ServersDialog({
  connections,
  onAdd,
  onRemove,
  onReconnect,
  onClose,
}: {
  connections: ConnectionInfo[];
  onAdd: (request: AddServerRequest) => Promise<void>;
  onRemove: (id: string) => void;
  onReconnect: (id: string) => void;
  onClose: () => void;
}) {
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("ws://127.0.0.1:12199");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!url.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd({ label: label.trim() || url.trim(), url: url.trim(), token: token.trim() });
      setLabel("");
      setToken("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onPointerDown={onClose}>
      <div
        className="dialog"
        onPointerDown={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="dialog-head">
          <Server size={15} />
          <span className="dialog-title">Connections</span>
          <button aria-label="Close" className="icon-button" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="dialog-list">
          {connections.map((connection) => (
            <div className="server-row" key={connection.id}>
              <span className="conn-dot" data-status={connection.status} />
              <span className="server-text">
                <span className="server-label">{connection.label}</span>
                <span className="server-meta">
                  {connection.kind === "local"
                    ? "agents run in this app"
                    : `${connection.url ?? ""} · ${connection.error ?? STATUS_TEXT[connection.status]}`}
                </span>
              </span>
              {connection.kind === "remote" && (
                <>
                  <button
                    aria-label="Reconnect"
                    className="icon-button"
                    onClick={() => onReconnect(connection.id)}
                    title="Reconnect"
                  >
                    <RefreshCw size={13} />
                  </button>
                  <button
                    aria-label="Remove server"
                    className="icon-button"
                    onClick={() => onRemove(connection.id)}
                    title="Remove"
                  >
                    <Trash2 size={13} />
                  </button>
                </>
              )}
              {connection.id === LOCAL_CONNECTION_ID && <span className="server-badge">local</span>}
            </div>
          ))}
        </div>

        <div className="dialog-form">
          <div className="field-row">
            <input
              className="field"
              placeholder="Name (optional)"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
            <input
              className="field"
              placeholder="ws://host:12199"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
          </div>
          <input
            className="field"
            placeholder="Token"
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
            }}
          />
          {error !== null && <div className="dialog-error">{error}</div>}
          <div className="dialog-actions">
            <span className="dialog-hint">
              Start one with <code>pnpm cli -- serve</code>
            </span>
            <button className="primary-button" disabled={busy} onClick={() => void submit()}>
              {busy ? <Loader2 className="spin" size={13} /> : <Plus size={13} />} Add server
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
