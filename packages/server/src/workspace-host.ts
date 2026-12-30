import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { IsolatedWorkspace, WorkspaceOps, WorkspaceSnapshot } from "@klein-kit/protocol";
import type { MachineHost } from "./machine-host.js";
import { OpError } from "./op-error.js";
import { folderContents, fileChunk } from "./workspace-files.js";
import { copyPaths, ignoredMatches, secretFiles } from "./ignored-files.js";
import { addWorktree, exclude, hasTree, MAX_PACK, oid, openStore, pack, readExtras, removeWorktree, requireValid, review, unpack, withProject, workingCopy, workingTree, writeExtras } from "./workspace-git.js";

type Params<K extends keyof WorkspaceOps> = WorkspaceOps[K]["params"];
type Result<K extends keyof WorkspaceOps> = WorkspaceOps[K]["result"];
export interface WorkspaceChannel {
  request<K extends keyof WorkspaceOps>(op: K, params: Params<K>): Promise<Result<K>>;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function checkId(id: string) {
  requireValid(typeof id === "string" && ID.test(id), "Invalid workspace or transfer id.");
}
function inside(root: string, path: string) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
const CHUNK = 512 * 1024;
/** What the host keeps about a worktree. Copies from before stores were repositories of their own and have none. */
interface HostWorkspace extends IsolatedWorkspace {
  store?: string;
}
const STORE = /^[0-9a-f]{64}$/;
function wire({ store: _store, ...workspace }: HostWorkspace): IsolatedWorkspace { return workspace; }

interface Transfer {
  parts: Buffer[];
  size: number;
  incoming: boolean;
  timer: NodeJS.Timeout;
}

/** Only unconsumed incoming chunks live here. They never name a file on disk. */
class Transfers {
  #data = new Map<string, Transfer>();
  #bytes = 0;

  delete(key: string) {
    const value = this.#data.get(key);
    if (value) {
      clearTimeout(value.timer);
      this.#data.delete(key);
      this.#bytes -= value.size;
    }
    return {};
  }

  clear() {
    for (const key of this.#data.keys()) this.delete(key);
  }

  add(key: string, data: Buffer, incoming: boolean, at: number) {
    checkId(key);
    const entry = this.#data.get(key);
    const size = (entry?.size ?? 0) + data.length;
    requireValid(!entry || entry.incoming === incoming, "Wrong transfer direction.");
    requireValid(at === (entry?.size ?? 0) && data.length && size <= MAX_PACK, "Unexpected chunk size or offset.");
    requireValid(this.#bytes + data.length <= MAX_PACK * 2 && (entry || this.#data.size < 32), "Too many concurrent transfers.");
    const timer = setTimeout(() => this.delete(key), 120_000);
    timer.unref();
    if (entry) clearTimeout(entry.timer);
    const parts = entry?.parts ?? [];
    parts.push(data);
    this.#data.set(key, { parts, size, incoming, timer });
    this.#bytes += data.length;
    return size;
  }

  write({ transfer, offset, data }: Params<"workspace.write">) {
    requireValid(typeof data === "string" && data.length <= 4 * Math.ceil(CHUNK / 3), "Invalid chunk.");
    const bytes = Buffer.from(data, "base64");
    requireValid(bytes.length <= CHUNK, "Invalid chunk size.");
    return { offset: this.add(transfer, bytes, true, offset) };
  }

  read({ transfer, offset }: Params<"workspace.read">) {
    const entry = this.#data.get(transfer);
    requireValid(entry && !entry.incoming && Number.isSafeInteger(offset) && offset >= 0 && offset < entry.size, "Expired or invalid transfer.");
    entry.timer.refresh();
    return { data: entry.parts[0]!.subarray(offset, offset + CHUNK).toString("base64") };
  }

  consume(snapshot: WorkspaceSnapshot) {
    oid(snapshot?.tree);
    if (snapshot.basis !== undefined) oid(snapshot.basis);
    if (snapshot.head !== undefined) oid(snapshot.head);
    if (!snapshot.transfer && snapshot.bytes === 0 && snapshot.tree === snapshot.basis) return Buffer.alloc(0);
    const key = snapshot.transfer;
    const entry = key && this.#data.get(key);
    requireValid(key && entry && entry.incoming && entry.size === snapshot.bytes, "Incomplete or expired snapshot.");
    this.delete(key);
    return Buffer.concat(entry.parts, entry.size);
  }
}

export class WorkspaceHost implements WorkspaceChannel {
  readonly transfers = new Transfers();
  #directory: Promise<string> | undefined;
  /** Stores being opened, filled or emptied, one step at a time each. */
  #stores = new Map<string, Promise<unknown>>();

  constructor(private readonly host: MachineHost, private readonly restricted: boolean) {}

  async #root(): Promise<string> {
    return this.#directory ??= (async () => {
      const base = this.host.options.directory;
      const path = base ? join(base, "workspaces") : await mkdtemp(join(tmpdir(), "klein-isolated-"));
      await mkdir(path, { recursive: true, mode: 0o700 });
      return realpath(path);
    })();
  }

