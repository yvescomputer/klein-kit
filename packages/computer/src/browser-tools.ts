// The browser tools: the agent working in the user's own browser (Chromium,
// Chrome, Brave...) through the Klein extension, with the user's logins, in a
// tab group of its chat's own. What the agent sees in tools/list and the
// argument checks Klein runs before anything reaches the browser. No Node
// imports: the MCP server bundles this.

import { ToolError } from "./bridge-protocol.js";
import type { JsonSchema, ToolDefinition } from "./tools.js";

export const BROWSER_INSTRUCTIONS = [
  "Web: use browser_* (user's signed-in browser, chat tab group, background unless show:true; act only on own tabs; never shell/xdg-open or read profiles). Loop: browser_read (rN refs, text, JPEG; diffs on repeat reads) -> action -> browser_read. Uploads: browser_read(query:'type=file') -> browser_upload. Login/CAPTCHA: request_handoff(tab).",
].join("\n");

export const BROWSER_TOOL_NAMES = [
  "browser_tabs",
  "browser_open",
  "browser_navigate",
  "browser_read",
  "browser_extract",
  "browser_click",
  "browser_hover",
  "browser_drag",
  "browser_type",
  "browser_press_key",
  "browser_scroll",
  "browser_select",
  "browser_upload",
  "browser_wait",
  "browser_close_tab",
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export function isBrowserToolName(name: string): name is BrowserToolName {
  return (BROWSER_TOOL_NAMES as readonly string[]).includes(name);
}

/** Browser tools that change something; a read-only chat may not use them. */
export const BROWSER_ACTING_TOOLS: ReadonlySet<BrowserToolName> = new Set([
  "browser_open",
  "browser_navigate",
  "browser_click",
  "browser_hover",
  "browser_drag",
  "browser_type",
  "browser_press_key",
  "browser_scroll",
  "browser_select",
  "browser_upload",
  "browser_close_tab",
]);

export const MAX_BROWSER_TEXT = 10_000;
export const MAX_BROWSER_WAIT_MS = 15_000;
export const MAX_READ_TEXT = 30_000;
const MAX_UPLOAD_FILES = 20;
const MAX_UPLOAD_PATH = 4096;

/** t<chrome tab id>. */
export const TAB_ID = /^t[0-9]{1,10}$/;
/** r<n>, from browser_read. */
export const REF = /^r[0-9]{1,7}$/;

/** The user's sentence that covers this call (see user-words.ts, which caps its length). */
export const ALLOWED_BY: JsonSchema = { type: "string" };

const tab: JsonSchema = { type: "string" };
const ref: JsonSchema = { type: "string", maxLength: 9 };
const coordinate = (): JsonSchema => ({ type: "integer", minimum: 0 });

export const BROWSER_TOOLS: readonly ToolDefinition<BrowserToolName>[] = [
  {
    name: "browser_tabs",
    title: "Browser tabs",
    description: "Extension status and your tabs (`tN`). `all:true` also lists user's tabs (read-only).",
    inputSchema: { type: "object", properties: { all: { type: "boolean" } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "browser_open",
    title: "Open page",
    description: "Open http(s) URL in a new tab in your group (`show:true` foregrounds). Returns tab id.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", maxLength: 8192 },
        show: { type: "boolean" },
        allowed_by: ALLOWED_BY,
      },
      required: ["url"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "browser_navigate",
    title: "Navigate",
    description: "Load `url` or run `action` (`back`/`forward`/`reload`) in tab.",
    inputSchema: {
      type: "object",
      properties: {
        tab,
        url: { type: "string", maxLength: 8192 },
        action: { type: "string", enum: ["back", "forward", "reload"] },
        allowed_by: ALLOWED_BY,
      },
      required: ["tab"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "browser_read",
    title: "Read page",
    description: "Read tab's elements (`rN` refs), text, and JPEG screenshot. Repeat reads return diffs unless `diff:false`. Use `include_screenshot:false` or `include_text:false` to skip.",
    inputSchema: {
      type: "object",
      properties: {
        tab,
        query: { type: "string", maxLength: 200 },
        include_text: { type: "boolean" },
        include_screenshot: { type: "boolean" },
        diff: { type: "boolean" },
        text_offset: { type: "integer", minimum: 0 },
        max_text: { type: "integer", minimum: 500, maximum: MAX_READ_TEXT },
        allowed_by: ALLOWED_BY,
      },
      required: ["tab"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "browser_extract",
    title: "Extract page data",
    description: "Paginated structured `links`, `rows`, `headings`, or `fields` (untrusted data; continue via `next_offset`).",
    inputSchema: {
      type: "object", required: ["tab", "kind"],
      properties: {
        tab, kind: { type: "string", enum: ["links", "rows", "headings", "fields"] },
        query: { type: "string", maxLength: 200 },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "browser_hover",
    title: "Hover",
    description: "Hover pointer over `ref` or `(x,y)` to reveal tooltips/menus.",
    inputSchema: { type: "object", required: ["tab"], properties: { tab, ref, x: coordinate(), y: coordinate() } },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "browser_drag",
    title: "Drag",
    description: "Drag left button from `(x,y)` to `(to_x,to_y)` in screenshot px.",
    inputSchema: {
      type: "object", required: ["tab", "x", "y", "to_x", "to_y"],
      properties: { tab, x: coordinate(), y: coordinate(), to_x: coordinate(), to_y: coordinate() },
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "browser_click",
    title: "Click",
    description: "Click `ref` (preferred) or `(x,y)` in tab.",
    inputSchema: {
      type: "object",
      properties: {
        tab,
        ref,
        x: coordinate(),
        y: coordinate(),
        button: { type: "string", enum: ["left", "right", "middle"] },
        count: { type: "integer", minimum: 1, maximum: 3 },
      },
      required: ["tab"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "browser_type",
    title: "Type",
    description: "Type into `ref` or focused field (`replace:true` clears; `submit:true` presses Return — confirm risky submits).",
    inputSchema: {
      type: "object",
      properties: {
        tab,
        text: { type: "string", maxLength: MAX_BROWSER_TEXT },
        ref,
        replace: { type: "boolean" },
        submit: { type: "boolean" },
      },
      required: ["tab", "text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "browser_press_key",
    title: "Press keys",
    description: 'Press space-separated key chords in tab (e.g. "Return", "ctrl+a BackSpace").',
    inputSchema: {
      type: "object",
      properties: { tab, keys: { type: "string", maxLength: 200 } },
      required: ["tab", "keys"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "browser_scroll",
    title: "Scroll",
    description: "Scroll page or area under `ref`/`(x,y)` (~100px/step; +dy down; ref alone scrolls into view).",
    inputSchema: {
      type: "object",
      properties: {
        tab,
        ref,
        x: coordinate(),
        y: coordinate(),
        dx: { type: "integer", minimum: -50, maximum: 50 },
        dy: { type: "integer", minimum: -50, maximum: 50 },
      },
      required: ["tab"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "browser_select",
    title: "Select option",
    description: "Select `<select>` option by text/value (for custom menus, click).",
    inputSchema: {
      type: "object",
      properties: { tab, ref, value: { type: "string", maxLength: 500 } },
      required: ["tab", "ref", "value"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "browser_upload",
    title: "Attach files",
    description: "Attach 1–20 absolute local file `paths` to `type=file` `ref` without native picker (asks unless `allowed_by`; doesn't submit).",
    inputSchema: {
      type: "object",
      properties: {
        tab,
        ref,
        paths: {
          type: "array",
          items: { type: "string", maxLength: MAX_UPLOAD_PATH },
          maxItems: MAX_UPLOAD_FILES,
        },
        allowed_by: ALLOWED_BY,
      },
      required: ["tab", "ref", "paths"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "browser_wait",
    title: "Wait",
    description: `Wait up to ${MAX_BROWSER_WAIT_MS}ms, or for \`text\` / \`url_contains\`.`,
    inputSchema: {
      type: "object",
      properties: {
        tab,
        ms: { type: "integer", minimum: 0, maximum: MAX_BROWSER_WAIT_MS },
        text: { type: "string", maxLength: 200 },
        url_contains: { type: "string", maxLength: 500 },
      },
      required: ["tab"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "browser_close_tab",
    title: "Close tab",
    description: "Close one of your tabs.",
    inputSchema: { type: "object", properties: { tab }, required: ["tab"] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

// ---------------------------------------------------------------------------
// Arguments

export interface BrowserToolArgs {
  browser_tabs: { all: boolean };
  browser_open: { url: string; show: boolean };
  browser_navigate: { tab: number; url?: string; action?: "back" | "forward" | "reload" };
  browser_read: { tab: number; query?: string; include_text: boolean; include_screenshot: boolean; diff: boolean; text_offset: number; max_text: number };
  browser_extract: { tab: number; kind: "links" | "rows" | "headings" | "fields"; query?: string; offset: number; limit: number };
  browser_hover: { tab: number; ref?: string; x?: number; y?: number };
  browser_drag: { tab: number; x: number; y: number; to_x: number; to_y: number };
  browser_click: { tab: number; ref?: string; x?: number; y?: number; button: "left" | "right" | "middle"; count: number };
  browser_type: { tab: number; text: string; ref?: string; replace: boolean; submit: boolean };
  browser_press_key: { tab: number; keys: string[] };
  browser_scroll: { tab: number; ref?: string; x?: number; y?: number; dx: number; dy: number };
  browser_select: { tab: number; ref: string; value: string };
  browser_upload: { tab: number; ref: string; paths: string[] };
  browser_wait: { tab: number; ms: number; text?: string; url_contains?: string };
  browser_close_tab: { tab: number };
}

type Args = Record<string, unknown>;

const invalid = (message: string) => new ToolError("INVALID_ARGUMENT", message);

function str(args: Args, key: string, max: number): string;
function str(args: Args, key: string, max: number, optional: true): string | undefined;
function str(args: Args, key: string, max: number, optional = false): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || (optional && value === "")) {
    if (optional) return undefined;
    throw invalid(`${key} is required`);
  }
  if (typeof value !== "string") throw invalid(`${key} must be a string`);
  if (value.length > max) throw invalid(`${key} is longer than ${max} characters`);
  return value;
}

function int(args: Args, key: string, min: number, max: number, fallback?: number): number {
  const value = args[key] ?? fallback;
  if (value === undefined) throw invalid(`${key} is required`);
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${key} must be a number`);
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) throw invalid(`${key} must be between ${min} and ${max}`);
  return rounded;
}

function optionalInt(args: Args, key: string, min: number, max: number): number | undefined {
  return args[key] === undefined || args[key] === null ? undefined : int(args, key, min, max);
}

function bool(args: Args, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") throw invalid(`${key} must be true or false`);
  return value;
}

function oneOf<T extends string>(args: Args, key: string, options: readonly T[], fallback?: T): T {
  const value = args[key] ?? fallback;
  if (value === undefined) throw invalid(`${key} is required`);
  if (typeof value !== "string" || !options.includes(value as T)) throw invalid(`${key} must be one of ${options.join(", ")}`);
  return value as T;
}

/** "t1234" (or the bare number) as the browser's tab id. */
export function tabNumber(value: unknown, key = "tab"): number {
  const text = typeof value === "number" ? `t${value}` : value;
  if (typeof text !== "string" || !TAB_ID.test(text.trim())) throw invalid(`${key} must be a tab id from browser_open or browser_tabs, e.g. "t1234"`);
  return Number(text.trim().slice(1));
}

function optionalRef(args: Args): string | undefined {
  const value = str(args, "ref", 9, true)?.trim();
  if (value !== undefined && !REF.test(value)) throw invalid('ref must be an element ref from browser_read, e.g. "r12"');
  return value;
}

function url(args: Args, key = "url"): string {
  const value = str(args, key, 8192).trim();
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`);
  } catch {
    throw invalid(`${key} is not a URL`);
  }
  return parsed.href;
}

/** A point, when both coordinates are given; one alone is an error. */
function point(args: Args): { x?: number; y?: number } {
  const x = optionalInt(args, "x", 0, 100_000);
  const y = optionalInt(args, "y", 0, 100_000);
  if ((x === undefined) !== (y === undefined)) throw invalid("give both x and y, or neither");
  return x === undefined ? {} : { x, y: y! };
}

/** Key chords as browser_press_key takes them: "ctrl+a BackSpace" is two. */
function keyChords(args: Args): string[] {
  const chords = str(args, "keys", 200)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (chords.length === 0) throw invalid("keys is empty");
  if (chords.length > 20) throw invalid("at most 20 chords at once");
  return chords;
}

export function parseBrowserToolArgs<T extends BrowserToolName>(tool: T, args: Args): BrowserToolArgs[T] {
  switch (tool) {
    case "browser_tabs":
      return { all: bool(args, "all", false) } as BrowserToolArgs[T];
    case "browser_open":
      return { url: url(args), show: bool(args, "show", false) } as BrowserToolArgs[T];
    case "browser_navigate": {
      const target = args["url"] === undefined || args["url"] === null || args["url"] === "" ? undefined : url(args);
      const action = args["action"] === undefined || args["action"] === null ? undefined : oneOf(args, "action", ["back", "forward", "reload"] as const);
      if ((target === undefined) === (action === undefined)) throw invalid("give either url or action");
      return { tab: tabNumber(args["tab"]), ...(target ? { url: target } : {}), ...(action ? { action } : {}) } as BrowserToolArgs[T];
    }
    case "browser_read": {
      const query = str(args, "query", 200, true);
      return {
        tab: tabNumber(args["tab"]),
        ...(query ? { query } : {}),
        include_text: bool(args, "include_text", true),
        include_screenshot: bool(args, "include_screenshot", true),
        diff: bool(args, "diff", true),
        text_offset: int(args, "text_offset", 0, 50_000_000, 0),
        max_text: int(args, "max_text", 500, MAX_READ_TEXT, 8000),
      } as BrowserToolArgs[T];
    }
    case "browser_extract": {
      const query = str(args, "query", 200, true)?.trim();
      return {
        tab: tabNumber(args["tab"]),
        kind: oneOf(args, "kind", ["links", "rows", "headings", "fields"] as const),
        ...(query ? { query } : {}),
        offset: int(args, "offset", 0, 50_000_000, 0),
        limit: int(args, "limit", 1, 100, 50),
      } as BrowserToolArgs[T];
    }
    case "browser_drag":
      return {
        tab: tabNumber(args["tab"]), x: int(args, "x", 0, 100_000), y: int(args, "y", 0, 100_000),
        to_x: int(args, "to_x", 0, 100_000), to_y: int(args, "to_y", 0, 100_000),
      } as BrowserToolArgs[T];
    case "browser_hover": {
      const element = optionalRef(args);
      const at = point(args);
      if ((element === undefined) === (at.x === undefined)) throw invalid("give a ref, or x and y");
      return { tab: tabNumber(args["tab"]), ...(element ? { ref: element } : at) } as BrowserToolArgs[T];
    }
    case "browser_click": {
      const element = optionalRef(args);
      const at = point(args);
      if (element === undefined && at.x === undefined) throw invalid("give a ref, or x and y");
      return {
        tab: tabNumber(args["tab"]),
        ...(element ? { ref: element } : at),
        button: oneOf(args, "button", ["left", "right", "middle"] as const, "left"),
        count: int(args, "count", 1, 3, 1),
      } as BrowserToolArgs[T];
    }
    case "browser_type": {
      const element = optionalRef(args);
      return {
        tab: tabNumber(args["tab"]),
        text: str(args, "text", MAX_BROWSER_TEXT),
        ...(element ? { ref: element } : {}),
        replace: bool(args, "replace", false),
        submit: bool(args, "submit", false),
      } as BrowserToolArgs[T];
    }
    case "browser_press_key":
      return { tab: tabNumber(args["tab"]), keys: keyChords(args) } as BrowserToolArgs[T];
    case "browser_scroll": {
      const element = optionalRef(args);
      return {
        tab: tabNumber(args["tab"]),
        ...(element ? { ref: element } : point(args)),
        dx: int(args, "dx", -50, 50, 0),
        dy: int(args, "dy", -50, 50, 0),
      } as BrowserToolArgs[T];
    }
    case "browser_select": {
      const element = optionalRef(args);
      if (!element) throw invalid("ref is required");
      return { tab: tabNumber(args["tab"]), ref: element, value: str(args, "value", 500) } as BrowserToolArgs[T];
    }
    case "browser_upload": {
      const element = optionalRef(args);
      if (!element) throw invalid("ref is required");
      const paths = args["paths"];
      if (!Array.isArray(paths) || !paths.length || paths.length > MAX_UPLOAD_FILES) throw invalid(`paths must list 1–${MAX_UPLOAD_FILES} files`);
      for (const path of paths) {
        if (typeof path !== "string" || path.length > MAX_UPLOAD_PATH || !/^(?:\/|[a-z]:[\\/])/i.test(path) || /[\0\r\n]/.test(path)) {
          throw invalid(`each file needs an absolute local path of at most ${MAX_UPLOAD_PATH} characters`);
        }
      }
      return { tab: tabNumber(args["tab"]), ref: element, paths: [...paths] } as BrowserToolArgs[T];
    }
    case "browser_wait": {
      const text = str(args, "text", 200, true);
      const contains = str(args, "url_contains", 500, true);
      return {
        tab: tabNumber(args["tab"]),
        ms: int(args, "ms", 0, MAX_BROWSER_WAIT_MS, text || contains ? 10_000 : 1000),
        ...(text ? { text } : {}),
        ...(contains ? { url_contains: contains } : {}),
      } as BrowserToolArgs[T];
    }
    case "browser_close_tab":
      return { tab: tabNumber(args["tab"]) } as BrowserToolArgs[T];
  }
  throw new ToolError("UNKNOWN_TOOL", `there is no tool called ${String(tool)}`);
}
