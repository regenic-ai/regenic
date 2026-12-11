import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { SqliteSplitAuthorityStore } from "@regenic/authority-store/sqlite";
import { FsBlobStore } from "@regenic/blob-store";
import {
  IngestionService,
  processSyncMetrics,
  syncMetricDeltas,
} from "@regenic/domain";
import { BENCH_ORG, ingestPage } from "./source";

const STALL_MS = 20;

export interface ConnectionWaitMeasurement {
  records: number;
  api: LatencyStats;
  rows: number;
  accepted: number;
  control: LatencyStats;
  control_rows: number;
  connection_wait_ms: number;
  writer_wait_ms: number;
  exec_ms: number;
}

export async function measureConnectionWait(
  records: number,
  options: SampleOptions,
): Promise<ConnectionWaitMeasurement> {
  if (!Number.isSafeInteger(records) || records < 1) {
    throw new Error("Connection wait measurement needs at least one record");
  }
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-perf-conn-"));
  const store = await SqliteSplitAuthorityStore.open(join(root, "authority.db"));
  const blobs = new FsBlobStore(join(root, "blobs"));
  const service = new IngestionService(blobs, store);
  let seq = 0;
  const before = processSyncMetrics.snapshot();
  try {
    const seeded = await commitBatch(service, records, seq++);
    const control = await measureSamples(
      async () => (await store.listInbox(BENCH_ORG, { limit: 20 })).length,
      options,
    );
    const stalled = store.stallWriter(STALL_MS);
    const api = await measureSamples(
      async () => (await store.listInbox(BENCH_ORG, { limit: 20 })).length,
      options,
    );
    await stalled;
    const extra = await commitBatch(service, records, seq);
    const deltas = syncMetricDeltas(before, processSyncMetrics.snapshot());
    return {
      records,
      api: api.latency,
      rows: api.last,
      accepted: seeded.accepted + extra.accepted,
      control: control.latency,
      control_rows: control.last,
      connection_wait_ms: lastNamed(deltas, "connection_wait_ms"),
      writer_wait_ms: lastNamed(deltas, "writer_wait_ms"),
      exec_ms: lastNamed(deltas, "exec_ms"),
    };
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function commitBatch(
  service: IngestionService,
  records: number,
  seq: number,
): Promise<{ accepted: number }> {
  const result = await service.ingest(ingestPage(`W${seq}`, 0, records));
  if (!result.valid) {
    return { accepted: 0 };
  }
  return {
    accepted: result.records.filter((record) => record.status === "accepted").length,
  };
}

function lastNamed(
  points: readonly { name: string; value: number }[],
  name: string,
): number {
  let last = 0;
  for (const point of points) {
    if (point.name === name && Number.isFinite(point.value)) {
      last = Math.max(last, point.value);
    }
  }
  return last;
}