  /** Preparing or deleting a store never overlaps another use of it. */
  #inStore<T>(store: string, work: () => Promise<T>): Promise<T> {
    const next = (this.#stores.get(store) ?? Promise.resolve()).catch(() => {}).then(work);
    this.#stores.set(store, next);
    void next.catch(() => {}).finally(() => { if (this.#stores.get(store) === next) this.#stores.delete(store); });
    return next;
  }

  async #record(id: string): Promise<HostWorkspace> {
    checkId(id);
    const root = await this.#root();
    const cwd = join(root, id);
    const record: HostWorkspace = JSON.parse(await readFile(join(root, id + ".json"), "utf8").catch(() => {
      throw new OpError("NOT_FOUND", "This worktree no longer exists.");
    }));
    requireValid(record.id === id && record.cwd === cwd && await realpath(cwd) === cwd, "Workspace identity changed.");
    requireValid(record.store === undefined || STORE.test(record.store), "Workspace identity changed.");
    return record;
  }

  async owns(cwd: string | undefined) {
    if (!cwd || typeof cwd !== "string" || (!this.#directory && !this.host.options.directory)) return false;
    if (!this.#directory && this.host.options.directory && !inside(join(this.host.options.directory, "workspaces"), cwd)) return false;
    const dir = await this.#root();
    if (!inside(dir, cwd)) return false;
    const id = cwd.slice(dir.length + 1).split(sep)[0];
    return !!id && ID.test(id);
  }

  /** Map an incoming session to its project without registering the temporary folder as a new project. */
  async locate(cwd: string | undefined): Promise<IsolatedWorkspace | undefined> {
    if (!cwd || !(await this.owns(cwd))) return undefined;
    const root = await this.#root();
    const record = await this.#record(cwd.slice(root.length + 1).split(sep)[0]!);
    const path = await this.host.resolve(cwd);
    requireValid(inside(record.cwd, path), "Choose a folder inside this workspace.");
    return wire(record);
  }

  /** A private checkout is usable only while its originating host project remains allowed. */
  async allowedRoot(cwd: string, roots: readonly { path: string }[]) {
    if (!this.host.enabled || !this.host.options.directory && !this.#directory) return undefined;
    const root = await this.#root();
    if (!inside(root, cwd)) return undefined;
    const id = cwd.slice(root.length + 1).split(sep)[0];
    if (!id || !ID.test(id)) return undefined;
    const entry = await this.#record(id).catch(() => undefined);
    return entry?.project && roots.some(({ path }) => inside(path, entry.project!)) ? entry.cwd : undefined;
  }

  async #list(id?: string): Promise<IsolatedWorkspace[]> {
    if (id !== undefined) checkId(id);
    const ids = id !== undefined ? [id] : (await readdir(await this.#root()))
      .filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
    const entries = await Promise.all(ids.map(async (key) => {
      try {
        const record = await this.#record(key);
        await this.host.resolve(record.cwd);
        return wire(record);
      } catch { return undefined; }
    }));
    return entries.filter((v) => v !== undefined).sort((a, b) => b.createdAt - a.createdAt);
  }

  async #capture({ cwd, basis, extras = [] }: Params<"workspace.capture">) {
    const path = await this.host.resolve(cwd);
    return withProject(path, await this.#root(), () => this.#captureProject(path, basis, extras));
  }

  async #captureProject(path: string, basis: string | undefined, extras: string[]) {
    requireValid(Array.isArray(extras) && extras.length <= 32, "Choose up to 32 shared files.");
    const { head, branch } = await workingCopy(path);
    const snapshot = await workingTree(path, extras);
    const included = extras.length ? await readExtras(path, extras) : undefined;
    const shared = basis && await hasTree(path, basis) ? basis : undefined;
    const data = await pack(path, snapshot.tree, shared);
    const transfer = data.length ? randomUUID() : undefined;
    if (transfer) this.transfers.add(transfer, data, false, 0);
    return { ...snapshot, bytes: data.length, ...(transfer && { transfer }), ...(shared && { basis: shared }),
      ...(head && { head }), ...(branch && { branch }), ...(included && { extras: included }) };
  }

  async #checkout({ project, snapshot, cached }: Params<"workspace.checkout">): Promise<IsolatedWorkspace> {
    requireValid(project || !this.restricted, "This server requires an existing project for isolated work.");
    const path = project !== undefined ? await this.host.resolve(project) : undefined;
    const data = this.transfers.consume(snapshot);
    const prior = cached ? await this.#record(cached) : undefined;
    if (prior) {
      requireValid(prior.project === path && prior.tree === snapshot.basis, "The cached checkout does not match this project.");
      await this.host.resolve(prior.cwd);
    }
    requireValid(!snapshot.extras || Array.isArray(snapshot.extras) && snapshot.extras.length <= 32, "Invalid shared file list.");
    const id = randomUUID();
    const root = await this.#root();
    const cwd = join(root, id);
    const branch = "klein/" + id.slice(0, 8);
    // One store per project here. Without a project, copies of the same source find it through the earlier one.
    const store = prior?.store ?? createHash("sha256").update(path !== undefined ? path + "\0" + snapshot.tree.length : randomUUID()).digest("hex");
    const directory = join(root, ".stores", store);
    const source = prior ? { cwd: prior.cwd, exact: true } : path !== undefined ? { cwd: path, exact: false } : undefined;
    return this.#inStore(store, async () => {
      await mkdir(cwd, { mode: 0o700 });
      try {
        await openStore(directory, snapshot.tree);
        const base = await addWorktree(directory, cwd, snapshot, data, branch, source);
        const record: HostWorkspace = { id, cwd, branch, base, tree: snapshot.tree, createdAt: Date.now(), ...(path && { project: path }), store };
        await writeFile(join(root, id + ".json"), JSON.stringify(record), { flag: "wx", mode: 0o600 });
        return wire(record);
      } catch (error) {
        await removeWorktree(directory, cwd, branch).catch(() => {});
        // A record cut short would keep the store for good.
        await rm(join(root, id + ".json"), { force: true }).catch(() => {});
        await this.#dropUnused(root, store).catch(() => {});
        throw error;
      }
    });
  }

  async #add({ id, files }: Params<"workspace.add">) {
    const entry = await this.#record(id);
    await this.host.resolve(entry.cwd);
    requireValid(Array.isArray(files) && files.length <= 32, "Choose up to 32 shared files.");
    return { added: await writeExtras(entry.cwd, files) };
  }

  /**
   * What a snapshot of `cwd` leaves out: the ignored files and folders the
   * patterns pick, and files that look like secrets. Local to this host.
   */
  async leftOut(cwd: string, patterns: readonly string[]) {
    requireValid(Array.isArray(patterns) && patterns.every((pattern) => typeof pattern === "string"), "Invalid patterns.");
    const path = await this.host.resolve(cwd);
    return withProject(path, await this.#root(), async () => {
      const [ignored, secrets] = await Promise.all([ignoredMatches(path, patterns), secretFiles(path)]);
      return { path, ignored, secrets: secrets.filter((name) => !ignored.includes(name)) };
    });
  }

  /** Between two folders of this host, so nothing crosses to another computer. */
  async #copy({ id, cwd, patterns }: Params<"workspace.copy">) {
    const entry = await this.#record(id);
    await this.host.resolve(entry.cwd);
    const { path, ignored, secrets } = await this.leftOut(cwd, patterns);
    const paths = [...ignored, ...secrets];
    await exclude(entry.cwd, paths);
    return copyPaths(path, entry.cwd, paths);
  }

