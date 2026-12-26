// The browser tools as ComputerService runs them: each call checks the site
// it is about to read or act on (blocked sites, the user's answer, a card the
// first time in a chat) before anything reaches the page, and then has the
// extension do it
// (browser-hub.ts). The service supplies the cards and the chat; this module
// knows the browser.

import { createHash } from "node:crypto";
import { access, constants, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { textResult, ToolError } from "./bridge-protocol.js";
import type { ToolResult } from "./bridge-protocol.js";
import type { AuditEntry } from "./audit.js";
import type { BrowserHub } from "./browser-hub.js";
import { blockedUrl, siteOf } from "./browser-sites.js";
import type { BrowserToolArgs, BrowserToolName } from "./browser-tools.js";

/** What a tab looks like to the agent. */
interface TabInfo {
  tab: number;
  url: string;
  title: string;
  loading?: boolean;
  active?: boolean;
}

/** What the extension says about an element before Klein acts on it. */
export interface PageElement {
  role: string;
  name: string;
  tag: string;
  type?: string;
  editable?: boolean;
  href?: string;
  form?: string;
}

interface Snapshot {
  tab: number;
  rev: number;
  url: string;
  title: string;
  scale: number;
  viewport: { width: number; height: number; scrollX: number; scrollY: number; pageHeight: number };
  elements: string[];
  more_elements?: number;
  text?: string;
  text_length?: number;
  text_next_offset?: number;
  screenshot?: { data: string; mimeType: string; width: number; height: number };
  screenshot_error?: string;
}

export interface BrowserCallContext {
  chat: { id: string; title: string };
  signal: AbortSignal;
  /** Facts for the audit log and the action log (CallNotes). */
  notes: { app?: string | undefined; appName?: string | undefined; decision?: string | undefined; approver?: AuditEntry["approver"] | undefined };
  /** Whether the agent may use this http(s) site; asks the user when nobody decided yet. Throws SITE_DENIED. */
  ensureSite(site: string, url: string, title?: string): Promise<void>;
  approveUpload(tab: number, origin: string, paths: string[]): Promise<boolean>;
  /** Throws when the call may no longer act (stopped, read-only). */
  mayAct(): void;
  setLastAction(text: string): void;
}

const tabId = (id: number) => `t${id}`;

/** Chrome accepts missing paths as empty files. Check the whole selection
 * first and show the user the actual paths, including any symlink targets. */
async function uploadFile(path: string) {
  if (!isAbsolute(path)) throw new ToolError("INVALID_ARGUMENT", "use absolute file paths on this computer");
  try {
    const resolved = await realpath(path);
    const info = await stat(resolved);
    if (info.isFile()) {
      await access(resolved, constants.R_OK);
      return { path: resolved, dev: info.dev, ino: info.ino, mtime: info.mtimeMs, size: info.size };
    }
  } catch {
    // Report missing and inaccessible files alike.
  }
  throw new ToolError("INVALID_ARGUMENT", `${JSON.stringify(path)} must be a readable regular file on this computer.`);
}

function label(element: PageElement | undefined): string {
  if (!element) return "the page";
  return element.name ? `"${element.name.length > 50 ? `${element.name.slice(0, 49)}…` : element.name}"` : element.role;
}

interface PrevRead {
  rev: number;
  url: string;
  elements: Map<string, string>;
  text?: string;
  screenshotHash?: string;
  screenshotRev?: number;
}

function elementKey(line: string, index: number): string {
  const match = /^(r\d+)\s/.exec(line);
  return match ? match[1]! : `h:${index}:${line}`;
}

function indexElements(lines: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    map.set(elementKey(line, i), line);
  }
  return map;
}

