import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, PanelLeftClose, Plus, Search, X } from "lucide-react";
import type { ChatSummary, Project } from "../shared/ipc.js";
import { BrandIcon, PROVIDER_BRANDS } from "./brand-icons.js";
import { matchScore, PROVIDER_LABELS, relativeTime, type Tab } from "./state.js";

export interface HistoryMenuTarget {
  chatId: string;
  x: number;
  y: number;
}

interface Row {
  chat: ChatSummary;
  project: Project | undefined;
  /** Set when the chat matched on transcript text rather than (or as well as) its title. */
  snippet?: string;
}

interface Section {
  key: string;
  label: string;
  color?: string;
  rows: Row[];
}

/** Below this a query matches nearly everything, so transcripts aren't scanned. */
const MIN_QUERY = 2;

/**
 * The chat switcher: every stored chat, grouped by project, with a search box
 * that ranks titles as you type and folds in transcript hits from the store.
 */
export function HistorySidebar({
  chats,
  projects,
  tabs,
  activeChatId,
  onOpen,
  onNewTab,
  onClose,
  onRowMenu,
}: {
  chats: ChatSummary[];
  projects: Project[];
  tabs: Tab[];
  activeChatId: string | undefined;
  onOpen: (chat: ChatSummary) => void;
  onNewTab: () => void;
  onClose: () => void;
  onRowMenu: (target: HistoryMenuTarget) => void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(-1);
  const [hits, setHits] = useState<{ query: string; byChat: Map<string, string> }>({
    query: "",
    byChat: new Map(),
  });
  const listRef = useRef<HTMLDivElement>(null);

  const needle = query.trim();

  // Titles filter instantly off state already in the renderer; the transcript
  // scan is a round trip, so it trails the keystrokes by a beat.
  useEffect(() => {
    if (needle.length < MIN_QUERY) {
      setHits({ query: needle, byChat: new Map() });
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void window.klein
        .searchChats(needle)
        .then((found) => {
          if (cancelled) return;
          setHits({ query: needle, byChat: new Map(found.map((hit) => [hit.chatId, hit.snippet])) });
        })
        .catch(() => undefined);
    }, 140);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [needle]);

  const sections = useMemo((): Section[] => {
    const byId = new Map(projects.map((project) => [project.id, project]));
    if (!needle) {
      // Projects arrive most-recently-opened first; keep that as the group order.
      return projects
        .map((project) => ({
          key: project.id,
          label: project.name,
          color: project.color,
          rows: chats
            .filter((chat) => chat.projectId === project.id)
            .map((chat) => ({ chat, project })),
        }))
        .filter((section) => section.rows.length > 0);
    }
    const scored = chats
      .map((chat) => {
        const title = matchScore(needle, chat.title);
        const snippet = hits.byChat.get(chat.id);
        if (title === 0 && snippet === undefined) return undefined;
        return {
          row: { chat, project: byId.get(chat.projectId), ...(snippet !== undefined ? { snippet } : {}) },
          // A title match outranks a body match; ties break on recency.
          rank: title === 0 ? 0 : title + 2000,
        };
      })
      .filter((entry): entry is { row: Row; rank: number } => entry !== undefined)
      .sort((a, b) => b.rank - a.rank || b.row.chat.updatedAt - a.row.chat.updatedAt)
      .slice(0, 60)
      .map((entry) => entry.row);
    return scored.length > 0 ? [{ key: "results", label: "Results", rows: scored }] : [];
  }, [chats, hits, needle, projects]);

  const flat = useMemo(() => sections.flatMap((section) => section.rows), [sections]);
  /** Row position in the flat list, for the keyboard cursor. */
  const positions = useMemo(
    () => new Map(flat.map((row, index) => [row.chat.id, index])),
    [flat],
  );
  const byChatId = useMemo(() => {
    const map = new Map<string, Tab>();
    for (const tab of tabs) if (tab.chatId !== undefined) map.set(tab.chatId, tab);
    return map;
  }, [tabs]);

  useEffect(() => setCursor(-1), [needle]);

  useEffect(() => {
    if (cursor < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>('[data-cursor="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [cursor, flat]);

  const step = (direction: 1 | -1) => {
    if (flat.length === 0) return;
    setCursor((current) => {
      const next = current + direction;
      if (next < 0) return flat.length - 1;
      return next >= flat.length ? 0 : next;
    });
  };

  return (
    <aside className="history">
      <div className="history-head">
        <span className="history-heading">History</span>
        <button aria-label="New chat" className="icon-button" onClick={onNewTab} title="New chat  ⌘T">
          <Plus size={15} strokeWidth={2} />
        </button>
        <button
          aria-label="Hide history"
          className="icon-button"
          onClick={onClose}
          title="Hide history  ⌘B"
        >
          <PanelLeftClose size={15} />
        </button>
      </div>

      <div className="history-search">
        <Search size={13} />
        <input
          autoFocus
          placeholder="Search chats…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              step(1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              step(-1);
            } else if (event.key === "Enter") {
              event.preventDefault();
              const row = flat[cursor < 0 ? 0 : cursor];
              if (row) onOpen(row.chat);
            } else if (event.key === "Escape") {
              event.preventDefault();
              if (query) setQuery("");
              else onClose();
            }
          }}
        />
        {query !== "" && (
          <button aria-label="Clear search" className="history-clear" onClick={() => setQuery("")}>
            <X size={12} strokeWidth={2.4} />
          </button>
        )}
      </div>

      <div className="history-list" ref={listRef}>
        {flat.length === 0 && (
          <div className="history-empty">
            {needle ? `Nothing matches “${needle}”.` : "No chats yet."}
          </div>
        )}
        {sections.map((section) => (
          <div className="history-section" key={section.key}>
            <div className="history-group">
              {section.color !== undefined && (
                <span
                  className="select-swatch"
                  style={{ background: `var(--p-${section.color})` }}
                />
              )}
              <span className="history-group-name">{section.label}</span>
              <span className="history-group-count">{section.rows.length}</span>
            </div>
            {section.rows.map((row) => {
              const index = positions.get(row.chat.id) ?? -1;
              const tab = byChatId.get(row.chat.id);
              return (
                <button
                  className="history-row"
                  data-active={row.chat.id === activeChatId ? "true" : "false"}
                  data-cursor={index === cursor ? "true" : "false"}
                  data-open={tab ? "true" : "false"}
                  key={row.chat.id}
                  onClick={() => onOpen(row.chat)}
                  onPointerEnter={() => setCursor(index)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    onRowMenu({ chatId: row.chat.id, x: event.clientX, y: event.clientY });
                  }}
                >
                  <span className="history-mark">
                    {tab?.running === true ? (
                      <Loader2 className="spin" size={14} />
                    ) : (
                      <BrandIcon brand={PROVIDER_BRANDS[row.chat.provider]} size={14} />
                    )}
                  </span>
                  <span className="history-text">
                    <span className="history-title">{row.chat.title}</span>
                    <span className="history-meta">
                      {needle ? `${row.project?.name ?? "—"} · ` : ""}
                      {PROVIDER_LABELS[row.chat.provider]} · {relativeTime(row.chat.updatedAt)}
                    </span>
                    {row.snippet !== undefined && (
                      <Snippet query={hits.query} text={row.snippet} />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </aside>
  );
}

/** The snippet with its matched run marked — the store clips around that run. */
function Snippet({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return <span className="history-snippet">{text}</span>;
  return (
    <span className="history-snippet">
      {text.slice(0, at)}
      <mark>{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </span>
  );
}
