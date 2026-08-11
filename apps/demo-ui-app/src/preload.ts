import { contextBridge, ipcRenderer } from "electron";
import type { PermissionMode, PermissionResponse } from "@klein-kit/core";
import type {
  AddServerRequest,
  ConnectionInfo,
  EventEnvelope,
  KleinApi,
  Layout,
  MenuCommand,
  ProjectColor,
  StartSessionRequest,
} from "./shared/ipc.js";

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_: unknown, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api: KleinApi = {
  bootstrap: () => ipcRenderer.invoke("app:bootstrap"),
  detectProviders: (connectionId: string) =>
    ipcRenderer.invoke("providers:detect", { connectionId }),

  addProject: () => ipcRenderer.invoke("projects:add"),
  renameProject: (id: string, name: string) => ipcRenderer.invoke("projects:rename", { id, name }),
  recolorProject: (id: string, color: ProjectColor) =>
    ipcRenderer.invoke("projects:recolor", { id, color }),
  deleteProject: (id: string) => ipcRenderer.invoke("projects:delete", { id }),

  listChats: () => ipcRenderer.invoke("chats:list"),
  searchChats: (query: string) => ipcRenderer.invoke("chats:search", { query }),
  renameChat: (id: string, title: string) => ipcRenderer.invoke("chats:rename", { id, title }),
  deleteChat: (id: string) => ipcRenderer.invoke("chats:delete", { id }),

  addServer: (request: AddServerRequest) => ipcRenderer.invoke("servers:add", request),
  removeServer: (id: string) => ipcRenderer.invoke("servers:remove", { id }),
  reconnectServer: (id: string) => ipcRenderer.invoke("servers:reconnect", { id }),

  startSession: (request: StartSessionRequest) => ipcRenderer.invoke("session:start", request),
  prompt: (sessionId: string, text: string) =>
    ipcRenderer.invoke("session:prompt", { sessionId, text }),
  interrupt: (sessionId: string) => ipcRenderer.invoke("session:interrupt", { sessionId }),
  closeSession: (sessionId: string) => ipcRenderer.invoke("session:close", { sessionId }),
  setPermissionMode: (sessionId: string, mode: PermissionMode) =>
    ipcRenderer.invoke("session:set-mode", { sessionId, mode }),
  setModel: (sessionId: string, model: string) =>
    ipcRenderer.invoke("session:set-model", { sessionId, model }),
  listModels: (sessionId: string) => ipcRenderer.invoke("session:list-models", { sessionId }),
  respondPermission: (sessionId: string, requestId: string, response: PermissionResponse) =>
    ipcRenderer.invoke("permission:respond", { sessionId, requestId, response }),

  saveLayout: (layout: Layout) => ipcRenderer.invoke("layout:save", layout),

  onEvent: (listener: (envelope: EventEnvelope) => void) =>
    subscribe<EventEnvelope>("klein:event", listener),
  onConnection: (listener: (info: ConnectionInfo) => void) =>
    subscribe<ConnectionInfo>("klein:connection", listener),
  onMenuCommand: (listener: (command: MenuCommand) => void) =>
    subscribe<MenuCommand>("klein:menu", listener),
};

contextBridge.exposeInMainWorld("klein", api);
