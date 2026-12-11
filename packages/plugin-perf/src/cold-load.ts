import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, peakRss, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { countPluginManifests, writePluginManifests } from "./manifests";

export interface PluginColdLoadMeasurement {
  plugins: number;
  load: LatencyStats;
  loaded: number;
  control_loaded: number;
  rss_before_bytes: number;
  rss_after_bytes: number;
  rss_per_plugin: number;
}

export async function measurePluginColdLoad(
  pluginCount: number,
  options: SampleOptions,
): Promise<PluginColdLoadMeasurement> {
  const root = await mkdtemp(join(tmpdir(), "regenic-plugin-perf-"));
  try {
    await mkdir(join(root, "empty"), { recursive: true });
    await writePluginManifests(root, pluginCount);
    const rssBefore = process.memoryUsage().rss;
    const load = await measureSamples(() => countPluginManifests(root), options);
    const rssAfter = peakRss(rssBefore);
    const control = await countPluginManifests(join(root, "empty"));
    return {
      plugins: pluginCount,
      load: load.latency,
      loaded: load.last,
      control_loaded: control,
      rss_before_bytes: rssBefore,
      rss_after_bytes: rssAfter,
      rss_per_plugin: Number(
        ((rssAfter - rssBefore) / Math.max(pluginCount, 1)).toFixed(3),
      ),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
