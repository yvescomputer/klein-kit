import { useCallback, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  FolderOpen,
  Loader2,
  MessageSquare,
  Plus,
  Server,
} from "lucide-react";
import type { ProviderId, ProviderStatus } from "@klein-kit/core";
import { LOCAL_CONNECTION_ID } from "../shared/ipc.js";
import type { ChatSummary, ConnectionInfo, Project } from "../shared/ipc.js";
import { BrandIcon, PROVIDER_BRANDS } from "./brand-icons.js";
import { useDismiss } from "./hooks.js";
import { PROVIDER_LABELS, relativeTime, shortenPath } from "./state.js";

export function StartPage({
  projectId,
  connectionId,
  projects,
  connections,
  chats,
  providers,
  homeDir,
  starting,
  error,
  onPickProject,
  onAddProject,
  onPickConnection,
  onManageServers,
  onStart,
  onResume,
}: {
  projectId: string;
  connectionId: string;
  projects: Project[];
  connections: ConnectionInfo[];
  chats: ChatSummary[];
  providers: ProviderStatus[] | null;
  homeDir: string;
  starting: ProviderId | null;
  error: string | undefined;
  onPickProject: (projectId: string) => void;
  onAddProject: () => void;
  onPickConnection: (connectionId: string) => void;
  onManageServers: () => void;
  onStart: (provider: ProviderId) => void;
  onResume: (chat: ChatSummary) => void;
}) {
  const project = projects.find((entry) => entry.id === projectId);
  const connection = connections.find((entry) => entry.id === connectionId);
  const recent = chats
    .filter((chat) => chat.projectId === projectId && chat.connectionId === connectionId)
    .slice(0, 6);

  return (
    <div className="start">
      <div className="start-inner">
        <h1 className="start-title">New chat</h1>
        <div className="start-selects">
          <Select
            icon={<FolderOpen size={13} />}
            label={project?.name ?? "Choose a project"}
            sub={project ? shortenPath(project.path, homeDir) : undefined}
            options={projects.map((entry) => ({
              id: entry.id,
              label: entry.name,
              sub: shortenPath(entry.path, homeDir),
              color: entry.color,
            }))}
            selectedId={projectId}
            footer={{ label: "Open folder…", icon: <Plus size={13} />, onSelect: onAddProject }}
            onSelect={onPickProject}
          />
          <Select
            icon={
              connection?.kind === "remote" ? <Server size={13} /> : <span className="conn-dot" />
            }
            label={connection?.label ?? "This computer"}
            sub={connection?.kind === "remote" ? statusLabel(connection) : undefined}
            options={connections.map((entry) => ({
              id: entry.id,
              label: entry.label,
              sub: entry.kind === "local" ? "runs agents here" : statusLabel(entry),
              status: entry.status,
            }))}
            selectedId={connectionId}
            footer={{
              label: "Manage servers…",
              icon: <Server size={13} />,
              onSelect: onManageServers,
            }}
            onSelect={onPickConnection}
          />
        </div>

        <div className="start-section">
          <div className="start-label">Pick an agent</div>
          <div className="provider-grid">
            {providers === null ? (
              <div className="start-status">
                <Loader2 className="spin" size={13} /> Looking for installed agents…
              </div>
            ) : providers.length === 0 ? (
              <div className="start-status">No agents reachable on this connection.</div>
            ) : (
              providers.map((status) => {
                const ready = status.installed && status.authenticated !== false;
                return (
                  <button
                    className="provider-card"
                    data-ready={ready ? "true" : "false"}
                    disabled={!status.installed || starting !== null || project === undefined}
                    key={status.provider}
                    onClick={() => onStart(status.provider)}
                  >
                    <span className="provider-card-name">
                      <BrandIcon brand={PROVIDER_BRANDS[status.provider]} size={15} />
                      {PROVIDER_LABELS[status.provider]}
                      {starting === status.provider && <Loader2 className="spin" size={12} />}
                    </span>
                    <span className="provider-card-meta">
                      {!status.installed
                        ? "not installed"
                        : status.authenticated === false
                          ? "not signed in"
                          : (status.version ?? "ready")}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {recent.length > 0 && (
          <div className="start-section">
            <div className="start-label">Recent in {project?.name ?? "this project"}</div>
            <div className="start-recent">
              {recent.map((chat) => (
                <button className="recent-row" key={chat.id} onClick={() => onResume(chat)}>
                  <MessageSquare size={13} />
                  <span className="recent-title">{chat.title}</span>
                  <span className="recent-meta">
                    {PROVIDER_LABELS[chat.provider]} · {relativeTime(chat.updatedAt)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {error !== undefined && (
          <div className="start-error">
            <AlertCircle size={13} /> {error}
          </div>
        )}
      </div>
    </div>
  );
}

function statusLabel(connection: ConnectionInfo): string {
  if (connection.id === LOCAL_CONNECTION_ID) return "runs agents here";
  switch (connection.status) {
    case "connected":
      return connection.url ?? "connected";
    case "connecting":
      return "connecting…";
    case "reconnecting":
      return "reconnecting…";
    case "blocked":
      return connection.error ?? "token rejected";
    default:
      return connection.error ?? "offline";
  }
}

interface SelectOption {
  id: string;
  label: string;
  sub?: string;
  color?: string;
  status?: string;
}

function Select({
  icon,
  label,
  sub,
  options,
  selectedId,
  footer,
  onSelect,
}: {
  icon: React.ReactNode;
  label: string;
  sub?: string | undefined;
  options: SelectOption[];
  selectedId: string;
  footer?: { label: string; icon: React.ReactNode; onSelect: () => void };
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useDismiss(open, wrapRef, useCallback(() => setOpen(false), []));

  return (
    <div className="select-wrap" ref={wrapRef}>
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        className="select-trigger"
        onClick={() => setOpen((current) => !current)}
      >
        {icon}
        <span className="select-label">{label}</span>
        {sub !== undefined && <span className="select-sub">{sub}</span>}
        <ChevronDown className="select-caret" size={12} />
      </button>
      {open && (
        <div className="select-menu" role="listbox">
          {options.map((option) => (
            <button
              aria-selected={option.id === selectedId}
              className="select-option"
              key={option.id}
              role="option"
              onClick={() => {
                setOpen(false);
                onSelect(option.id);
              }}
            >
              {option.color !== undefined && (
                <span
                  className="select-swatch"
                  style={{ background: `var(--p-${option.color})` }}
                />
              )}
              {option.status !== undefined && (
                <span className="conn-dot" data-status={option.status} />
              )}
              <span className="select-option-text">
                <span className="select-option-label">{option.label}</span>
                {option.sub !== undefined && (
                  <span className="select-option-sub">{option.sub}</span>
                )}
              </span>
              {option.id === selectedId && <Check size={13} strokeWidth={2.5} />}
            </button>
          ))}
          {footer && (
            <button
              className="select-option select-footer"
              onClick={() => {
                setOpen(false);
                footer.onSelect();
              }}
            >
              {footer.icon}
              <span className="select-option-label">{footer.label}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
