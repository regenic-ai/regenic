import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, memoryClock, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { SqliteAuthorityStore } from "@regenic/authority-store/sqlite";
import { FsBlobStore } from "@regenic/blob-store";
import {
  IngestionService,
  SyncMetricsRegistry,
  estimateSyncReadiness,
} from "@regenic/domain";
import { ingestPage } from "./source";

export interface LiveFreshnessMeasurement {
  streams: number;
  age_ms: number;
  scan: LatencyStats;
  freshness_ms: number | null;
  freshness_source: string;
  accepted: number;
  control_freshness_ms: number | null;
}

export async function measureLiveFreshness(
  streams: number,
  options: SampleOptions & { records?: number; ageMs?: number },
): Promise<LiveFreshnessMeasurement> {
  if (!Number.isSafeInteger(streams) || streams < 1) {
    throw new Error("Live freshness measurement needs at least one stream");
  }
  const records = options.records ?? 4;
  const ageMs = options.ageMs ?? 15_000;
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-perf-fresh-"));
  const store = new SqliteAuthorityStore(join(root, "authority.db"));
  const blobs = new FsBlobStore(join(root, "blobs"));
  const service = new IngestionService(blobs, store);
  const clock = memoryClock();
  let accepted = 0;
  try {
    for (let index = 0; index < streams; index += 1) {
      const result = await service.ingest(ingestPage(`C${index}`, 0, records, clock.nowIso()));
      if (result.valid) {
        accepted += result.records.filter((record) => record.status === "accepted").length;
      }
    }
    const ingestedAt = clock.nowMs();
    clock.advance(ageMs);
    const age = clock.nowMs() - ingestedAt;
    const scan = await measureSamples(
      () => scanAge(streams, age, clock.nowIso(), clock.nowMs()),
      options,
    );
    const control = scanAge(0, age, clock.nowIso(), clock.nowMs());
    return {
      streams,
      age_ms: age,
      scan: scan.latency,
      freshness_ms: scan.last.freshness_ms,
      freshness_source: scan.last.freshness_source,
      accepted,
      control_freshness_ms: control.freshness_ms,
    };
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

function scanAge(
  streams: number,
  ageMs: number,
  recordedAt: string,
  nowMs: number,
): { freshness_ms: number | null; freshness_source: string } {
  const metrics = new SyncMetricsRegistry();
  for (let index = 0; index < streams; index += 1) {
    metrics.record({
      name: "freshness_ms",
      value: ageMs,
      labels: { status: "hot", stream_key: `channel:C${index}`, source: "bench" },
      recorded_at: recordedAt,
    });
  }
  const view = estimateSyncReadiness({ metrics: metrics.snapshot(), now_ms: nowMs });
  return {
    freshness_ms: view.freshness_ms,
    freshness_source: view.freshness_source,
  };
}
