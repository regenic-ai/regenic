import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, throughputPerSecond, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { SqliteAuthorityStore } from "@regenic/authority-store/sqlite";
import { FsBlobStore } from "@regenic/blob-store";
import { IngestionService } from "@regenic/domain";
import { ingestPage } from "./source";

export interface BackfillMeasurement {
  records: number;
  records_per_page: number;
  backfill: LatencyStats;
  accepted: number;
  pages: number;
  records_per_second: number;
  control_accepted: number;
  control_pages: number;
}

export async function measureBackfill(
  records: number,
  options: SampleOptions & { recordsPerPage?: number },
): Promise<BackfillMeasurement> {
  if (!Number.isSafeInteger(records) || records < 1) {
    throw new Error("Backfill measurement needs at least one record");
  }
  const recordsPerPage = options.recordsPerPage ?? 8;
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-perf-backfill-"));
  const store = new SqliteAuthorityStore(join(root, "authority.db"));
  const blobs = new FsBlobStore(join(root, "blobs"));
  const service = new IngestionService(blobs, store);
  let seq = 0;
  try {
    const backfill = await measureSamples(
      () => fillUntil(service, records, recordsPerPage, seq++),
      options,
    );
    const control = await fillUntil(service, 0, recordsPerPage, seq);
    return {
      records,
      records_per_page: recordsPerPage,
      backfill: backfill.latency,
      accepted: backfill.last.accepted,
      pages: backfill.last.pages,
      records_per_second: throughputPerSecond(records, backfill.latency.mean_ms),
      control_accepted: control.accepted,
      control_pages: control.pages,
    };
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function fillUntil(
  service: IngestionService,
  target: number,
  recordsPerPage: number,
  seq: number,
): Promise<{ accepted: number; pages: number }> {
  let accepted = 0;
  let pages = 0;
  let page = 0;
  while (accepted < target) {
    const remaining = target - accepted;
    const size = Math.min(recordsPerPage, remaining);
    const result = await service.ingest(ingestPage(`BF${seq}`, page, size));
    pages += 1;
    page += 1;
    if (!result.valid) {
      break;
    }
    accepted += result.records.filter((record) => record.status === "accepted").length;
  }
  return { accepted, pages };
}
