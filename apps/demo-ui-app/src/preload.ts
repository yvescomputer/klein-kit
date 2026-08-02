import { contextBridge, ipcRenderer } from "electron";
import type { PermissionMode, PermissionResponse } from "@klein-kit/core";
import type { EventEnvelope, KleinApi, StartSessionRequest } from "./shared/ipc.js";

const api: KleinApi = {
  appInfo: () => ipcRenderer.invoke("app:info"),
  detectProviders: () => ipcRenderer.invoke("providers:detect"),
  startSession: (request: StartSessionRequest) => ipcRenderer.invoke("session:start", request),
  prompt: (sessionId: string, text: string) =>
    ipcRenderer.invoke("session:prompt", { sessionId, text }),
  interrupt: (sessionId: string) => ipcRenderer.invoke("session:interrupt", { sessionId }),
  closeSession: (sessionId: string) => ipcRenderer.invoke("session:close", { sessionId }),
  setPermissionMode: (sessionId: string, mode: PermissionMode) =>
    ipcRenderer.invoke("session:set-mode", { sessionId, mode }),
  setModel: (sessionId: string, model: string) =>
    ipcRenderer.invoke("session:set-model", { sessionId, model }),
  respondPermission: (sessionId: string, requestId: string, response: PermissionResponse) =>
    ipcRenderer.invoke("permission:respond", { sessionId, requestId, response }),
  listHistory: () => ipcRenderer.invoke("history:list"),
  deleteHistory: (id: string) => ipcRenderer.invoke("history:delete", { id }),
  pickFolder: () => ipcRenderer.invoke("dialog:pick-folder"),
  onEvent: (listener: (envelope: EventEnvelope) => void) => {
    const handler = (_: unknown, envelope: EventEnvelope) => listener(envelope);
    ipcRenderer.on("klein:event", handler);
    return () => ipcRenderer.removeListener("klein:event", handler);
  },
};

contextBridge.exposeInMainWorld("klein", api);
