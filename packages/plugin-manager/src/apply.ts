import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { acquireLock, LockHeldError, lockKey } from "./lock";
import { changedPlugins, pluginRevision, type PluginSnapshot } from "./apply-snapshot";

const phases = ["prepared", "draining", "restarting", "verifying", "stabilizing", "succeeded", "rolled_back", "failed"] as const;
const historyLimit = 128;
const applyTimeoutMs = 240_000;

export type ApplyPhase = (typeof phases)[number];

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
function validSnapshot(value: PluginSnapshot): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every((entry) => entry && typeof entry.version === "string"
      && typeof entry.enabled === "boolean" && typeof entry.source === "string");
}

function validOperation(operation: PluginApplyOperation, coreId: string): boolean {
  return !!operation && typeof operation.id === "string" && typeof operation.key === "string"
    && operation.core_id === coreId && typeof operation.boot_id === "string"
    && typeof operation.revision === "string" && phases.includes(operation.phase)
    && validSnapshot(operation.before) && validSnapshot(operation.target)
    && [operation.created_at, operation.updated_at, operation.deadline, operation.attempts].every(Number.isFinite)
    && (operation.error === undefined || typeof operation.error === "string");
}

export class PluginApplyError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
    this.name = "PluginApplyError";
  }
}
export function terminalApply(phase: ApplyPhase): boolean {
  return ["succeeded", "rolled_back", "failed"].includes(phase);
}
export async function atomicApplyJson(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  // Persist the rename as well as the contents on filesystems that support directory fsync.
  let directory;
  try {
    directory = await open(dirname(file), "r");
    await directory.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!["EINVAL", "ENOTSUP", "EPERM", "EISDIR"].includes(code)) throw error;
  } finally {
    await directory?.close();
  }
}

/** One journal and lock per managed plugin directory, shared with the supervising parent. */
export class PluginApplyJournal {
  readonly directory: string;
  constructor(directory: string, readonly now = () => Date.now()) {
    this.directory = resolve(directory);
  }

  private get file(): string {
    return join(this.directory, "apply-operations.json");
  }

  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    const name = lockKey(await realpath(this.directory), "apply");
    let lock;
    try {
      lock = await acquireLock(name, "plugin-apply");
    } catch (error) {
      if (!(error instanceof LockHeldError)) throw error;
      throw new PluginApplyError("plugin_apply_busy", "Another plugin change is in progress.");
    }
    try {
      return await run();
    } finally {
      await lock.release();
    }
  }

  async read(): Promise<Journal> {
    try {
      const value = JSON.parse(await readFile(this.file, "utf8")) as Journal;
      if (!value || value.format !== 1 || typeof value.core_id !== "string" || !value.core_id
        || !Array.isArray(value.operations) || value.operations.some((operation) => !validOperation(operation, value.core_id))) {
        throw new Error("Invalid plugin apply journal");
      }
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
      if (!data.core_id) {
        data.core_id = randomUUID();
        await atomicApplyJson(this.file, data);
      }
      return data.core_id;
    });
  }

  async active(): Promise<PluginApplyOperation | null> {
    return (await this.read()).operations.find((op) => !terminalApply(op.phase)) ?? null;
  }

  async latest(): Promise<PluginApplyOperation | null> {
    return (await this.read()).operations.at(-1) ?? null;
  }

  async get(id: string): Promise<PluginApplyOperation> {
    const op = (await this.read()).operations.find((item) => item.id === id);
    if (!op) throw new PluginApplyError("plugin_apply_not_found", "Plugin operation not found.", 404);
    return op;
  }

  /** Prepare the desired configuration under the same lock used to record it. */
  async accept(
    request: { key: string; expectedRevision: string },
    prepare: () => Promise<{ target: PluginSnapshot; before: PluginSnapshot; bootId: string }>,
  ): Promise<PluginApplyOperation> {
    const { key, expectedRevision } = request;
    return this.exclusive(async () => {
      const data = await this.read();
      const previous = data.operations.find((op) => op.key === key);
      if (previous) {
        if (previous.revision !== expectedRevision) throw new PluginApplyError("idempotency_conflict", "This operation key was used for different changes.");
        return previous;
      }
      if (data.operations.some((op) => !terminalApply(op.phase))) throw new PluginApplyError("plugin_apply_busy", "An application is already in progress.");
      const { target, before, bootId } = await prepare();
      if (expectedRevision !== pluginRevision(target)) throw new PluginApplyError("plugin_revision_conflict", "Plugin changes have changed. Refresh and confirm them again.");
      const now = this.now();
      data.core_id ||= randomUUID();
      const op: PluginApplyOperation = {
        id: randomUUID(),
        key,
        core_id: data.core_id,
        boot_id: bootId,
        revision: expectedRevision,
        before,
        target,
        phase: changedPlugins(before, target).length ? "prepared" : "succeeded",
        created_at: now,
        updated_at: now,
        deadline: now + applyTimeoutMs,
        attempts: 0,
      };
      data.operations.push(op);
      data.operations = data.operations.slice(-historyLimit);
      await atomicApplyJson(this.file, data);
      return op;
    });
  }

  /** The function form checks the latest operation and computes its update under the lock. */
  async update(
    id: string,
    change: OperationChange | ((current: Readonly<PluginApplyOperation>) => OperationChange | null),
  ): Promise<PluginApplyOperation> {
    return this.exclusive(async () => {
      const data = await this.read();
      const op = data.operations.find((item) => item.id === id);
      if (!op) throw new PluginApplyError("plugin_apply_not_found", "Plugin operation not found.", 404);
      if (terminalApply(op.phase)) return op;
      const next = typeof change === "function" ? change(op) : change;
      if (!next) return op;
      Object.assign(op, next, { updated_at: this.now() });
      await atomicApplyJson(this.file, data);
      return op;
    });
  }
}
