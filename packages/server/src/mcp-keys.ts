import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PermissionMode } from "@klein-kit/core";
import type { McpKeyInfo } from "@klein-kit/protocol";
import { OpError } from "./op-error.js";
import { parsePermissionMode } from "./policy.js";

/** What the MCP host persists. Keys are kept as SHA-256 hashes only. */
export interface McpConfig {
  enabled: boolean;
  publicUrl?: string;
  keys: Array<McpKeyInfo & { hash: string }>;
}

/**
 * Where the MCP host keeps its config. `load` is called before every
 * operation, so a store that notices outside changes (another process editing
 * the file) makes them take effect without a restart.
 */
export interface McpStore {
  load(): McpConfig;
  save(config: McpConfig): void;
  /**
   * Read the latest config, change it, and save it in one step. Stores shared
   * with other processes implement it so a write never undoes theirs (a key
   * created by `klein mcp create-key` while the server records a key's use).
   */
  update?(change: (config: McpConfig) => McpConfig): McpConfig;
}

/** Secrets look like `klein_` + 43 base64url chars (32 random bytes). */
const SECRET_PREFIX = "klein_";

/** Shown in key lists: enough to tell keys apart, far too little to guess one. */
const VISIBLE_PREFIX_LENGTH = SECRET_PREFIX.length + 6;

/** lastUsedAt is written at most this often per key. */
const LAST_USED_RESOLUTION_MS = 60_000;

const MAX_KEY_NAME_LENGTH = 60;

const MODE_ORDER: readonly PermissionMode[] = ["read-only", "ask", "accept-edits", "full-auto"];

/** True when `mode` is no more permissive than `ceiling`. */
export function modeWithin(mode: PermissionMode, ceiling: PermissionMode): boolean {
  return MODE_ORDER.indexOf(mode) <= MODE_ORDER.indexOf(ceiling);
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function emptyConfig(): McpConfig {
  return { enabled: false, keys: [] };
}

/** Accept only well-formed entries, so a hand-edited file can't smuggle in nonsense. */
function parseConfig(raw: unknown): McpConfig {
  if (typeof raw !== "object" || raw === null) return emptyConfig();
  const source = raw as Record<string, unknown>;
  const keys: McpConfig["keys"] = [];
  for (const entry of Array.isArray(source["keys"]) ? source["keys"] : []) {
    if (typeof entry !== "object" || entry === null) continue;
    const key = entry as Record<string, unknown>;
    if (
      typeof key["id"] !== "string" ||
      typeof key["hash"] !== "string" ||
      typeof key["name"] !== "string" ||
      typeof key["prefix"] !== "string" ||
      typeof key["createdAt"] !== "number" ||
      !MODE_ORDER.includes(key["maxMode"] as PermissionMode)
    ) {
      continue;
    }
    keys.push({
      id: key["id"],
      hash: key["hash"],
      name: key["name"],
      prefix: key["prefix"],
      maxMode: key["maxMode"] as PermissionMode,
      createdAt: key["createdAt"],
      ...(typeof key["lastUsedAt"] === "number" ? { lastUsedAt: key["lastUsedAt"] } : {}),
    });
  }
  return {
    enabled: source["enabled"] === true,
    ...(typeof source["publicUrl"] === "string" && source["publicUrl"] ? { publicUrl: source["publicUrl"] } : {}),
    keys,
  };
}

/** Keeps the config in memory only (tests, embedders that persist elsewhere). */
export function memoryMcpStore(initial?: Partial<McpConfig>): McpStore {
  let config: McpConfig = { ...emptyConfig(), ...initial };
  return {
    load: () => config,
    save: (next) => {
      config = next;
    },
    update: (change) => {
      config = change(config);
      return config;
    },
  };
}

/**
 * A JSON file (mode 0600). Re-read whenever its mtime changes, so
 * `klein mcp` commands reach a server that is already running.
 */
export function fileMcpStore(path: string): McpStore {
  let cached: McpConfig | undefined;
  let cachedMtime = -1;
  const mtime = (): number => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  };
  const read = (): McpConfig => {
    const current = mtime();
    let config: McpConfig;
    try {
      config = parseConfig(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      config = emptyConfig();
    }
    cached = config;
    cachedMtime = current;
    return config;
  };
  const save = (config: McpConfig): void => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Unique per write: two processes never share a temp file.
    const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
    cached = config;
    cachedMtime = mtime();
  };
  return {
    load: () => {
      if (cached !== undefined && mtime() === cachedMtime) return cached;
      return read();
    },
    save,
    // Always from disk, never the cache: an mtime that didn't move (coarse
    // clocks, a quick second write) must not hide another process's change.
    update: (change) => {
      const next = change(read());
      save(next);
      return next;
    },
  };
}

