import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  estimateSyncReadiness,
  SyncMetricsRegistry,
} from "@regenic/domain";
import { BENCH_NOW } from "./source";

const AGE_MS = 60_000;

export interface FreshnessMeasurement {
  streams: number;
  scan: LatencyStats;
  freshness_ms: number | null;
  freshness_source: string;
  control_freshness_ms: number | null;
}

export async function measureFreshness(
  streams: number,
  options: SampleOptions,
): Promise<FreshnessMeasurement> {
  const scan = await measureSamples(() => scanFreshness(streams), options);
  const control = scanFreshness(0);
  return {
    streams,
    scan: scan.latency,
    freshness_ms: scan.last.freshness_ms,
    freshness_source: scan.last.freshness_source,
    control_freshness_ms: control.freshness_ms,
  };
}

function scanFreshness(streams: number): {
  freshness_ms: number | null;
  freshness_source: string;
} {
  const metrics = new SyncMetricsRegistry();
  for (let index = 0; index < streams; index += 1) {
    metrics.record({
      name: "freshness_ms",
      value: AGE_MS,
      labels: { status: "hot", stream_key: `channel:C${index}`, source: "bench" },
      recorded_at: BENCH_NOW,
    });
  }
  const view = estimateSyncReadiness({ metrics: metrics.snapshot() });
  return {
    freshness_ms: view.freshness_ms,
    freshness_source: view.freshness_source,
  };
}