function diffTextLines(prevText: string, nextText: string): string[] | undefined {
  const prevLines = prevText.split("\n");
  const nextLines = nextText.split("\n");
  const prevCounts = new Map<string, number>();
  for (const line of prevLines) prevCounts.set(line, (prevCounts.get(line) ?? 0) + 1);
  const nextCounts = new Map<string, number>();
  for (const line of nextLines) nextCounts.set(line, (nextCounts.get(line) ?? 0) + 1);
  const removed: string[] = [];
  for (const line of prevLines) {
    const n = nextCounts.get(line) ?? 0;
    if (n > 0) nextCounts.set(line, n - 1);
    else removed.push(`- ${line}`);
  }
  const added: string[] = [];
  for (const line of nextLines) {
    const p = prevCounts.get(line) ?? 0;
    if (p > 0) prevCounts.set(line, p - 1);
    else added.push(`+ ${line}`);
  }
  const diff = [...removed, ...added];
  const diffChars = diff.reduce((sum, l) => sum + l.length + 1, 0);
  // Only return a diff when it's meaningfully smaller than the full text.
  return diffChars < Math.floor(nextText.length * 0.55) ? diff : undefined;
}

export class BrowserRunner {
  readonly #hub: () => BrowserHub | undefined;
  readonly #reads = new Map<string, PrevRead>();

  constructor(hub: () => BrowserHub | undefined) {
    this.#hub = hub;
  }

  /** Forget cached page diffs for a closed chat. */
  clearChat(chatId: string): void {
    const prefix = `${chatId}:`;
    for (const key of this.#reads.keys()) {
      if (key.startsWith(prefix)) this.#reads.delete(key);
    }
  }