  /** Read files the owner approved, for `workspace.add` on another host. Local to this host like restoreTree. */
  async pick(cwd: string, paths: string[]) {
    requireValid(paths.length <= 32, "Choose up to 32 shared files.");
    return readExtras(await this.host.resolve(cwd), paths);
  }

  async #review(id: string) {
    const entry = await this.#record(id);
    await this.host.resolve(entry.cwd);
    return review(entry.cwd, entry.tree, (await workingTree(entry.cwd)).tree, entry.base);
  }

  /** Restore a controller's already received tree without contacting the worker.
   * Deliberately local to the host. The wire API cannot request arbitrary Git objects. */
  async restoreTree(project: string, tree: string) {
    const path = await this.host.resolve(project);
    return withProject(path, await this.#root(), () => this.#restore(path, tree));
  }

  async #restore(path: string, tree: string) {
    requireValid(await hasTree(path, tree), "The saved tree expired. Reconnect to the original computer.");
    const data = await pack(path, tree);
    const transfer = randomUUID();
    this.transfers.add(transfer, data, true, 0);
    try {
      return await this.#checkout({ project: path, snapshot: { transfer, tree, omitted: 0, bytes: data.length } });
    } finally { this.transfers.delete(transfer); }
  }

  async #discard(id: string) {
    const entry = await this.#record(id);
    await this.host.resolve(entry.cwd);
    requireValid(!(await this.host.jobs.list()).some((job) => job.status === "running" && inside(entry.cwd, job.cwd)) &&
      !this.host.options.inUse?.(entry.cwd), "Stop the work in this folder before removing it.");
    // Derive the location from the validated id and private root, never a client path.
    const root = await this.#root();
    const { store } = entry;
    if (store === undefined) {
      await rm(join(root, id), { recursive: true, force: true });
      await rm(join(root, id + ".json"), { force: true });
      return {};
    }
    const directory = join(root, ".stores", store);
    return this.#inStore(store, async () => {
      await removeWorktree(directory, entry.cwd, entry.branch);
      await rm(join(root, id + ".json"), { force: true });
      await this.#dropUnused(root, store);
      return {};
    });
  }

  /** Delete a store no worktree is left in. Only inside `#inStore`. */
  async #dropUnused(root: string, store: string) {
    if (!await this.#storeUsed(root, store)) await rm(join(root, ".stores", store), { recursive: true, force: true });
  }

  /** Any record that names it counts, also one whose folder can't be read now. */
  async #storeUsed(root: string, store: string) {
    for (const name of await readdir(root)) {
      if (!name.endsWith(".json")) continue;
      const text = await readFile(join(root, name), "utf8").catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (text.includes(store)) return true;
    }
    return false;
  }

  readonly operations: { [K in keyof WorkspaceOps]: (p: Params<K>) => Promise<Result<K>> | Result<K> } = {
    "workspace.info": async ({ cwd }) => workingCopy(await this.host.resolve(cwd)),
    "workspace.files": async ({ cwd, path }) => folderContents(await this.host.resolve(cwd), path),
    "workspace.file": async ({ cwd, path, offset }) => fileChunk(await this.host.resolve(cwd), path, offset),
    "workspace.capture": (p) => this.#capture(p),
    "workspace.read": (p) => this.transfers.read(p),
    "workspace.write": (p) => this.transfers.write(p),
    "workspace.drop": ({ transfer }) => this.transfers.delete(transfer),
    "workspace.checkout": (p) => this.#checkout(p),
    "workspace.add": (p) => this.#add(p),
    "workspace.copy": (p) => this.#copy(p),
    "workspace.list": ({ id }) => this.#list(id),
    "workspace.review": ({ id }) => this.#review(id),
    "workspace.discard": ({ id }) => this.#discard(id),
    "workspace.import": async ({ cwd, snapshot, from }) => {
      const path = await this.host.resolve(cwd);
      const data = this.transfers.consume(snapshot);
      return withProject(path, await this.#root(), async () => {
        await unpack(path, data, snapshot.tree);
        return review(path, from, snapshot.tree);
      });
    },
    "workspace.apply": async ({ cwd, from, to }) => {
      const path = await this.host.resolve(cwd);
      return withProject(path, await this.#root(), () => review(path, from, to, undefined, true));
    },
  };

  async request<K extends keyof WorkspaceOps>(op: K, params: Params<K>): Promise<Result<K>> {
    this.host.requireCompute();
    return this.operations[op](params);
  }
}

