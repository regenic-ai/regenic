import { join } from "node:path";
import { Worker } from "node:worker_threads";

export interface WatchdogOptions {
  stuckMs?: number;
  intervalMs?: number;
}

const WORKER_SOURCE = `
const { readFileSync, writeFileSync, renameSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
const { file, stuckMs, intervalMs } = workerData;
setInterval(() => {
  let boot;
  try {
    boot = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  }
  if (!boot.attempt_open || boot.phase === "ready" || boot.phase === "idle" || boot.stuck) return;
  if (Date.now() - Number(boot.last_beat_ms || 0) < stuckMs) return;
  boot.stuck = boot.loading || "unknown";
  const tmp = file + ".watchdog.tmp";
  writeFileSync(tmp, JSON.stringify(boot, null, 2) + "\\n");
  renameSync(tmp, file);
}, intervalMs);
`;

/**
 * Runs on its own thread so a main thread stuck in synchronous plugin code
 * still gets "stuck on X" recorded in boot.json.
 */
export function startWatchdog(pluginDir: string, options: WatchdogOptions = {}): Worker {
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      file: join(pluginDir, "boot.json"),
      stuckMs: options.stuckMs ?? 30_000,
      intervalMs: options.intervalMs ?? 1_000,
    },
  });
  worker.unref();
  return worker;
}