  #call<T>(ctx: BrowserCallContext, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const hub = this.#hub();
    if (!hub) {
      return Promise.reject(
        new ToolError("BROWSER_NOT_CONNECTED", "Klein's browser connection is not running (another Klein may have it). Check Settings > Computer use > Your browser."),
      );
    }
    return hub.call<T>(method, { chat: ctx.chat, ...params }, ctx.signal, timeoutMs);
  }

  /** The site of what the tab shows, checked: blocked pages refused, the user asked when needed. */
  async #checkTab(ctx: BrowserCallContext, tab: number): Promise<{ info: TabInfo; site: string | undefined }> {
    const info = await this.#call<TabInfo>(ctx, "tabs.info", { tab });
    const site = await this.#checkUrl(ctx, info.url, info.title);
    return { info, site };
  }

  /** The site of a URL the agent is about to open or act on; undefined for about:blank. */
  async #checkUrl(ctx: BrowserCallContext, url: string, title?: string): Promise<string | undefined> {
    if (url === "" || url === "about:blank") return undefined;
    const blocked = blockedUrl(url);
    if (blocked) {
      ctx.notes.decision = "blocked";
      ctx.notes.approver = "policy";
      throw new ToolError("SITE_BLOCKED", `${blocked}. Do not try to reach it another way.`);
    }
    const site = siteOf(url)!;
    ctx.notes.app = site;
    ctx.notes.appName = site;
    await ctx.ensureSite(site, url, title);
    return site;
  }

  async #preview(ctx: BrowserCallContext, tab: number): Promise<string | undefined> {
    try {
      const shot = await this.#call<{ data: string }>(ctx, "page.screenshot", { tab }, 10_000);
      return shot.data;
    } catch {
      return undefined;
    }
  }

  async run(ctx: BrowserCallContext, tool: BrowserToolName, args: BrowserToolArgs[BrowserToolName]): Promise<ToolResult> {
    switch (tool) {
      case "browser_tabs": {
        const hub = this.#hub();
        const connection = hub?.connections()[0];
        if (!hub || !connection) {
          return textResult({
            connected: false,
            note: "The user's browser is not connected: the Klein extension is not installed or not running. The user sets it up in Klein's Settings > Computer use > Your browser. Until then, ask the user before using a browser on your agent desktop (launch_app) instead.",
          });
        }
        const { all } = args as BrowserToolArgs["browser_tabs"];
        const listed = await this.#call<{ tabs: TabInfo[]; user_tabs?: TabInfo[] }>(ctx, "tabs.list", { all });
        const tabs = listed.tabs.map((tab) => ({ ...tab, tab: tabId(tab.tab) }));
        return textResult({
          connected: true,
          browser: connection.browser,
          tabs,
          ...(listed.user_tabs ? { user_tabs: listed.user_tabs.map((tab) => ({ ...tab, tab: tabId(tab.tab) })), note: "user_tabs are the user's own: you can only read their URL and title here." } : {}),
        });
      }
      case "browser_open": {
        const { url, show } = args as BrowserToolArgs["browser_open"];
        const site = await this.#checkUrl(ctx, url);
        ctx.mayAct();
        const tab = await this.#call<TabInfo>(ctx, "tabs.open", { url, ...(show ? { active: true } : {}) }, 45_000);
        ctx.setLastAction(`Opened ${site ?? "a tab"} in your browser`);
        const landed = siteOf(tab.url);
        return textResult({
          ...tab,
          tab: tabId(tab.tab),
          note:
            landed && site && landed !== site
              ? `It went on to ${landed} (a redirect: a login page, perhaps). Call browser_read to see it; if it asks you to sign in, call request_handoff with this tab.`
              : "Call browser_read to see the page.",
        });
      }
      case "browser_navigate": {
        const nav = args as BrowserToolArgs["browser_navigate"];
        if (nav.url !== undefined) await this.#checkUrl(ctx, nav.url);
        else await this.#checkTab(ctx, nav.tab);
        ctx.mayAct();
        const tab = await this.#call<TabInfo>(ctx, "tabs.navigate", { tab: nav.tab, ...(nav.url ? { url: nav.url } : { action: nav.action }) }, 45_000);
        this.#reads.delete(`${ctx.chat.id}:${nav.tab}`);
        ctx.setLastAction(nav.url ? `Went to ${siteOf(nav.url) ?? "a page"}` : `Went ${nav.action}`);
        return textResult({ ...tab, tab: tabId(tab.tab) });
      }
      case "browser_read": {
        const read = args as BrowserToolArgs["browser_read"];
        const { site } = await this.#checkTab(ctx, read.tab);
        const page = await this.#call<Snapshot>(
          ctx,
          "page.read",
          {
            tab: read.tab,
            text: read.include_text,
            screenshot: read.include_screenshot,
            textOffset: read.text_offset,
            maxText: read.max_text,
            ...(read.query ? { query: read.query } : {}),
          },
          30_000,
        );
        // The page moved on to another site while it was read (a redirect): what it says is the new site's.
        const now = siteOf(page.url);
        if (now && now !== site) await this.#checkUrl(ctx, page.url, page.title);
        ctx.setLastAction(`Read ${now ?? site ?? "a page"}`);

        const key = `${ctx.chat.id}:${read.tab}`;
        const prev = this.#reads.get(key);
        const sameUrl = prev !== undefined && prev.url === page.url;
        const shotHash = page.screenshot ? createHash("sha256").update(page.screenshot.data).digest("hex") : undefined;
        const screenshotUnchanged =
          read.diff !== false && sameUrl && shotHash !== undefined && prev.screenshotHash === shotHash;
        const useDiff = read.diff !== false && sameUrl && !read.query && read.text_offset === 0;

        if (!read.query && read.text_offset === 0) {
          const nextPrev: PrevRead = {
            rev: page.rev,
            url: page.url,
            elements: indexElements(page.elements),
            ...(page.text !== undefined
              ? { text: page.text }
              : sameUrl && prev.text !== undefined
                ? { text: prev.text }
                : {}),
            ...(shotHash !== undefined
              ? {
                  screenshotHash: shotHash,
                  screenshotRev: screenshotUnchanged ? (prev.screenshotRev ?? prev.rev) : page.rev,
                }
              : sameUrl && prev.screenshotHash !== undefined
                ? { screenshotHash: prev.screenshotHash, ...(prev.screenshotRev !== undefined ? { screenshotRev: prev.screenshotRev } : {}) }
                : {}),
          };
          this.#reads.set(key, nextPrev);
        }

        const images =
          page.screenshot && !screenshotUnchanged
            ? [{ data: page.screenshot.data, mimeType: page.screenshot.mimeType }]
            : [];
        return textResult(
          formatSnapshot(page, useDiff ? prev : undefined, screenshotUnchanged ? (prev.screenshotRev ?? prev.rev) : undefined),
          images,
        );
      }
      case "browser_extract": {
        const read = args as BrowserToolArgs["browser_extract"];
        const { info, site } = await this.#checkTab(ctx, read.tab);
        if (!site) throw new ToolError("SITE_BLOCKED", "Read an http or https page.");
        const data = await this.#call<{ url: string }>(ctx, "page.extract", { ...read, url: info.url });
        if (data.url !== info.url) throw new ToolError("STALE_ELEMENT", "The page changed. Read it again.");
        ctx.setLastAction(`Read ${read.kind} on ${site}`);
        return textResult(data);
      }
      case "browser_hover":
      case "browser_drag": {
        const move = args as BrowserToolArgs["browser_hover" | "browser_drag"];
        const { info, site } = await this.#checkTab(ctx, move.tab);
        if (!site) throw new ToolError("SITE_BLOCKED", "Choose an http or https page.");
        ctx.mayAct();
        await this.#call(ctx, "page.pointer", { ...move, url: info.url, drag: tool === "browser_drag" });
        ctx.setLastAction(`${tool === "browser_drag" ? "Dragged" : "Hovered"} on ${site}`);
        return textResult({ ok: true });
      }
      case "browser_click": {
        const click = args as BrowserToolArgs["browser_click"];
        const { site } = await this.#checkTab(ctx, click.tab);
        ctx.mayAct();
        const target = await this.#call<{ x: number; y: number; info?: PageElement; ref?: string }>(ctx, "page.target", {
          tab: click.tab,
          ...(click.ref ? { ref: click.ref } : { x: click.x, y: click.y }),
        });
        await this.#call(ctx, "page.click", { tab: click.tab, x: target.x, y: target.y, button: click.button, count: click.count, ...(target.ref ? { ref: target.ref } : {}) });
        ctx.setLastAction(`Clicked ${label(target.info)} on ${site ?? "a page"}`);
        return textResult({ ok: true, clicked: target.info ? `${target.ref ?? ""} ${target.info.role} ${label(target.info)}`.trim() : "a point" });
      }
      case "browser_type": {
        const type = args as BrowserToolArgs["browser_type"];
        const { site } = await this.#checkTab(ctx, type.tab);
        ctx.mayAct();
        const focused = await this.#call<{ info?: PageElement; ref?: string }>(ctx, "page.focus", { tab: type.tab, replace: type.replace, ...(type.ref ? { ref: type.ref } : {}) });
        const field = focused.info;
        if (!field) throw new ToolError("INVALID_ARGUMENT", "nothing on the page has the focus to type into; name the field with ref.");
        if (!field.editable) throw new ToolError("INVALID_ARGUMENT", `${focused.ref ?? "that element"} (${field.role}) is not a field you can type into; click a text field first, or name one with ref.`);
        await this.#call(ctx, "page.insert", { tab: type.tab, text: type.text, replace: type.replace, ...(focused.ref ? { ref: focused.ref } : {}) });
        if (type.submit) {
          ctx.mayAct();
          await this.#call(ctx, "page.keys", { tab: type.tab, keys: ["Return"] });
        }
        ctx.setLastAction(`Typed on ${site ?? "a page"}`);
        return textResult({ ok: true });
      }
      case "browser_press_key": {
        const press = args as BrowserToolArgs["browser_press_key"];
        const { site } = await this.#checkTab(ctx, press.tab);
        ctx.mayAct();
        await this.#call(ctx, "page.keys", { tab: press.tab, keys: press.keys });
        ctx.setLastAction(`Pressed ${press.keys.join(" ")} on ${site ?? "a page"}`);
        return textResult({ ok: true });
      }
      case "browser_scroll": {
        const scroll = args as BrowserToolArgs["browser_scroll"];
        const { site } = await this.#checkTab(ctx, scroll.tab);
        ctx.mayAct();
        const result = await this.#call<{ moved?: boolean; scrollY?: number }>(ctx, "page.scroll", {
          tab: scroll.tab,
          dx: scroll.dx,
          dy: scroll.dy,
          ...(scroll.ref ? { ref: scroll.ref } : scroll.x !== undefined ? { x: scroll.x, y: scroll.y } : {}),
        });
        ctx.setLastAction(`Scrolled on ${site ?? "a page"}`);
        return textResult({ ok: true, ...(result.moved === false ? { note: "Nothing moved: that end of the page (or of the area) was reached already." } : {}) });
      }
      case "browser_select": {
        const choose = args as BrowserToolArgs["browser_select"];
        const { site } = await this.#checkTab(ctx, choose.tab);
        ctx.mayAct();
        const result = await this.#call<{ selected?: string }>(ctx, "page.select", { tab: choose.tab, ref: choose.ref, value: choose.value });
        ctx.setLastAction(`Chose "${result.selected ?? choose.value}" on ${site ?? "a page"}`);
        return textResult({ ok: true, ...(result.selected ? { selected: result.selected } : {}) });
      }
      case "browser_upload": {
        const { tab, ref, paths } = args as BrowserToolArgs["browser_upload"];
        const { info, site } = await this.#checkTab(ctx, tab);
        if (!site) throw new ToolError("SITE_BLOCKED", "choose a file input on an http or https page.");
        ctx.mayAct();
        const selection = await Promise.all(paths.map(uploadFile));
        const files = selection.map((file) => file.path);
        const target = { tab, ref, url: info.url, count: files.length };
        const { context } = await this.#call<{ context: string }>(ctx, "page.uploadTarget", target);
        if (!(await ctx.approveUpload(tab, new URL(info.url).origin, files))) {
          throw new ToolError("SITE_DENIED", "the user declined to share these files. Do not retry the upload.");
        }
        // A file may have been edited or replaced while the card was open.
        await Promise.all(selection.map(async (file) => {
          const now = await uploadFile(file.path);
          if (now.path !== file.path || now.dev !== file.dev || now.ino !== file.ino || now.mtime !== file.mtime || now.size !== file.size) {
            throw new ToolError("INVALID_ARGUMENT", "a file changed during approval. Check the files before requesting another upload.");
          }
        }));
        await ctx.ensureSite(site, info.url, info.title);
        ctx.mayAct();
        await this.#call(ctx, "page.upload", { ...target, context, files });
        ctx.setLastAction(`Attached ${files.length === 1 ? "1 file" : `${files.length} files`} on ${site}`);
        return textResult({ ok: true, attached: files.length, note: "The page can now read the files. Call browser_read to check the result before any further action." });
      }
      case "browser_wait": {
        const wait = args as BrowserToolArgs["browser_wait"];
        const result = await this.#call<Record<string, unknown>>(
          ctx,
          "page.wait",
          { tab: wait.tab, ms: wait.ms, ...(wait.text ? { text: wait.text } : {}), ...(wait.url_contains ? { url: wait.url_contains } : {}) },
          wait.ms + 15_000,
        );
        return textResult(result);
      }
      case "browser_close_tab": {
        const close = args as BrowserToolArgs["browser_close_tab"];
        ctx.mayAct();
        await this.#call(ctx, "tabs.close", { tab: close.tab });
        this.#reads.delete(`${ctx.chat.id}:${close.tab}`);
        ctx.setLastAction("Closed a tab in your browser");
        return textResult({ closed: true });
      }
    }
  }

  /** A small screenshot of one of the chat's tabs and what it shows, for a card. */
  async cardTab(ctx: BrowserCallContext, tab: number): Promise<{ tab: TabInfo & { id: string }; preview?: string } | undefined> {
    try {
      const info = await this.#call<TabInfo>(ctx, "tabs.info", { tab });
      const preview = await this.#preview(ctx, tab);
      return { tab: { ...info, id: tabId(info.tab) }, ...(preview ? { preview } : {}) };
    } catch (error) {
      if (error instanceof ToolError && (error.code === "NO_SUCH_TAB" || error.code === "BROWSER_NOT_CONNECTED")) throw error;
      return undefined;
    }
  }
}

