import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { SqliteAuthorityStore } from "@regenic/authority-store/sqlite";
import { FsBlobStore } from "@regenic/blob-store";
import { IngestionService, recordSyncDuration, SyncMetricsRegistry } from "@regenic/domain";
import { BENCH_ORG, ingestPage } from "./source";

export interface IngestApiLoadMeasurement {
  records: number;
  api: LatencyStats;
  rows: number;
  accepted: number;
  control: LatencyStats;
  control_rows: number;
  api_latency_ms: number;
  writer_wait_ms: number;
}

export async function measureIngestApiLoad(
  records: number,
  options: SampleOptions,
): Promise<IngestApiLoadMeasurement> {
  if (!Number.isSafeInteger(records) || records < 1) {
    throw new Error("Ingest API load measurement needs at least one record");
  }
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-perf-api-"));
  const store = new SqliteAuthorityStore(join(root, "authority.db"));
  const empty = new SqliteAuthorityStore(join(root, "empty.db"));
  const blobs = new FsBlobStore(join(root, "blobs"));
  const service = new IngestionService(blobs, store);
  const metrics = new SyncMetricsRegistry();
  let seq = 0;
  let stop = false;
  let accepted = 0;
  const writer = (async () => {
    while (!stop) {
      const batch = await commitBatch(service, records, seq++, metrics);
      accepted += batch.accepted;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })();
  try {
    const api = await measureSamples(
      async () => {
        const started = Date.now();
        const rows = (await store.listInbox(BENCH_ORG, { limit: 20 })).length;
        recordSyncDuration(metrics, "api_latency_ms", started, {
          source: "bench",
          operation: "listInbox",
        });
        return rows;
      },
      options,
    );
    stop = true;
    await writer;
    const control = await measureSamples(
      async () => (await empty.listInbox(BENCH_ORG, { limit: 20 })).length,
      options,
    );
    const snapshot = metrics.snapshot();
    const apiSeries = snapshot.find((row) => row.name === "api_latency_ms");
    const waitSeries = snapshot.find((row) => row.name === "writer_wait_ms");
    return {
      records,
      api: api.latency,
      rows: api.last,
      accepted,
      control: control.latency,
      control_rows: control.last,
      api_latency_ms: apiSeries?.p50 ?? apiSeries?.last ?? 0,
      writer_wait_ms: waitSeries?.p50 ?? waitSeries?.last ?? 0,
    };
  } finally {
    stop = true;
    await writer.catch(() => undefined);
    store.close();
    empty.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function commitBatch(
  service: IngestionService,
  records: number,
  seq: number,
  metrics: SyncMetricsRegistry,
): Promise<{ accepted: number }> {
  const started = Date.now();
  const result = await service.ingest(ingestPage(`S${seq}`, 0, records));
  recordSyncDuration(metrics, "writer_wait_ms", started, {
    source: "bench",
    operation: "ingest",
  });
  if (!result.valid) {
    return { accepted: 0 };
  }
  return {
    accepted: result.records.filter((record) => record.status === "accepted").length,
  };
}
