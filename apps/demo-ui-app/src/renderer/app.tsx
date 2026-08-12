import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, PanelLeft, Search, Server } from "lucide-react";
import type { AgentEvent, PermissionMode, ProviderId, ProviderStatus } from "@klein-kit/core";
import { LOCAL_CONNECTION_ID, PROJECT_COLORS } from "../shared/ipc.js";
import type {
  AddServerRequest,
  ChatSummary,
  ConnectionInfo,
  Project,
  StartSessionResult,
} from "../shared/ipc.js";
import { ChatView } from "./chat.js";
import { fixtureItems } from "./fixture.js";
import { HistorySidebar, type HistoryMenuTarget } from "./history.js";
import { ContextMenu, InputDialog } from "./menu.js";
import { CommandPalette, type PaletteAction } from "./palette.js";
import { ServersDialog } from "./servers.js";
import { StartPage } from "./start.js";
import { TabStrip, type TabMenuTarget } from "./tabs.js";
import { nextId, type TimelineItem } from "./timeline.js";
import {
  applyToTab,
  coldTab,
  draftTab,
  insertTab,
  PROVIDER_LABELS,
  relativeTime,
  reorderWithinGroup,
  seedTimeline,
  shortenPath,
  titleFrom,
  toPersisted,
  type Tab,
} from "./state.js";

/** Held events for a session whose tab has not been bound yet (start still resolving). */
const MAX_BUFFERED = 500;

type PendingDialog =
  | { kind: "rename-chat"; chatId: string; initial: string }
  | { kind: "rename-project"; projectId: string; initial: string };

