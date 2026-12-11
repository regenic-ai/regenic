import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, peakRss, throughputPerSecond, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { SqliteAuthorityStore } from "@regenic/authority-store/sqlite";
import { FsBlobStore } from "@regenic/blob-store";
import { IngestionService, recordSyncDuration, SyncMetricsRegistry } from "@regenic/domain";
import { ingestPage } from "./source";

export interface SqliteIngestMeasurement {
  records: number;
  ingest: LatencyStats;
  accepted: number;
  duplicates: number;
  replay_duplicates: number;
  replay_accepted: number;
  replay_shortfall: number;
  invalid: number;
  records_per_second: number;
  wal_bytes: number;
  rss_bytes: number;
  heap_bytes: number;
  database_transaction_ms: number;
}

export async function measureSqliteIngest(
  records: number,
  options: SampleOptions,
): Promise<SqliteIngestMeasurement> {
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-perf-"));
  const store = new SqliteAuthorityStore(join(root, "authority.db"));
  const blobs = new FsBlobStore(join(root, "blobs"));
  const service = new IngestionService(blobs, store);
  let seq = 0;
  try {
    const ingest = await measureSamples(
      () => commitBatch(service, records, seq++),
      options,
    );
    const replay = await commitBatch(service, records, seq - 1);
    return {
      records,
      ingest: ingest.latency,
      accepted: ingest.last.accepted,
      duplicates: ingest.last.duplicates,
      replay_duplicates: replay.duplicates,
      replay_accepted: replay.accepted,
      replay_shortfall: records - replay.duplicates,
      invalid: ingest.last.invalid,
      records_per_second: throughputPerSecond(records, ingest.latency.mean_ms),
      wal_bytes: await walFileBytes(store.databasePath()),
      rss_bytes: peakRss(0),
      heap_bytes: process.memoryUsage().heapUsed,
      database_transaction_ms: ingest.last.database_transaction_ms,
    };
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function commitBatch(
  service: IngestionService,
  records: number,
  seq: number,
): Promise<{ accepted: number; duplicates: number; invalid: number; database_transaction_ms: number }> {
  const metrics = new SyncMetricsRegistry();
  const started = Date.now();
  const result = await service.ingest(ingestPage(`S${seq}`, 0, records));
  recordSyncDuration(metrics, "database_transaction_ms", started, { source: "bench" });
  const txn = metrics.snapshot().find((row) => row.name === "database_transaction_ms");
  if (!result.valid) {
    return { accepted: 0, duplicates: 0, invalid: records, database_transaction_ms: txn?.last ?? 0 };
  }
  let accepted = 0;
  let duplicates = 0;
  for (const record of result.records) {
    if (record.status === "accepted") accepted += 1;
    else if (record.status === "duplicate") duplicates += 1;
  }
  return { accepted, duplicates, invalid: 0, database_transaction_ms: txn?.last ?? 0 };
}

async function walFileBytes(databasePath: string): Promise<number> {
  try {
    return (await stat(`${databasePath}-wal`)).size;
  } catch {
    return 0;
  }
}