/** Bounded, sequential writes work over small WebSocket frame caps. */
async function transfer<T>(src: WorkspaceChannel, dst: WorkspaceChannel, snapshot: WorkspaceSnapshot, finish: (data: WorkspaceSnapshot) => Promise<T>): Promise<T> {
  requireValid(snapshot.bytes >= 0 && snapshot.bytes <= MAX_PACK && Number.isSafeInteger(snapshot.bytes), "Snapshot too large.");
  if (!snapshot.transfer) return finish(snapshot);
  const incoming = randomUUID();
  const outgoing = snapshot.transfer;
  try {
    for (let offset = 0; offset < snapshot.bytes;) {
      const { data } = await src.request("workspace.read", { transfer: outgoing, offset });
      const next = await dst.request("workspace.write", { transfer: incoming, offset, data });
      requireValid(next.offset === offset + Buffer.byteLength(data, "base64") && next.offset > offset, "Transfer interrupted.");
      offset = next.offset;
    }
    return await finish({ ...snapshot, transfer: incoming });
  } finally {
    await Promise.allSettled([src.request("workspace.drop", { transfer: outgoing }), dst.request("workspace.drop", { transfer: incoming })]);
  }
}

export async function copyWorkspace(src: WorkspaceChannel, dst: WorkspaceChannel, cwd: string, project?: string, extras?: string[],
  cached?: Pick<IsolatedWorkspace, "id" | "tree">) {
  // Older hosts return the whole list. Verify the id and basis on either response.
  const prior = cached && (await dst.request("workspace.list", { id: cached.id })).find((entry) =>
    entry.id === cached.id && entry.tree === cached.tree && entry.project === project);
  const basis = prior?.tree ?? (project ? (await dst.request("workspace.info", { cwd: project }).catch(() => undefined))?.tree : undefined);
  const initial = await src.request("workspace.capture", { cwd, ...(basis && { basis }), ...(extras?.length && { extras }) });
  const workspace = await transfer(src, dst, initial, (snapshot) => dst.request("workspace.checkout", {
    snapshot, ...(project && { project }), ...(prior && snapshot.basis === prior.tree && { cached: prior.id }),
  }));
  return { workspace, bytes: initial.bytes, omitted: initial.omitted };
}

/** Import objects for preview only. Applying (or undoing) the reviewed pair is a separate action. */
export async function receiveChanges(src: WorkspaceChannel, dst: WorkspaceChannel, workspace: IsolatedWorkspace, cwd: string, from = workspace.tree) {
  const result = await src.request("workspace.capture", { cwd: workspace.cwd, basis: from });
  return transfer(src, dst, result, (snapshot) => dst.request("workspace.import", { cwd, snapshot, from }));
}
