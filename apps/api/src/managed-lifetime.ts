import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { acquireLock, LockHeldError, type HeldLock } from "@regenic/plugin-manager";
import { resolvePluginDirectory } from "./plugin-directory";

const HANDOVER_TIMEOUT_MS = 30_000;
const PARENT_CHECK_MS = 100;
const SHUTDOWN_TIMEOUT_MS = 6_000;

/** Keep one managed Core alive per plugin directory, including across runner crashes. */
export function startManagedLifetime(env: NodeJS.ProcessEnv) {
  const parentPid = Number(env.REGENIC_MANAGED_PARENT_PID);
  const managed = Number.isSafeInteger(parentPid) && parentPid > 0;
  let parentExited = false;
  let shutdown: (() => Promise<void>) | undefined;
  let lock: HeldLock | undefined;

  const parentLost = () => {
    if (parentExited) return;
    parentExited = true;
    if (!shutdown) {
      process.exit(1);
    }
    const deadline = setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS);
    void shutdown().then(() => lock?.release()).then(() => {
      clearTimeout(deadline);
      process.exit(0);
    }).catch((error: unknown) => {
      console.error("Managed Core shutdown failed", error);
      process.exit(1);
    });
  };

  if (managed) {
    const monitor = setInterval(() => {
      if (process.ppid !== parentPid) parentLost();
    }, PARENT_CHECK_MS);
    monitor.unref();
    if (process.ppid !== parentPid) parentLost();
  }

  return {
    async acquire() {
      if (!managed) return;
      const directory = resolvePluginDirectory(env);
      if (!directory) throw new Error("Managed Core requires a plugin directory.");
      await mkdir(directory, { recursive: true });
      const canonical = await realpath(directory);
      const name = "regenic-managed-" + createHash("sha256").update(canonical).digest("hex").slice(0, 24);
      const deadline = Date.now() + HANDOVER_TIMEOUT_MS;
      for (;;) {
        try {
          lock = await acquireLock(name, "managed-core");
          return;
        } catch (error) {
          if (!(error instanceof LockHeldError) || Date.now() >= deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, PARENT_CHECK_MS));
        }
      }
    },
    onParentExit(callback: () => Promise<void>) {
      shutdown = callback;
    },
  };
}