export function App() {
  const [homeDir, setHomeDir] = useState("");
  const [projects, setProjects] = useState<Project[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | undefined>(undefined);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [providers, setProviders] = useState<Record<string, ProviderStatus[] | null>>({});
  const [starting, setStarting] = useState<ProviderId | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [serversOpen, setServersOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [tabMenu, setTabMenu] = useState<TabMenuTarget | null>(null);
  const [historyMenu, setHistoryMenu] = useState<HistoryMenuTarget | null>(null);
  const [projectMenu, setProjectMenu] = useState<{ projectId: string; x: number; y: number } | null>(
    null,
  );
  const [dialog, setDialog] = useState<PendingDialog | null>(null);

  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const activeRef = useRef<string | undefined>(undefined);
  activeRef.current = activeTabId;
  const collapsedRef = useRef<ReadonlySet<string>>(collapsed);
  collapsedRef.current = collapsed;
  const buffered = useRef(new Map<string, AgentEvent[]>());
  const detected = useRef(new Set<string>());
  /** `DEMO_FIXTURE=1` renders a synthetic workspace; it must not persist over a real one. */
  const fixture = useRef(false);

  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const activeProject = projects.find((project) => project.id === activeTab?.projectId);
  const activeConnection = connections.find((entry) => entry.id === activeTab?.connectionId);

  /** Structural tab edits go through here so the ref never lags behind a click. */
  const commitTabs = useCallback((next: Tab[]) => {
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const updateTab = useCallback((tabId: string, update: (tab: Tab) => Tab) => {
    setTabs((current) => current.map((tab) => (tab.id === tabId ? update(tab) : tab)));
  }, []);

  const refreshChats = useCallback(() => {
    void window.klein.listChats().then(setChats);
  }, []);

  // ---- bootstrap -------------------------------------------------------------

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("fixture")) {
      fixture.current = true;
      loadFixture(setProjects, setChats, setConnections, commitTabs, setActiveTabId, setHomeDir);
      setHistoryOpen(true);
      return;
    }
    void window.klein.bootstrap().then((info) => {
      setHomeDir(info.homeDir);
      setProjects(info.projects);
      setChats(info.chats);
      setConnections(info.connections);
      document.body.dataset["platform"] = info.platform;

      const byId = new Map(info.chats.map((chat) => [chat.id, chat]));
      const known = new Set(info.projects.map((project) => project.id));
      const restored = info.layout.tabs
        // A tab whose project was removed elsewhere has nowhere to run.
        .filter((persisted) => known.has(persisted.projectId))
        .map((persisted) =>
          coldTab(
            persisted,
            persisted.chatId !== undefined ? byId.get(persisted.chatId) : undefined,
          ),
        );
      const fallbackProject = info.projects[0]?.id ?? "";
      const opening =
        restored.length > 0 ? restored : [draftTab(fallbackProject, LOCAL_CONNECTION_ID)];
      commitTabs(opening);
      const active =
        opening.find((tab) => tab.id === info.layout.activeTabId)?.id ?? opening[0]?.id;
      setActiveTabId(active);
      setHistoryOpen(info.layout.historyOpen ?? false);
    });
  }, [commitTabs]);

  // ---- events ----------------------------------------------------------------

  useEffect(
    () =>
      window.klein.onEvent(({ sessionId, event }) => {
        const known = tabsRef.current.some((tab) => tab.sessionId === sessionId);
        if (!known) {
          // start() has not resolved yet; hold the events for its tab.
          const held = buffered.current.get(sessionId) ?? [];
          held.push(event);
          if (held.length > MAX_BUFFERED) held.shift();
          buffered.current.set(sessionId, held);
          return;
        }
        setTabs((current) =>
          current.map((tab) =>
            tab.sessionId === sessionId
              ? applyToTab(tab, event, tab.id === activeRef.current)
              : tab,
          ),
        );
        // The store titles and re-sorts a chat as its turns land; the history
        // list is only worth re-reading once the turn is over.
        if (event.type === "turn.completed") refreshChats();
      }),
    [refreshChats],
  );

  useEffect(
    () =>
      window.klein.onConnection((info) => {
        setConnections((current) =>
          current.map((entry) => (entry.id === info.id ? info : entry)),
        );
      }),
    [],
  );

  // ---- provider detection ------------------------------------------------------

  const ensureProviders = useCallback((connectionId: string) => {
    if (detected.current.has(connectionId)) return;
    detected.current.add(connectionId);
    setProviders((current) => ({ ...current, [connectionId]: null }));
    void window.klein
      .detectProviders(connectionId)
      .then((statuses) => setProviders((current) => ({ ...current, [connectionId]: statuses })))
      .catch(() => {
        detected.current.delete(connectionId);
        setProviders((current) => ({ ...current, [connectionId]: [] }));
      });
  }, []);

  useEffect(() => {
    if (activeTab?.status === "draft") ensureProviders(activeTab.connectionId);
  }, [activeTab?.status, activeTab?.connectionId, ensureProviders]);

  // ---- session lifecycle --------------------------------------------------------

  const start = useCallback(
    async (
      tabId: string,
      request: { provider: ProviderId; projectId: string; connectionId: string; chatId?: string },
    ) => {
      setStarting(request.provider);
      updateTab(tabId, (tab) => {
        const { error: _dropped, ...rest } = tab;
        return { ...rest, status: "starting", provider: request.provider };
      });
      try {
        const result = await window.klein.startSession(request);
        setTabs((current) => current.map((tab) => (tab.id === tabId ? bind(tab, result) : tab)));
        if (result.modelDiscoverySupported) {
          void window.klein.listModels(result.sessionId).then(
            (models) => updateTab(tabId, (tab) =>
              tab.sessionId === result.sessionId ? { ...tab, models } : tab),
            (error: unknown) => updateTab(tabId, (tab) =>
              tab.sessionId === result.sessionId
                ? {
                    ...tab,
                    models: [],
                    modelDiscoveryError: error instanceof Error ? error.message : String(error),
                  }
                : tab),
          );
        }
        const held = buffered.current.get(result.sessionId);
        if (held) {
          buffered.current.delete(result.sessionId);
          const active = activeRef.current === tabId;
          setTabs((current) =>
            current.map((tab) =>
              tab.id === tabId
                ? held.reduce((folded, event) => applyToTab(folded, event, active), tab)
                : tab,
            ),
          );
        }
        refreshChats();
      } catch (error) {
        // A draft goes back to its picker with the failure shown; a stored chat
        // keeps its tab and offers a retry.
        updateTab(tabId, (tab) => ({
          ...tab,
          status: tab.chatId === undefined ? "draft" : "error",
          error: error instanceof Error ? error.message : String(error),
        }));
      } finally {
        setStarting(null);
      }
    },
    [refreshChats, updateTab],
  );

  /** No tab may be selected while its group is shut, whichever path selected it. */
  const expandGroup = useCallback((projectId: string) => {
    if (!collapsedRef.current.has(projectId)) return;
    const next = new Set(collapsedRef.current);
    next.delete(projectId);
    collapsedRef.current = next;
    setCollapsed(next);
  }, []);

  const activate = useCallback(
    (tabId: string) => {
      if (activeRef.current !== tabId) {
        activeRef.current = tabId;
        setActiveTabId(tabId);
      }
      updateTab(tabId, (tab) => (tab.unread ? { ...tab, unread: false } : tab));
      const tab = tabsRef.current.find((entry) => entry.id === tabId);
      // Selecting a tab inside a collapsed group opens the group, the way
      // Chrome does — otherwise the pane switches with nothing to show for it.
      if (tab) expandGroup(tab.projectId);
      if (tab?.status === "cold" && tab.chatId !== undefined && tab.provider !== undefined) {
        void start(tabId, {
          provider: tab.provider,
          projectId: tab.projectId,
          connectionId: tab.connectionId,
          chatId: tab.chatId,
        });
      }
    },
    [expandGroup, start, updateTab],
  );

  /**
   * Collapsing the group that owns the active tab would leave the pane showing
   * a chat with no visible tab, so selection moves out of the group first —
   * unless there is nowhere else to go.
   */
  const toggleCollapse = useCallback(
    (projectId: string) => {
      const collapsing = !collapsedRef.current.has(projectId);
      const next = new Set(collapsedRef.current);
      if (collapsing) next.add(projectId);
      else next.delete(projectId);
      collapsedRef.current = next;
      setCollapsed(next);
      if (!collapsing) return;
      const active = tabsRef.current.find((tab) => tab.id === activeRef.current);
      if (active?.projectId !== projectId) return;
      const outside = tabsRef.current.find((tab) => tab.projectId !== projectId);
      if (outside) activate(outside.id);
    },
    [activate],
  );

  // Wake whichever tab was active when the app last quit.
  const wokeInitial = useRef(false);
  useEffect(() => {
    if (wokeInitial.current || activeTabId === undefined || tabs.length === 0) return;
    wokeInitial.current = true;
    activate(activeTabId);
  }, [activate, activeTabId, tabs.length]);

  const newTab = useCallback(
    (projectId?: string) => {
      const source = tabsRef.current.find((tab) => tab.id === activeRef.current);
      const project = projectId ?? source?.projectId ?? projects[0]?.id ?? "";
      const connectionId = source?.connectionId ?? LOCAL_CONNECTION_ID;
      const tab = draftTab(project, connectionId);
      commitTabs(insertTab(tabsRef.current, tab, source?.id));
      setActiveTabId(tab.id);
      activeRef.current = tab.id;
      expandGroup(project);
      ensureProviders(connectionId);
    },
    [commitTabs, ensureProviders, expandGroup, projects],
  );

  const closeTab = useCallback(
    (tabId: string) => {
      const current = tabsRef.current;
      const index = current.findIndex((tab) => tab.id === tabId);
      if (index < 0) return;
      const sessionId = current[index]?.sessionId;
      if (sessionId !== undefined) void window.klein.closeSession(sessionId);
      const next = current.filter((tab) => tab.id !== tabId);
      if (next.length === 0) {
        const fresh = draftTab(projects[0]?.id ?? "", LOCAL_CONNECTION_ID);
        commitTabs([fresh]);
        setActiveTabId(fresh.id);
        activeRef.current = fresh.id;
        return;
      }
      commitTabs(next);
      if (activeRef.current === tabId) {
        const fallback = next[Math.min(index, next.length - 1)];
        if (fallback) activate(fallback.id);
      }
    },
    [activate, commitTabs, projects],
  );

  const closeMany = useCallback(
    (keep: (tab: Tab, index: number) => boolean) => {
      for (const tab of tabsRef.current.filter((entry, index) => !keep(entry, index))) {
        closeTab(tab.id);
      }
    },
    [closeTab],
  );

  const restart = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId);
      if (!tab?.provider) return;
      void start(tabId, {
        provider: tab.provider,
        projectId: tab.projectId,
        connectionId: tab.connectionId,
        ...(tab.chatId !== undefined ? { chatId: tab.chatId } : {}),
      });
    },
    [start],
  );

  /** Open a stored chat: focus its tab if present, otherwise open a new one. */
  const openChat = useCallback(
    (chat: ChatSummary) => {
      const existing = tabsRef.current.find((tab) => tab.chatId === chat.id);
      if (existing) {
        activate(existing.id);
        return;
      }
      const tab: Tab = {
        ...draftTab(chat.projectId, chat.connectionId),
        chatId: chat.id,
        provider: chat.provider,
        title: chat.title,
        status: "cold",
      };
      commitTabs(insertTab(tabsRef.current, tab, activeRef.current));
      setActiveTabId(tab.id);
      activeRef.current = tab.id;
      void start(tab.id, {
        provider: chat.provider,
        projectId: chat.projectId,
        connectionId: chat.connectionId,
        chatId: chat.id,
      });
    },
    [activate, commitTabs, start],
  );

  /** Forget a stored chat, and close the tab showing it if there is one. */
  const deleteChat = useCallback(
    (chatId: string) => {
      void window.klein.deleteChat(chatId);
      setChats((current) => current.filter((chat) => chat.id !== chatId));
      const tab = tabsRef.current.find((entry) => entry.chatId === chatId);
      if (tab) closeTab(tab.id);
    },
    [closeTab],
  );

  const renameChat = useCallback((chatId: string, title: string) => {
    void window.klein.renameChat(chatId, title);
    setChats((current) =>
      current.map((chat) => (chat.id === chatId ? { ...chat, title } : chat)),
    );
    setTabs((current) =>
      current.map((tab) => (tab.chatId === chatId ? { ...tab, title } : tab)),
    );
  }, []);

  // ---- turn actions ---------------------------------------------------------------

  const send = useCallback(
    (tabId: string, text: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId);
      if (!tab?.sessionId) return;
      const sessionId = tab.sessionId;
      updateTab(tabId, (current) => ({
        ...current,
        items: [...current.items, { kind: "user", id: nextId(), text }],
        running: true,
        ...(current.title === "New chat" ? { title: titleFrom(text) } : {}),
      }));
      void window.klein.prompt(sessionId, text).catch((error: unknown) => {
        updateTab(tabId, (current) => ({
          ...current,
          running: false,
          items: [...current.items, notice(error, "error")],
        }));
      });
    },
    [updateTab],
  );

  const interrupt = useCallback((tabId: string) => {
    const sessionId = tabsRef.current.find((tab) => tab.id === tabId)?.sessionId;
    if (sessionId !== undefined) void window.klein.interrupt(sessionId);
  }, []);

  const respondPermission = useCallback(
    (tabId: string, requestId: string, allow: boolean) => {
      const sessionId = tabsRef.current.find((tab) => tab.id === tabId)?.sessionId;
      if (sessionId === undefined) return;
      void window.klein.respondPermission(sessionId, requestId, {
        behavior: allow ? "allow" : "deny",
      });
      updateTab(tabId, (tab) => ({
        ...tab,
        items: tab.items.map((item) =>
          item.kind === "permission" && item.request.id === requestId
            ? { ...item, resolved: allow ? "allow" : "deny" }
            : item,
        ),
      }));
    },
    [updateTab],
  );

  const changeMode = useCallback(
    (tabId: string, mode: PermissionMode) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId);
      if (!tab?.sessionId) return;
      const previous = tab.mode;
      updateTab(tabId, (current) => ({ ...current, mode }));
      void window.klein.setPermissionMode(tab.sessionId, mode).catch((error: unknown) => {
        updateTab(tabId, (current) => ({
          ...current,
          mode: previous,
          items: [...current.items, notice(error, "warning")],
        }));
      });
    },
    [updateTab],
  );

  const changeModel = useCallback(
    (tabId: string, model: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId);
      if (!tab?.sessionId) return;
      const previous = tab.model;
      updateTab(tabId, (current) => ({ ...current, model }));
      void window.klein.setModel(tab.sessionId, model).catch((error: unknown) => {
        updateTab(tabId, (current) =>
          // A newer selection supersedes this failure.
          current.model !== model
            ? current
            : { ...current, model: previous, items: [...current.items, notice(error, "warning")] },
        );
      });
    },
    [updateTab],
  );

  // ---- projects & connections -------------------------------------------------------

  /** Re-inserting keeps the tab next to its new project's group. */
  const pickProject = useCallback(
    (projectId: string) => {
      const target = tabsRef.current.find((tab) => tab.id === activeRef.current);
      if (!target) return;
      const rest = tabsRef.current.filter((tab) => tab.id !== target.id);
      commitTabs(insertTab(rest, { ...target, projectId }));
    },
    [commitTabs],
  );

  const addProject = useCallback(async () => {
    const project = await window.klein.addProject();
    if (!project) return;
    setProjects((current) => [project, ...current.filter((entry) => entry.id !== project.id)]);
    if (tabsRef.current.find((tab) => tab.id === activeRef.current)?.status === "draft") {
      pickProject(project.id);
    }
  }, [pickProject]);

  const pickConnection = useCallback(
    (connectionId: string) => {
      const tabId = activeRef.current;
      if (tabId === undefined) return;
      updateTab(tabId, (tab) => ({ ...tab, connectionId }));
      ensureProviders(connectionId);
    },
    [ensureProviders, updateTab],
  );

  const addServer = useCallback(async (request: AddServerRequest) => {
    const info = await window.klein.addServer(request);
    setConnections((current) => [...current, info]);
  }, []);

  const removeServer = useCallback(
    (id: string) => {
      void window.klein.removeServer(id);
      setConnections((current) => current.filter((entry) => entry.id !== id));
      detected.current.delete(id);
      commitTabs(
        tabsRef.current.map((tab) =>
          tab.connectionId === id ? { ...tab, connectionId: LOCAL_CONNECTION_ID } : tab,
        ),
      );
    },
    [commitTabs],
  );

  // ---- layout persistence ----------------------------------------------------------

  useEffect(() => {
    if (tabs.length === 0 || fixture.current) return;
    const timer = setTimeout(() => {
      void window.klein.saveLayout({
        tabs: toPersisted(tabs),
        ...(activeTabId !== undefined ? { activeTabId } : {}),
        historyOpen,
      });
    }, 400);
    return () => clearTimeout(timer);
  }, [tabs, activeTabId, historyOpen]);

  // ---- keyboard ---------------------------------------------------------------------

  const step = useCallback(
    (direction: 1 | -1) => {
      const list = tabsRef.current;
      if (list.length === 0) return;
      const index = list.findIndex((tab) => tab.id === activeRef.current);
      const next = list[(index + direction + list.length) % list.length];
      if (next) activate(next.id);
    },
    [activate],
  );

  const openPalette = useCallback(() => {
    refreshChats();
    setPaletteOpen(true);
  }, [refreshChats]);

  const toggleHistory = useCallback(() => {
    setHistoryOpen((open) => {
      if (!open) refreshChats();
      return !open;
    });
  }, [refreshChats]);

  // ⌘T / ⌘W / ⌘K / ⌘O arrive as menu commands (see buildMenu in the main process);
  // only the shortcuts with no menu item are handled here.
  useEffect(
    () =>
      window.klein.onMenuCommand((command) => {
        switch (command) {
          case "new-tab":
            newTab();
            break;
          case "close-tab":
            if (activeRef.current !== undefined) closeTab(activeRef.current);
            break;
          case "search":
            openPalette();
            break;
          case "toggle-history":
            toggleHistory();
            break;
          case "open-project":
            void addProject();
            break;
          case "next-tab":
            step(1);
            break;
          case "prev-tab":
            step(-1);
            break;
        }
      }),
    [addProject, closeTab, newTab, openPalette, step, toggleHistory],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey) return;
      if (!/^[1-9]$/.test(event.key)) return;
      event.preventDefault();
      const list = tabsRef.current;
      const target = event.key === "9" ? list[list.length - 1] : list[Number(event.key) - 1];
      if (target) activate(target.id);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activate]);

  // ---- palette actions ----------------------------------------------------------------

  const paletteActions = useMemo((): PaletteAction[] => {
    const actions: PaletteAction[] = [
      { id: "cmd-new", group: "Commands", label: "New chat", hint: "⌘T", run: () => newTab() },
      {
        id: "cmd-history",
        group: "Commands",
        label: historyOpen ? "Hide chat history" : "Show chat history",
        hint: "⌘B",
        run: toggleHistory,
      },
      {
        id: "cmd-folder",
        group: "Commands",
        label: "Open folder as project…",
        run: () => void addProject(),
      },
      {
        id: "cmd-servers",
        group: "Commands",
        label: "Manage connections…",
        run: () => setServersOpen(true),
      },
    ];
    for (const tab of tabs) {
      const project = projects.find((entry) => entry.id === tab.projectId);
      actions.push({
        id: `tab-${tab.id}`,
        group: "Open tabs",
        label: tab.status === "draft" ? "New chat" : tab.title,
        hint: project?.name ?? "",
        ...(project?.color !== undefined ? { swatch: project.color } : {}),
        run: () => activate(tab.id),
      });
    }
    for (const chat of chats.slice(0, 60)) {
      if (tabs.some((tab) => tab.chatId === chat.id)) continue;
      const project = projects.find((entry) => entry.id === chat.projectId);
      actions.push({
        id: `chat-${chat.id}`,
        group: "Recent chats",
        label: chat.title,
        hint: `${project?.name ?? ""} · ${PROVIDER_LABELS[chat.provider]} · ${relativeTime(chat.updatedAt)}`,
        ...(project?.color !== undefined ? { swatch: project.color } : {}),
        run: () => openChat(chat),
      });
    }
    return actions;
  }, [activate, addProject, chats, historyOpen, newTab, openChat, projects, tabs, toggleHistory]);

  // ---- render -------------------------------------------------------------------------

  const menuTab = tabMenu ? tabs.find((tab) => tab.id === tabMenu.tabId) : undefined;
  const menuProject = projectMenu
    ? projects.find((project) => project.id === projectMenu.projectId)
    : undefined;
  const menuChat = historyMenu ? chats.find((chat) => chat.id === historyMenu.chatId) : undefined;

  return (
    <div className="app">
      <TabStrip
        activeTabId={activeTabId}
        collapsed={collapsed}
        projects={projects}
        tabs={tabs}
        onActivate={activate}
        onClose={closeTab}
        onNewTab={newTab}
        onProjectMenu={setProjectMenu}
        onReorder={(tabId, to) => commitTabs(reorderWithinGroup(tabsRef.current, tabId, to))}
        onTabMenu={setTabMenu}
        onToggleCollapse={toggleCollapse}
      />

      <div className="toolbar">
        <button
          aria-label="Chat history"
          aria-pressed={historyOpen}
          className="icon-button"
          data-on={historyOpen ? "true" : "false"}
          onClick={toggleHistory}
          title="Chat history  ⌘B"
        >
          <PanelLeft size={15} />
        </button>
        <button className="toolbar-project" onClick={() => void addProject()}>
          <FolderOpen size={13} />
          <span className="toolbar-name">{activeProject?.name ?? "No project"}</span>
          <span className="toolbar-path">
            {activeProject ? shortenPath(activeProject.path, homeDir) : "pick a folder to begin"}
          </span>
        </button>
        <div className="toolbar-spacer" />
        <button
          className="conn-chip"
          onClick={() => setServersOpen(true)}
          title={activeConnection?.url ?? "Agents run in this app"}
        >
          <span className="conn-dot" data-status={activeConnection?.status ?? "connected"} />
          <span>{activeConnection?.label ?? "Local"}</span>
        </button>
        <button
          aria-label="Search chats"
          className="icon-button"
          onClick={openPalette}
          title="Search  ⌘K"
        >
          <Search size={15} />
        </button>
        <button
          aria-label="Connections"
          className="icon-button"
          onClick={() => setServersOpen(true)}
          title="Connections"
        >
          <Server size={15} />
        </button>
      </div>

      {historyOpen && (
        <HistorySidebar
          activeChatId={activeTab?.chatId}
          chats={chats}
          projects={projects}
          tabs={tabs}
          onClose={toggleHistory}
          onNewTab={() => newTab()}
          onOpen={openChat}
          onRowMenu={setHistoryMenu}
        />
      )}

      <main className="panes">
        {tabs.map((tab) =>
          tab.status === "draft" && tab.id === activeTabId ? (
            <StartPage
              chats={chats}
              connectionId={tab.connectionId}
              connections={connections}
              error={tab.error}
              homeDir={homeDir}
              key={tab.id}
              projectId={tab.projectId}
              projects={projects}
              providers={providers[tab.connectionId] ?? null}
              starting={starting}
              onAddProject={() => void addProject()}
              onManageServers={() => setServersOpen(true)}
              onPickConnection={pickConnection}
              onPickProject={pickProject}
              onResume={openChat}
              onStart={(provider) =>
                void start(tab.id, {
                  provider,
                  projectId: tab.projectId,
                  connectionId: tab.connectionId,
                })
              }
            />
          ) : tab.status === "draft" ? null : (
            <ChatView
              active={tab.id === activeTabId}
              key={tab.id}
              tab={tab}
              onInterrupt={interrupt}
              onModeChange={changeMode}
              onModelChange={changeModel}
              onRespondPermission={respondPermission}
              onRestart={restart}
              onSend={send}
            />
          ),
        )}
      </main>

      {paletteOpen && (
        <CommandPalette actions={paletteActions} onClose={() => setPaletteOpen(false)} />
      )}

      {serversOpen && (
        <ServersDialog
          connections={connections}
          onAdd={addServer}
          onClose={() => setServersOpen(false)}
          onReconnect={(id) => void window.klein.reconnectServer(id)}
          onRemove={removeServer}
        />
      )}

      {tabMenu && menuTab && (
        <ContextMenu
          items={[
            { label: "New chat", onSelect: () => newTab(menuTab.projectId) },
            {
              label: "Rename…",
              disabled: menuTab.chatId === undefined,
              onSelect: () => {
                if (menuTab.chatId === undefined) return;
                setDialog({ kind: "rename-chat", chatId: menuTab.chatId, initial: menuTab.title });
              },
            },
            { label: "Close", onSelect: () => closeTab(menuTab.id) },
            {
              label: "Close others",
              onSelect: () => closeMany((tab) => tab.id === menuTab.id),
            },
            {
              label: "Close to the right",
              onSelect: () => {
                const from = tabsRef.current.findIndex((tab) => tab.id === menuTab.id);
                closeMany((_tab, index) => index <= from);
              },
            },
            {
              label: "Delete chat",
              danger: true,
              disabled: menuTab.chatId === undefined,
              onSelect: () => {
                if (menuTab.chatId !== undefined) deleteChat(menuTab.chatId);
                else closeTab(menuTab.id);
              },
            },
          ]}
          x={tabMenu.x}
          y={tabMenu.y}
          onClose={() => setTabMenu(null)}
        />
      )}

      {historyMenu && menuChat && (
        <ContextMenu
          items={[
            { label: "Open", onSelect: () => openChat(menuChat) },
            {
              label: "Rename…",
              onSelect: () =>
                setDialog({ kind: "rename-chat", chatId: menuChat.id, initial: menuChat.title }),
            },
            {
              label: "Delete chat",
              danger: true,
              onSelect: () => deleteChat(menuChat.id),
            },
          ]}
          x={historyMenu.x}
          y={historyMenu.y}
          onClose={() => setHistoryMenu(null)}
        />
      )}

      {projectMenu && menuProject && (
        <ContextMenu
          items={[
            { label: "New chat here", onSelect: () => newTab(menuProject.id) },
            {
              label: "Rename project…",
              onSelect: () =>
                setDialog({
                  kind: "rename-project",
                  projectId: menuProject.id,
                  initial: menuProject.name,
                }),
            },
            {
              label: collapsed.has(menuProject.id) ? "Expand group" : "Collapse group",
              onSelect: () =>
                setCollapsed((current) => {
                  const next = new Set(current);
                  if (next.has(menuProject.id)) next.delete(menuProject.id);
                  else next.add(menuProject.id);
                  return next;
                }),
            },
            {
              label: "Close these tabs",
              onSelect: () => closeMany((tab) => tab.projectId !== menuProject.id),
            },
            {
              label: "Remove project",
              danger: true,
              onSelect: () => {
                void window.klein.deleteProject(menuProject.id);
                setProjects((current) =>
                  current.filter((project) => project.id !== menuProject.id),
                );
                closeMany((tab) => tab.projectId !== menuProject.id);
                refreshChats();
              },
            },
          ]}
          swatches={PROJECT_COLORS.map((color) => ({
            color,
            selected: color === menuProject.color,
            onSelect: () => {
              void window.klein.recolorProject(menuProject.id, color);
              setProjects((current) =>
                current.map((project) =>
                  project.id === menuProject.id ? { ...project, color } : project,
                ),
              );
            },
          }))}
          x={projectMenu.x}
          y={projectMenu.y}
          onClose={() => setProjectMenu(null)}
        />
      )}

      {dialog && (
        <InputDialog
          confirmLabel="Rename"
          initial={dialog.initial}
          title={dialog.kind === "rename-chat" ? "Rename chat" : "Rename project"}
          onClose={() => setDialog(null)}
          onSubmit={(value) => {
            const name = value.trim();
            if (!name) return;
            if (dialog.kind === "rename-chat") {
              renameChat(dialog.chatId, name);
            } else {
              void window.klein.renameProject(dialog.projectId, name);
              setProjects((current) =>
                current.map((project) =>
                  project.id === dialog.projectId ? { ...project, name } : project,
                ),
              );
            }
            refreshChats();
          }}
        />
      )}
    </div>
  );
}

