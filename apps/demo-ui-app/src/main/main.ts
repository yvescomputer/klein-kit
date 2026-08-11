import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } from "electron";
import type { MenuItemConstructorOptions } from "electron";
import { hostname } from "node:os";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, AgentSession, PermissionMode, PermissionResponse } from "@klein-kit/core";
import { ConnectionRegistry } from "./connections.js";
import { WorkspaceStore } from "./store.js";
import type {
  AddServerRequest,
  Bootstrap,
  ChatSearchHit,
  ChatSummary,
  ConnectionInfo,
  Layout,
  Project,
  ProjectColor,
  StartSessionRequest,
  StartSessionResult,
} from "../shared/ipc.js";

const here = dirname(fileURLToPath(import.meta.url));

interface Live {
  session: AgentSession;
  chatId: string;
}

const live = new Map<string, Live>();
let store: WorkspaceStore;
let connections: ConnectionRegistry;
let window: BrowserWindow | undefined;

function send(channel: string, payload: unknown): void {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
}

/** Drop `raw` and force the event through JSON so it survives structured clone. */
function serializableEvent(event: AgentEvent): AgentEvent {
  const { raw: _raw, ...rest } = event;
  try {
    return JSON.parse(JSON.stringify(rest));
  } catch {
    return { ...rest, ...("result" in rest ? { result: undefined } : {}) } as AgentEvent;
  }
}

async function startSession(request: StartSessionRequest): Promise<StartSessionResult> {
  const project = store.project(request.projectId);
  if (!project) throw new Error("that project no longer exists");
  const existing = request.chatId !== undefined ? store.chat(request.chatId) : undefined;
  const provider = existing?.provider ?? request.provider;
  const connectionId = existing?.connectionId ?? request.connectionId;
  const connection = connections.get(connectionId);

  // No onPermissionRequest: requests stay pending on the session and surface as
  // permission.requested events, answered with session.respond() — the one flow
  // that works identically for local and remote sessions.
  const options = { cwd: project.path, permissionMode: "ask" as PermissionMode };
  const session =
    existing?.nativeSessionId !== undefined
      ? await connection.resumeSession({
          provider,
          sessionId: existing.nativeSessionId,
          ...options,
        })
      : await connection.createAgent({ provider, ...options });

  const chat = existing ?? store.createChat({ projectId: project.id, connectionId, provider });
  store.touchProject(project.id);
  live.set(session.id, { session, chatId: chat.id });
  pump(session, chat.id);

  return {
    sessionId: session.id,
    chatId: chat.id,
    connectionId,
    projectId: project.id,
    provider,
    cwd: project.path,
    title: chat.title,
    transcript: chat.transcript,
    ...(chat.model !== undefined ? { model: chat.model } : {}),
    modelChangeSupported: session.capabilities.midSessionModelChange !== "none",
    modelDiscoverySupported: session.capabilities.modelDiscovery !== "none",
  };
}

/** Forward every event to the renderer, persisting what history needs. */
function pump(session: AgentSession, chatId: string): void {
  void (async () => {
    try {
      for await (const event of session) {
        if (event.type === "session.started" && event.nativeSessionId !== undefined) {
          store.updateChat(chatId, { nativeSessionId: event.nativeSessionId });
        }
        if (
          (event.type === "session.started" || event.type === "model.changed") &&
          event.model !== undefined
        ) {
          store.updateChat(chatId, { model: event.model });
        }
        if (event.type === "turn.completed") {
          store.appendMessage(chatId, { role: "assistant", text: event.result.text });
        }
        send("klein:event", { sessionId: session.id, event: serializableEvent(event) });
      }
    } catch (error) {
      send("klein:event", {
        sessionId: session.id,
        event: {
          type: "session.error",
          provider: session.provider,
          sessionId: session.id,
          timestamp: Date.now(),
          error: { message: error instanceof Error ? error.message : String(error) },
        },
      });
    } finally {
      live.delete(session.id);
    }
  })();
}

function requireLive(sessionId: string): Live {
  const found = live.get(sessionId);
  if (!found) throw new Error("this chat is no longer running — start it again");
  return found;
}

function bootstrap(): Bootstrap {
  return {
    homeDir: app.getPath("home"),
    platform: process.platform,
    projects: store.projects(),
    chats: store.chats(),
    connections: connections.list(),
    layout: store.layout(),
  };
}

