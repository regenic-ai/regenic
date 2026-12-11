import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { SqliteAuthorityStore } from "@regenic/authority-store/sqlite";
import { FsBlobStore } from "@regenic/blob-store";
import { IngestionService } from "@regenic/domain";
import { ingestPage } from "./source";

export interface QuarantineMeasurement {
  records: number;
  ingest: LatencyStats;
  quarantined: number;
  accepted: number;
  control_quarantined: number;
  control_accepted: number;
}

export async function measureQuarantine(
  records: number,
  options: SampleOptions,
): Promise<QuarantineMeasurement> {
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-perf-q-"));
  const store = new SqliteAuthorityStore(join(root, "authority.db"));
  const blobs = new FsBlobStore(join(root, "blobs"));
  const service = new IngestionService(blobs, store);
  let seq = 0;
  try {
    const ingest = await measureSamples(
      () => commit(service, records, seq++, "revise"),
      options,
    );
    const control = await commit(service, records, seq, "create");
    return {
      records,
      ingest: ingest.latency,
      quarantined: ingest.last.quarantined,
      accepted: ingest.last.accepted,
      control_quarantined: control.quarantined,
      control_accepted: control.accepted,
    };
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function commit(
  service: IngestionService,
  records: number,
  seq: number,
  operation: "create" | "revise",
): Promise<{ accepted: number; quarantined: number }> {
  const result = await service.ingest(ingestPage(`Q${seq}`, 0, records, undefined, operation));
  if (!result.valid) {
    return { accepted: 0, quarantined: 0 };
  }
  let accepted = 0;
  let quarantined = 0;
  for (const record of result.records) {
    if (record.status === "accepted") accepted += 1;
    else if (record.status === "quarantined") quarantined += 1;
  }
  return { accepted, quarantined };
}
