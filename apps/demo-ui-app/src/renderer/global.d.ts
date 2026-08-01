import type { KleinApi } from "../shared/ipc.js";

declare global {
  interface Window {
    klein: KleinApi;
  }
}

export {};
