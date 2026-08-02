import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from "electron";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent, detectProviders, resumeSession } from "@klein-kit/core";
import type {
  AgentEvent,
  AgentSession,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
} from "@klein-kit/core";
import { HistoryStore } from "./history.js";
import type { HistoryEntry, StartSessionRequest, StartSessionResult } from "../shared/ipc.js";

const here = dirname(fileURLToPath(import.meta.url));

interface Live {
  session: AgentSession;
  historyId: string;
  pendingPermissions: Map<string, (response: PermissionResponse) => void>;
}

const live = new Map<string, Live>();
let history: HistoryStore;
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

function recordTurnCompleted(historyId: string, text: string): void {
  const entry = history.get(historyId);
  if (!entry || !text.trim()) return;
  entry.transcript.push({ role: "assistant", text });
  entry.updatedAt = Date.now();
  history.upsert(entry);
}

async function startSession(request: StartSessionRequest): Promise<StartSessionResult> {
  const existing = request.historyId ? history.get(request.historyId) : undefined;
  const provider = existing?.provider ?? request.provider;
  const cwd = existing?.cwd ?? request.cwd;

  const historyId = existing?.id ?? randomUUID();
  const pendingPermissions = new Map<string, (response: PermissionResponse) => void>();

  const onPermissionRequest = (permission: PermissionRequest): Promise<PermissionResponse> =>
    new Promise((resolve) => {
      pendingPermissions.set(permission.id, resolve);
    });

  const options = { cwd, permissionMode: "ask" as PermissionMode, onPermissionRequest };
  const session =
    existing?.nativeSessionId !== undefined
      ? await resumeSession({ provider, sessionId: existing.nativeSessionId, ...options })
      : await createAgent({ provider, ...options });

  live.set(session.id, { session, historyId, pendingPermissions });

  const entry: HistoryEntry = existing ?? {
    id: historyId,
    provider,
    cwd,
    title: "New chat",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    transcript: [],
  };
  history.upsert(entry);

  void (async () => {
    try {
      for await (const event of session) {
        if (event.type === "session.started" && event.nativeSessionId !== undefined) {
          const current = history.get(historyId);
          if (current) {
            current.nativeSessionId = event.nativeSessionId;
            history.upsert(current);
          }
        }
        if (event.type === "turn.completed") {
          recordTurnCompleted(historyId, event.result.text);
        }
        send("klein:event", { sessionId: session.id, event: serializableEvent(event) });
      }
    } catch (error) {
      send("klein:event", {
        sessionId: session.id,
        event: {
          type: "session.error",
          provider,
          sessionId: session.id,
          timestamp: Date.now(),
          error: { message: error instanceof Error ? error.message : String(error) },
        },
      });
    } finally {
      live.delete(session.id);
    }
  })();

  return {
    sessionId: session.id,
    provider,
    cwd,
    historyId,
    transcript: entry.transcript,
    modelChangeSupported: session.capabilities.midSessionModelChange !== "none",
  };
}

function requireLive(sessionId: string): Live {
  const found = live.get(sessionId);
  if (!found) throw new Error("session is no longer running");
  return found;
}

function registerIpc(): void {
  ipcMain.handle("app:info", () => ({ homeDir: app.getPath("home") }));
  ipcMain.handle("providers:detect", () => detectProviders());

  ipcMain.handle("session:start", (_event, request: StartSessionRequest) => startSession(request));

  ipcMain.handle("session:prompt", (_event, { sessionId, text }: { sessionId: string; text: string }) => {
    const { session, historyId } = requireLive(sessionId);
    const entry = history.get(historyId);
    if (entry) {
      if (entry.transcript.length === 0) entry.title = text.length > 64 ? `${text.slice(0, 64)}…` : text;
      entry.transcript.push({ role: "user", text });
      entry.updatedAt = Date.now();
      history.upsert(entry);
    }
    // The turn's failure is surfaced via the turn.failed event; swallow the
    // rejection so it doesn't become an unhandled rejection in the main process.
    void Promise.resolve(session.prompt(text)).catch(() => undefined);
  });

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

  ipcMain.handle(
    "permission:respond",
    (
      _event,
      {
        sessionId,
        requestId,
        response,
      }: { sessionId: string; requestId: string; response: PermissionResponse },
    ) => {
      const { pendingPermissions } = requireLive(sessionId);
      const resolve = pendingPermissions.get(requestId);
      if (resolve) {
        pendingPermissions.delete(requestId);
        resolve(response);
      }
    },
  );

  ipcMain.handle("history:list", () => history.list());
  ipcMain.handle("history:delete", (_event, { id }: { id: string }) => history.delete(id));

  ipcMain.handle("dialog:pick-folder", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 640,
    minHeight: 480,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 17 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#101010" : "#ffffff",
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
    },
  });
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
  history = new HistoryStore(app.getPath("userData"));
  registerIpc();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", () => {
  for (const { session } of live.values()) void session.close().catch(() => undefined);
});
