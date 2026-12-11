import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { listBenchInventory, writePluginManifests } from "./manifests";

export interface PluginInventoryMeasurement {
  extras: number;
  first_party: number;
  list: LatencyStats;
  listed: number;
  control_listed: number;
}

export async function measurePluginInventory(
  extraCount: number,
  options: SampleOptions & { firstParty?: number },
): Promise<PluginInventoryMeasurement> {
  const firstParty = options.firstParty ?? 2;
  const root = await mkdtemp(join(tmpdir(), "regenic-plugin-perf-inv-"));
  try {
    await writePluginManifests(root, extraCount);
    const empty = join(root, "empty");
    await mkdir(empty, { recursive: true });
    const list = await measureSamples(
      () => listBenchInventory(root, firstParty),
      options,
    );
    const control = await listBenchInventory(empty, 0);
    return {
      extras: extraCount,
      first_party: firstParty,
      list: list.latency,
      listed: list.last.length,
      control_listed: control.length,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
