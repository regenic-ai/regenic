import type { PluginApplyOperation } from "../../shared/plugin-apply";
export class PluginApplyConnectionError extends Error {}
export function pluginApplyTerminal(operation: PluginApplyOperation): boolean {
  return ["succeeded", "rolled_back", "failed"].includes(operation.phase);
}
/** Poll only; never replays an install, send, or restart after a broken connection. */
export async function waitForPluginApplication(options: {
  operation: PluginApplyOperation;
  read: () => Promise<{ operation: PluginApplyOperation; coreId: string; bootId: string }>;
  progress: (phase: PluginApplyOperation["phase"] | "reconnecting") => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<PluginApplyOperation> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  let delay = 1_000;
  while (now() <= options.operation.deadline + 10_000) {
    if (options.signal?.aborted) throw new Error("Plugin application monitoring stopped.");
    try {
      const { operation, coreId, bootId } = await options.read();
      if (coreId !== options.operation.core_id || operation.core_id !== coreId || operation.id !== options.operation.id) {
        throw new Error("Connected to a different core or plugin operation. Refresh the connection.");
      }
      options.progress(operation.phase);
      if (operation.phase === "failed" || operation.phase === "rolled_back") throw new Error(operation.error || "Plugin changes were not applied.");
      if (operation.phase === "succeeded") {
        if (JSON.stringify(operation.before) !== JSON.stringify(operation.target) && bootId === operation.boot_id) throw new Error("Core has not restarted to apply the requested changes.");
        return operation;
      }
      delay = 1_000;
    } catch (error) {
      if (!(error instanceof PluginApplyConnectionError)) throw error;
      options.progress("reconnecting"); delay = Math.min(delay * 2, 8_000);
    }
    await sleep(delay);
  }
  throw new Error("Could not confirm plugin changes. Reconnect to the core to check the operation; do not reinstall.");
}