/** A read of a page, for the model: what it is, its elements, and its text (or a compact diff against `prev`). */
export function formatSnapshot(page: Snapshot, prev?: PrevRead, screenshotUnchangedSinceRev?: number): string {
  const lines: string[] = [];
  lines.push(`tab ${tabId(page.tab)} · ${page.url}${page.title ? ` · ${JSON.stringify(page.title)}` : ""}`);
  const { viewport } = page;
  const below = Math.max(0, viewport.pageHeight - viewport.scrollY - viewport.height);
  const shotNote =
    screenshotUnchangedSinceRev !== undefined
      ? ` · screenshot unchanged since rev ${screenshotUnchangedSinceRev}`
      : page.screenshot
        ? ` · screenshot ${page.screenshot.width}x${page.screenshot.height} (coordinates are its pixels)`
        : page.screenshot_error
          ? ` · no screenshot: ${page.screenshot_error}`
          : "";
  lines.push(
    `viewport ${viewport.width}x${viewport.height} CSS px, scrolled ${viewport.scrollY} of ${viewport.pageHeight}${below > 0 ? ` (${below} more below)` : ""}${shotNote}`,
  );
  lines.push(`rev ${page.rev}`);
  lines.push("");

  let wroteElementsDiff = false;
  if (prev !== undefined) {
    const nextMap = indexElements(page.elements);
    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [k, line] of nextMap) {
      const old = prev.elements.get(k);
      if (old === undefined) added.push(`+ ${line}`);
      else if (old !== line) changed.push(`~ ${line}`);
    }
    for (const [k, old] of prev.elements) {
      if (!nextMap.has(k)) removed.push(`- ${old}`);
    }
    const delta = added.length + changed.length + removed.length;
    if (delta === 0) {
      lines.push(`elements: (unchanged since rev ${prev.rev})`);
      wroteElementsDiff = true;
    } else if (delta < Math.ceil(Math.max(1, page.elements.length) * 0.65)) {
      lines.push(`elements (diff from rev ${prev.rev}: +${added.length} ~${changed.length} -${removed.length}; pass diff:false for all ${page.elements.length}):`);
      lines.push(...added, ...changed, ...removed);
      wroteElementsDiff = true;
    }
  }
  if (!wroteElementsDiff) {
    lines.push(`elements (${page.elements.length}${page.more_elements ? `, ${page.more_elements} more: narrow it down with query` : ""}):`);
    lines.push(...(page.elements.length ? page.elements : ["(none visible)"]));
  }

  if (page.text !== undefined) {
    lines.push("");
    if (prev?.text !== undefined && page.text === prev.text) {
      lines.push(`text: (unchanged since rev ${prev.rev})`);
    } else {
      const textDiff = prev?.text !== undefined && page.text.length > 0 ? diffTextLines(prev.text, page.text) : undefined;
      if (textDiff !== undefined) {
        lines.push(`text (diff from rev ${prev!.rev}; pass diff:false for full):`);
        lines.push(...textDiff);
      } else {
        const end = (page.text_next_offset ?? page.text_length ?? page.text.length) as number;
        const start = end - page.text.length;
        lines.push(
          page.text_length !== undefined && page.text_length > page.text.length
            ? `text (characters ${start}-${end} of ${page.text_length}${page.text_next_offset !== undefined ? `; read on with text_offset ${page.text_next_offset}` : ""}):`
            : "text:",
        );
        lines.push(page.text || "(none)");
      }
    }
  }
  return lines.join("\n");
}
