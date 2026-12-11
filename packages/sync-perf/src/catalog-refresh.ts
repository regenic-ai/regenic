import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { MemorySyncStore, SyncEngine } from "@regenic/domain";
import { BENCH_NOW, pagedDirectorySource } from "./source";

export interface CatalogRefreshMeasurement {
  streams: number;
  page_size: number;
  refresh: LatencyStats;
  discovered: number;
  control_discovered: number;
}

export async function measureCatalogRefresh(
  streams: number,
  options: SampleOptions & { pageSize: number },
): Promise<CatalogRefreshMeasurement> {
  const pages = Math.max(1, Math.ceil(streams / options.pageSize));
  const refresh = await measureSamples(
    () => discover(streams, options.pageSize, pages),
    options,
  );
  const control = await measureSamples(
    () => discover(1, options.pageSize, 1),
    options,
  );
  return {
    streams,
    page_size: options.pageSize,
    refresh: refresh.latency,
    discovered: refresh.last,
    control_discovered: control.last,
  };
}

async function discover(streams: number, pageSize: number, pages: number): Promise<number> {
  const store = new MemorySyncStore();
  const engine = new SyncEngine(store, { now: () => BENCH_NOW });
  const view = await engine.refreshCatalog({
    installation_id: "install-1",
    source: pagedDirectorySource({ streams, pageSize }),
    pages,
    force: true,
  });
  return view.members.length;
}
