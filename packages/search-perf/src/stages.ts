import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import type { SearchTiming } from "@regenic/domain";
import { openSearchCorpus } from "./corpus";
import { hybridSearch } from "./hybrid";

export interface SearchStagesMeasurement {
  events: number;
  search: LatencyStats;
  matched: number;
  control_matched: number;
  stages: SearchTiming["stages"];
  total_ms: number;
}

export async function measureSearchStages(
  events: number,
  options: SampleOptions & { dimensions?: number; threadEvents?: number; limit?: number },
): Promise<SearchStagesMeasurement> {
  if (!Number.isSafeInteger(events) || events < 4) {
    throw new Error("Search stages measurement needs at least four events");
  }
  const dimensions = options.dimensions ?? 64;
  const threadEvents = options.threadEvents ?? Math.max(1, Math.floor(events / 4));
  const limit = options.limit ?? 10;
  const directory = await mkdtemp(join(tmpdir(), "regenic-search-perf-stages-"));
  const corpus = await openSearchCorpus({
    directory,
    events,
    dimensions,
    threadEvents,
  });
  try {
    const search = await measureSamples(
      () => hybridSearch(corpus, "alpha", limit),
      options,
    );
    const control = await hybridSearch(corpus, "", limit);
    return {
      events,
      search: search.latency,
      matched: search.last.matched.length,
      control_matched: control.matched.length,
      stages: search.last.timing.stages,
      total_ms: search.last.timing.total_ms,
    };
  } finally {
    await corpus.close();
    await rm(directory, { recursive: true, force: true });
  }
}