function bind(tab: Tab, result: StartSessionResult): Tab {
  const { error: _dropped, ...rest } = tab;
  return {
    ...rest,
    chatId: result.chatId,
    connectionId: result.connectionId,
    projectId: result.projectId,
    provider: result.provider,
    sessionId: result.sessionId,
    title: result.title,
    status: "live",
    ended: false,
    unread: false,
    mode: "ask",
    model: result.model ?? null,
    modelChangeSupported: result.modelChangeSupported,
    models: result.modelDiscoverySupported ? null : [],
    items: seedTimeline(result.transcript),
  };
}

function notice(error: unknown, level: "warning" | "error"): TimelineItem {
  return {
    kind: "notice",
    id: nextId(),
    level,
    message: error instanceof Error ? error.message : String(error),
  };
}

/** `DEMO_FIXTURE=1`: a deterministic two-project workspace with no backend. */
function loadFixture(
  setProjects: (projects: Project[]) => void,
  setChats: (chats: ChatSummary[]) => void,
  setConnections: (connections: ConnectionInfo[]) => void,
  commitTabs: (tabs: Tab[]) => void,
  setActiveTabId: (id: string) => void,
  setHomeDir: (dir: string) => void,
): void {
  document.body.dataset["platform"] = "darwin";
  setHomeDir("/Users/demo");
  setProjects([
    {
      id: "p1",
      path: "/Users/demo/Dev/klein-kit",
      name: "klein-kit",
      color: "blue",
      createdAt: 0,
      lastOpenedAt: 0,
    },
    {
      id: "p2",
      path: "/Users/demo/Dev/shiori",
      name: "shiori",
      color: "violet",
      createdAt: 0,
      lastOpenedAt: 0,
    },
  ]);
  const hour = 3_600_000;
  // Relative to now, so the fixture's "24m ago" stays true whenever it is run.
  const now = Date.now();
  setChats(
    (
      [
        ["c1", "p1", LOCAL_CONNECTION_ID, "claude", "Add retry logic to the fetch helper", 0.4],
        ["c2", "p1", "s1", "codex", "Windows shim spawning", 3],
        ["c3", "p2", LOCAL_CONNECTION_ID, "cursor", "Composer morph timing", 7],
        ["c4", "p1", LOCAL_CONNECTION_ID, "codex", "Reconnect cursor after a dropped socket", 26],
        ["c5", "p1", "s1", "claude", "Why does the tab strip scroll jump?", 52],
        ["c6", "p2", LOCAL_CONNECTION_ID, "opencode", "Pearl input focus ring", 96],
      ] as const
    ).map(([id, projectId, connectionId, provider, title, agoHours]) => ({
      id,
      projectId,
      connectionId,
      provider,
      title,
      createdAt: now - agoHours * hour,
      updatedAt: now - agoHours * hour,
      messageCount: 4,
    })),
  );
  setConnections([
    { id: LOCAL_CONNECTION_ID, kind: "local", label: "studio", status: "connected" },
    {
      id: "s1",
      kind: "remote",
      label: "workshop",
      url: "ws://workshop:12199",
      status: "connected",
    },
  ]);
  const base = {
    items: [],
    running: false,
    ended: false,
    unread: false,
    mode: "ask" as const,
    model: null,
    modelChangeSupported: true,
    models: [],
    status: "live" as const,
  };
  const list: Tab[] = [
    {
      ...base,
      id: "t1",
      projectId: "p1",
      connectionId: LOCAL_CONNECTION_ID,
      chatId: "c1",
      provider: "claude",
      sessionId: "s-1",
      title: "Add retry logic to the fetch helper",
      items: fixtureItems(),
      running: true,
    },
    {
      ...base,
      id: "t2",
      projectId: "p1",
      connectionId: "s1",
      chatId: "c2",
      provider: "codex",
      sessionId: "s-2",
      title: "Windows shim spawning",
      unread: true,
    },
    {
      ...base,
      id: "t3",
      projectId: "p2",
      connectionId: LOCAL_CONNECTION_ID,
      chatId: "c3",
      provider: "cursor",
      sessionId: "s-3",
      title: "Composer morph timing",
    },
  ];
  commitTabs(list);
  setActiveTabId("t1");
}