function registerIpc(): void {
  ipcMain.handle("app:bootstrap", (): Bootstrap => bootstrap());

  ipcMain.handle("providers:detect", (_event, { connectionId }: { connectionId: string }) =>
    connections.get(connectionId).detect(),
  );

  ipcMain.handle("projects:add", async (): Promise<Project | null> => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
      buttonLabel: "Open project",
    });
    const path = result.canceled ? undefined : result.filePaths[0];
    return path === undefined ? null : store.ensureProject(path);
  });
  ipcMain.handle("projects:rename", (_event, { id, name }: { id: string; name: string }) =>
    store.renameProject(id, name),
  );
  ipcMain.handle(
    "projects:recolor",
    (_event, { id, color }: { id: string; color: ProjectColor }) => store.recolorProject(id, color),
  );
  ipcMain.handle("projects:delete", (_event, { id }: { id: string }) => store.deleteProject(id));

  ipcMain.handle("chats:list", (): ChatSummary[] => store.chats());
  ipcMain.handle(
    "chats:search",
    (_event, { query }: { query: string }): ChatSearchHit[] => store.searchChats(query),
  );
  ipcMain.handle("chats:rename", (_event, { id, title }: { id: string; title: string }) =>
    store.updateChat(id, { title: title.trim() || "Untitled chat" }),
  );
  ipcMain.handle("chats:delete", (_event, { id }: { id: string }) => store.deleteChat(id));

  ipcMain.handle(
    "servers:add",
    (_event, request: AddServerRequest): ConnectionInfo => connections.add(request),
  );
  ipcMain.handle("servers:remove", (_event, { id }: { id: string }) => connections.remove(id));
  ipcMain.handle("servers:reconnect", (_event, { id }: { id: string }) => connections.reconnect(id));

  ipcMain.handle("session:start", (_event, request: StartSessionRequest) => startSession(request));

  ipcMain.handle(
    "session:prompt",
    (_event, { sessionId, text }: { sessionId: string; text: string }) => {
      const { session, chatId } = requireLive(sessionId);
      store.appendMessage(chatId, { role: "user", text });
      // The turn's failure is surfaced via the turn.failed event; swallow the
      // rejection so it doesn't become an unhandled rejection in the main process.
      void Promise.resolve(session.prompt(text)).catch(() => undefined);
    },
  );

  ipcMain.handle("session:interrupt", (_event, { sessionId }: { sessionId: string }) =>
    requireLive(sessionId).session.interrupt(),
  );

  ipcMain.handle("session:close", async (_event, { sessionId }: { sessionId: string }) => {
    const found = live.get(sessionId);
    if (!found) return;
    live.delete(sessionId);
    await found.session.close().catch(() => undefined);
  });

  ipcMain.handle(
    "session:set-mode",
    (_event, { sessionId, mode }: { sessionId: string; mode: PermissionMode }) =>
      requireLive(sessionId).session.setPermissionMode(mode),
  );

  ipcMain.handle(
    "session:set-model",
    (_event, { sessionId, model }: { sessionId: string; model: string }) =>
      requireLive(sessionId).session.setModel(model),
  );

  ipcMain.handle("session:list-models", (_event, { sessionId }: { sessionId: string }) =>
    requireLive(sessionId).session.listModels(),
  );

  ipcMain.handle(
    "permission:respond",
    (
      _event,
      {
        sessionId,
        requestId,
        response,
      }: { sessionId: string; requestId: string; response: PermissionResponse },
    ) => requireLive(sessionId).session.respond(requestId, response),
  );

  ipcMain.handle("layout:save", (_event, layout: Layout) => store.saveLayout(layout));
}

/**
 * Without a menu, macOS binds ⌘W to "close window" — which would kill the app
 * instead of the front tab. Owning the menu puts the tab shortcuts where a
 * browser puts them and keeps the standard Edit roles (copy/paste) working.
 */
function buildMenu(): void {
  const tabItem = (label: string, accelerator: string, command: string) => ({
    label,
    accelerator,
    click: () => send("klein:menu", command),
  });
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin"
      ? [{ role: "appMenu" as const }]
      : []),
    {
      label: "File",
      submenu: [
        tabItem("New Chat", "CmdOrCtrl+T", "new-tab"),
        tabItem("Close Tab", "CmdOrCtrl+W", "close-tab"),
        { type: "separator" },
        tabItem("Search Chats…", "CmdOrCtrl+K", "search"),
        tabItem("Open Folder as Project…", "CmdOrCtrl+O", "open-project"),
        { type: "separator" },
        { role: "close", accelerator: "Shift+CmdOrCtrl+W" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        tabItem("Chat History", "CmdOrCtrl+B", "toggle-history"),
        { type: "separator" },
        tabItem("Next Tab", "Ctrl+Tab", "next-tab"),
        tabItem("Previous Tab", "Ctrl+Shift+Tab", "prev-tab"),
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow(): void {
  const saved = store.windowBounds();
  const dark = nativeTheme.shouldUseDarkColors;
  window = new BrowserWindow({
    width: saved?.width ?? 1180,
    height: saved?.height ?? 820,
    ...(saved?.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: 720,
    minHeight: 520,
    backgroundColor: dark ? "#0b0b0b" : "#e9ebee",
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 13 } }
      : {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            color: dark ? "#0b0b0b" : "#e9ebee",
            symbolColor: dark ? "#ececec" : "#161616",
            height: 40,
          },
        }),
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
    },
  });

  const remember = () => {
    if (!window || window.isDestroyed() || window.isMinimized()) return;
    const bounds = window.getNormalBounds();
    store.saveWindowBounds({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
    });
  };
  window.on("resize", remember);
  window.on("move", remember);

  // The preload exposes privileged IPC; never let this window leave dist/.
  // External links from rendered markdown open in the system browser instead.
  window.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });

  const fixture = process.env["DEMO_FIXTURE"];
  void window.loadFile(
    join(here, "index.html"),
    fixture !== undefined && fixture !== "" ? { query: { fixture: "1" } } : undefined,
  );

  const shot = process.env["DEMO_SCREENSHOT"];
  if (shot !== undefined && shot !== "") {
    const delay = Number(process.env["DEMO_SCREENSHOT_DELAY"] ?? 1200);
    window.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        const image = await window?.webContents.capturePage();
        if (image) writeFileSync(shot, image.toPNG());
        app.quit();
      }, delay);
    });
  }
}

void app.whenReady().then(() => {
  store = new WorkspaceStore(app.getPath("userData"));
  // First launch: seed a project from the directory the app was started in, so
  // there is somewhere to chat before anyone opens a folder picker.
  if (store.projects().length === 0) store.ensureProject(process.cwd());
  connections = new ConnectionRegistry(store, localLabel(), (info) =>
    send("klein:connection", info),
  );
  registerIpc();
  buildMenu();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

function localLabel(): string {
  const name = hostname().replace(/\.local$/i, "");
  return name || "This computer";
}

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", () => {
  store?.flush();
  for (const { session } of live.values()) void session.close().catch(() => undefined);
  void connections?.disposeAll();
});
