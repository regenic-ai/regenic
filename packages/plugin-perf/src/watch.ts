import { existsSync, watch } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";

/**
 * Same value as `WATCH_DEBOUNCE_MS` in `apps/api/src/personal-plugin.service.ts`.
 * plugin-perf copies the constant so it does not import the API.
 */
export const WATCH_DEBOUNCE_MS = 400;
const DETECT_TIMEOUT_MS = 5_000;
const WATCHER_ATTACH_MS = 50;

export interface PluginWatchMeasurement {
  files: number;
  detect: LatencyStats;
  debounce_ms: number;
  detect_plus_debounce_p50_ms: number;
  control: LatencyStats;
}

export async function measurePluginWatch(
  files: number,
  options: SampleOptions,
): Promise<PluginWatchMeasurement> {
  if (!Number.isSafeInteger(files) || files < 1) {
    throw new Error("Plugin watch measurement needs at least one seeded file");
  }
  const root = await mkdtemp(join(tmpdir(), "regenic-plugin-perf-watch-"));
  const watched = join(root, "watched");
  const unwatched = join(root, "unwatched");
  let seq = 0;
  try {
    await mkdir(watched, { recursive: true });
    await mkdir(unwatched, { recursive: true });
    for (let index = 0; index < files; index += 1) {
      await writeFile(join(watched, `seed-${index}.txt`), "");
    }
    const detect = await measureSamples(() => detectWrite(watched, seq++), options);
    const control = await measureSamples(
      () => writeFile(join(unwatched, `probe-${seq++}.txt`), "x"),
      options,
    );
    return {
      files,
      detect: detect.latency,
      debounce_ms: WATCH_DEBOUNCE_MS,
      detect_plus_debounce_p50_ms: Number((detect.latency.p50_ms + WATCH_DEBOUNCE_MS).toFixed(3)),
      control: control.latency,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function detectWrite(directory: string, seq: number): Promise<number> {
  const path = join(directory, `probe-${seq}.txt`);
  return new Promise((resolve, reject) => {
    let done = false;
    let started = 0;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watcher.close();
      if (error) {
        reject(error);
        return;
      }
      resolve(performance.now() - started);
    };
    const watcher = watch(directory, { persistent: true }, () => {
      if (started > 0 && existsSync(path)) finish();
    });
    watcher.on("error", (error) => finish(error));
    const timer = setTimeout(
      () => finish(new Error(`watch did not observe ${path} within ${DETECT_TIMEOUT_MS}ms`)),
      DETECT_TIMEOUT_MS + WATCHER_ATTACH_MS,
    );
    setTimeout(() => {
      started = performance.now();
      writeFile(path, "x").catch((error: Error) => finish(error));
    }, WATCHER_ATTACH_MS);
  });
}