function publicInfo(key: McpConfig["keys"][number]): McpKeyInfo {
  const { hash: _hash, ...info } = key;
  return info;
}

/** API keys and the on/off switch for a server's MCP endpoint. */
export class McpKeyring {
  #store: McpStore;

  constructor(store: McpStore) {
    this.#store = store;
  }

  /** Change the latest config and save it, without undoing a concurrent writer's change. */
  #update(change: (config: McpConfig) => McpConfig): void {
    if (this.#store.update !== undefined) {
      this.#store.update(change);
      return;
    }
    this.#store.save(change(this.#store.load()));
  }

  get enabled(): boolean {
    return this.#store.load().enabled;
  }

  get publicUrl(): string | undefined {
    return this.#store.load().publicUrl;
  }

  keys(): McpKeyInfo[] {
    return this.#store.load().keys.map(publicInfo);
  }

  configure(patch: { enabled?: boolean; publicUrl?: string | null }): void {
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
      throw new OpError("BAD_REQUEST", "enabled must be a boolean");
    }
    let publicUrl: string | undefined | null; // null: clear it.
    if (patch.publicUrl !== undefined) {
      const trimmed = typeof patch.publicUrl === "string" ? patch.publicUrl.trim() : "";
      if (trimmed === "") {
        publicUrl = null;
      } else {
        let parsed: URL;
        try {
          parsed = new URL(trimmed);
        } catch {
          throw new OpError("BAD_REQUEST", "public URL must be an absolute http(s) URL");
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new OpError("BAD_REQUEST", "public URL must be an absolute http(s) URL");
        }
        publicUrl = parsed.toString();
      }
    }
    this.#update((current) => {
      const config = { ...current };
      if (patch.enabled !== undefined) config.enabled = patch.enabled;
      if (publicUrl === null) delete config.publicUrl;
      else if (publicUrl !== undefined) config.publicUrl = publicUrl;
      return config;
    });
  }

  /** Mint a key; the secret is returned here and nowhere else. */
  create(name: unknown, maxMode: unknown = "accept-edits"): { key: McpKeyInfo; secret: string } {
    const trimmed = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
    if (trimmed === "") throw new OpError("BAD_REQUEST", "a key needs a name");
    if (trimmed.length > MAX_KEY_NAME_LENGTH) {
      throw new OpError("BAD_REQUEST", `key names are at most ${MAX_KEY_NAME_LENGTH} characters`);
    }
    const mode = parsePermissionMode(maxMode);
    const secret = `${SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
    const key = {
      id: randomUUID(),
      name: trimmed,
      prefix: secret.slice(0, VISIBLE_PREFIX_LENGTH),
      maxMode: mode,
      createdAt: Date.now(),
      hash: hashSecret(secret),
    };
    this.#update((config) => ({ ...config, keys: [...config.keys, key] }));
    return { key: publicInfo(key), secret };
  }

  revoke(keyId: string): void {
    if (!this.#store.load().keys.some((key) => key.id === keyId)) throw new OpError("NOT_FOUND", `unknown key "${keyId}"`);
    this.#update((config) => ({ ...config, keys: config.keys.filter((key) => key.id !== keyId) }));
  }

  /**
   * The key a presented secret belongs to, if any. Lookup is by hash, so
   * nothing compares secrets byte by byte.
   */
  authenticate(secret: string): McpKeyInfo | undefined {
    if (!secret.startsWith(SECRET_PREFIX)) return undefined;
    const hash = hashSecret(secret);
    const config = this.#store.load();
    const found = config.keys.find((key) => key.hash === hash);
    if (found === undefined) return undefined;
    const now = Date.now();
    if (found.lastUsedAt === undefined || now - found.lastUsedAt >= LAST_USED_RESOLUTION_MS) {
      try {
        // Only this key's lastUsedAt changes, on the config as it is on disk now.
        this.#update((latest) => ({
          ...latest,
          keys: latest.keys.map((key) => (key.id === found.id ? { ...key, lastUsedAt: now } : key)),
        }));
      } catch {
        // Bookkeeping only; a read-only config never blocks a request.
      }
    }
    return publicInfo(found);
  }
}
