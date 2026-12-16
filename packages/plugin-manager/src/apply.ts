import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { acquireLock } from "./lock";
import type { PluginEntry } from "./types";

export type PluginSnapshot = Record<string, { version: string; enabled: boolean; source: string }>;
export type ApplyPhase = "prepared" | "draining" | "restarting" | "verifying" | "stabilizing" | "succeeded" | "rolled_back" | "failed";
export interface PluginApplyOperation {
  id: string;
  key: string;
  core_id: string;
  boot_id: string;
  revision: string;
  before: PluginSnapshot;
  target: PluginSnapshot;
  phase: ApplyPhase;
  created_at: number;
  updated_at: number;
  deadline: number;
  attempts: number;
  error?: string;
}
type OperationChange = Partial<Pick<PluginApplyOperation, "phase" | "error" | "attempts">>;

interface Journal {
  format: 1;
  core_id: string;
  operations: PluginApplyOperation[];
}
export class PluginApplyError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}
export function terminalApply(phase: ApplyPhase): boolean {
  return ["succeeded", "rolled_back", "failed"].includes(phase);
}
export function pluginSnapshot(entries: Record<string, PluginEntry>, desired = true): PluginSnapshot {
  return Object.fromEntries(Object.keys(entries).sort().flatMap((id) => {
    const entry = entries[id];
    if (entry.uninstalled || entry.pending?.action === "uninstall") return [];
    return [[id, { version: desired ? entry.pending?.to ?? entry.version : entry.version,
      enabled: entry.enabled, source: JSON.stringify(entry.source) }]];
  }));
}
export function pluginRevision(snapshot: PluginSnapshot): string {
  return createHash("sha256").update(JSON.stringify(Object.fromEntries(Object.entries(snapshot).sort(([a], [b]) => a.localeCompare(b))))).digest("hex");
}
export function changedPlugins(before: PluginSnapshot, after: PluginSnapshot): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter((id) => JSON.stringify(before[id]) !== JSON.stringify(after[id]));
}
export async function atomicApplyJson(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temp, file);
  // Persist the rename as well as the contents on filesystems that support directory fsync.
  let directory;
  try { directory = await open(dirname(file), "r"); await directory.sync(); }
  catch (error) { if (!["EINVAL", "ENOTSUP", "EPERM", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  finally { await directory?.close(); }
}

/** One journal and lock per managed plugin directory, shared with the supervising parent. */
export class PluginApplyJournal {
  readonly directory: string;
  constructor(directory: string, readonly now = () => Date.now()) { this.directory = resolve(directory); }
  private get file() { return join(this.directory, "apply-operations.json"); }
  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    const name = createHash("sha256").update(this.directory).digest("hex").slice(0, 24);
    let lock;
    try { lock = await acquireLock(`regenic-apply-${name}`, "plugin-apply"); }
    catch { throw new PluginApplyError("plugin_apply_busy", "Another plugin change is in progress."); }
    try { return await run(); } finally { await lock.release(); }
  }
  async read(): Promise<Journal> {
    try {
      const value = JSON.parse(await readFile(this.file, "utf8")) as Journal;
      if (value.format !== 1 || typeof value.core_id !== "string" || !Array.isArray(value.operations)) throw new Error("Invalid plugin apply journal");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { format: 1, core_id: "", operations: [] };
    }
  }
  async initialize(): Promise<string> {
    await mkdir(this.directory, { recursive: true });
    return this.exclusive(async () => {
      const data = await this.read();
      if (!data.core_id) { data.core_id = randomUUID(); await atomicApplyJson(this.file, data); }
      return data.core_id;
    });
  }
  async active(): Promise<PluginApplyOperation | null> {
    return (await this.read()).operations.find((op) => !terminalApply(op.phase)) ?? null;
  }
  async latest(): Promise<PluginApplyOperation | null> { return (await this.read()).operations.at(-1) ?? null; }
  async get(id: string): Promise<PluginApplyOperation> {
    const op = (await this.read()).operations.find((item) => item.id === id);
    if (!op) throw new PluginApplyError("plugin_apply_not_found", "Plugin operation not found.", 404);
    return op;
  }
  /** Caller holds exclusive() across target-state reading and acceptance. */
  async accept(key: string, expected: string, current: PluginSnapshot, before: PluginSnapshot, boot: string): Promise<PluginApplyOperation> {
    const data = await this.read();
    const previous = data.operations.find((op) => op.key === key);
    if (previous) {
      if (previous.revision !== expected) throw new PluginApplyError("idempotency_conflict", "This operation key was used for different changes.");
      return previous;
    }
    if (data.operations.some((op) => !terminalApply(op.phase))) throw new PluginApplyError("plugin_apply_busy", "An application is already in progress.");
    if (expected !== pluginRevision(current)) throw new PluginApplyError("plugin_revision_conflict", "Plugin changes have changed. Refresh and confirm them again.");
    const op: PluginApplyOperation = { id: randomUUID(), key, core_id: data.core_id, boot_id: boot,
      revision: expected, before, target: current, phase: changedPlugins(before, current).length ? "prepared" : "succeeded",
      created_at: this.now(), updated_at: this.now(), deadline: this.now() + 240_000, attempts: 0 };
    data.operations.push(op);
    data.operations = data.operations.slice(-128);
    await atomicApplyJson(this.file, data);
    return op;
  }
  /** A conditional transition evaluates the current operation while holding the journal lock. */
  async update(id: string, change: OperationChange | ((operation: Readonly<PluginApplyOperation>) => OperationChange | null)): Promise<PluginApplyOperation> {
    return this.exclusive(async () => {
      const data = await this.read();
      const op = data.operations.find((item) => item.id === id);
      if (!op) throw new PluginApplyError("plugin_apply_not_found", "Plugin operation not found.", 404);
      if (terminalApply(op.phase)) return op;
      const patch = typeof change === "function" ? change(op) : change;
      if (!patch) return op;
      Object.assign(op, patch, { updated_at: this.now() });
      await atomicApplyJson(this.file, data);
      return op;
    });
  }
}
