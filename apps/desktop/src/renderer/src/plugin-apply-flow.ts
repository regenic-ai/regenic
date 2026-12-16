import { PluginApplyConnectionError, type PluginApplyOperation } from "../../shared/plugin-apply.ts";

export type PluginApplyProgress = PluginApplyOperation["phase"] | "reconnecting";

export function pluginApplyTerminal(operation: PluginApplyOperation): boolean {
  return ["succeeded", "rolled_back", "failed", "cancelled"].includes(operation.phase);
}
/** Poll only; never replays an install, send, or restart after a broken connection. */
export async function waitForPluginApplication(options: {
  operation: PluginApplyOperation;
  read: () => Promise<{ operation: PluginApplyOperation; coreId: string; bootId: string }>;
  progress: (phase: PluginApplyProgress) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<PluginApplyOperation> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  // A recovered operation may already be terminal, even when its deadline has passed.
  let firstRead = true;
  let delay = 1_000;
  let deadline = options.operation.deadline;
  while (firstRead || now() <= deadline + 10_000) {
    firstRead = false;
    options.signal?.throwIfAborted();
    try {
      const { operation, coreId, bootId } = await options.read();
      deadline = operation.deadline;
      options.signal?.throwIfAborted();
      if (coreId !== options.operation.core_id || operation.core_id !== coreId || operation.id !== options.operation.id) {
        throw new Error("Connected to a different core or plugin operation. Refresh the connection.");
      }
      options.progress(operation.phase);
      if (operation.phase === "failed" || operation.phase === "rolled_back" || operation.phase === "cancelled") throw new Error(operation.error || "Plugin changes were not applied.");
      if (operation.phase === "succeeded") {
        if (JSON.stringify(operation.before) !== JSON.stringify(operation.target) && bootId === operation.boot_id) throw new Error("Core has not restarted to apply the requested changes.");
        return operation;
      }
      delay = 1_000;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!(error instanceof PluginApplyConnectionError)) throw error;
      options.progress("reconnecting"); delay = Math.min(delay * 2, 8_000);
    }
    await sleep(delay);
  }
  throw new Error("Could not confirm plugin changes. Reconnect to the core to check the operation; do not reinstall.");
}

interface ApplyState {
  core_id?: string;
  desired_revision?: string;
  restart_required: string[];
  active_operation?: PluginApplyOperation | null;
  latest_operation?: PluginApplyOperation | null;
}

/** Get confirmation for a specific revision before submitting a single mutation. */
export async function startPluginApplication(options: {
  origin: () => string;
  readState: (signal?: AbortSignal) => Promise<ApplyState>;
  progress?: (phase: PluginApplyProgress) => void;
  sleep?: (ms: number) => Promise<void>;
  confirm: (ids: string[]) => boolean;
  submit: (revision: string, key: string) => Promise<PluginApplyOperation>;
  storage: Pick<Storage, "getItem" | "setItem">;
  newKey: () => string;
  signal?: AbortSignal;
}): Promise<PluginApplyOperation | undefined> {
  const origin = options.origin();
  const state = await options.readState(options.signal);
  options.signal?.throwIfAborted();
  if (options.origin() !== origin) throw new Error("The core connection changed. Refresh and try again.");
  if (state.active_operation) return state.active_operation;

  const revision = state.desired_revision;
  if (!state.core_id || !revision || !state.restart_required.length) return;
  if (!options.confirm(state.restart_required)) return;
  options.signal?.throwIfAborted();

  const storageKey = `regenic-plugin-apply:${origin}:${state.core_id}`;
  let saved: { revision?: string; key?: string } | null = null;
  try {
    saved = JSON.parse(options.storage.getItem(storageKey) ?? "null");
  } catch {
    // Invalid or inaccessible saved state can be replaced with a new key.
  }
  const latest = state.latest_operation;
  const completed = latest && latest.key === saved?.key && pluginApplyTerminal(latest);
  const key = saved?.revision === revision && typeof saved.key === "string" && !completed
    ? saved.key
    : options.newKey();
  options.storage.setItem(storageKey, JSON.stringify({ revision, key }));
  let operation: PluginApplyOperation | undefined;
  try {
    operation = await options.submit(revision, key);
  } catch (error) {
    if (!(error instanceof PluginApplyConnectionError)) throw error;
    options.signal?.throwIfAborted();
    options.progress?.("reconnecting");
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    for (let attempt = 0; attempt < 5 && !operation; attempt++) {
      if (attempt > 0) await sleep(2_000);
      options.signal?.throwIfAborted();
      if (options.origin() !== origin) throw new Error("The core connection changed. Refresh and try again.");
      const timeout = AbortSignal.timeout(4_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const recovered = await options.readState(signal).catch(() => undefined);
      options.signal?.throwIfAborted();
      if (!recovered) continue;
      if (recovered.core_id && recovered.core_id !== state.core_id) throw new Error("Connected to a different core. Refresh the connection.");
      operation = [recovered.active_operation, recovered.latest_operation].find((entry) => entry?.key === key) ?? undefined;
    }
    if (!operation) throw new Error("Could not confirm submission. Refresh the core connection to check the operation.");
  }
  if (operation.core_id !== state.core_id || operation.revision !== revision) {
    throw new Error("The core returned an unexpected plugin application operation.");
  }
  return operation;
}
