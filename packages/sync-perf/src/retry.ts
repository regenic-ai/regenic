import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  AuthorityConflictError,
  IngestionService,
  MemoryAuthorityStore,
  MemoryBlobStore,
  SyncMetricsRegistry,
  ingestAttemptSummary,
  type CommitSyncPageResult,
  type ConnectorRuntimeStore,
} from "@regenic/domain";
import { BENCH_CONNECTOR, BENCH_NOW, BENCH_ORG, ingestPage } from "./source";

export interface RetryMeasurement {
  records: number;
  ingest: LatencyStats;
  retryable: number;
  accepted: number;
  retryable_failures: number;
  control_retryable: number;
  control_accepted: number;
}

export async function measureRetryableIngest(
  records: number,
  options: SampleOptions,
): Promise<RetryMeasurement> {
  if (!Number.isSafeInteger(records) || records < 1) {
    throw new Error("Retryable ingest measurement needs at least one record");
  }
  let seq = 0;
  const ingest = await measureSamples(
    () => commitRetryable(records, seq++),
    options,
  );
  const control = await commitAccepted(records, seq);
  return {
    records,
    ingest: ingest.latency,
    retryable: ingest.last.retryable,
    accepted: ingest.last.accepted,
    retryable_failures: ingest.last.retryable_failures,
    control_retryable: control.retryable,
    control_accepted: control.accepted,
  };
}

async function commitRetryable(
  records: number,
  seq: number,
): Promise<{ retryable: number; accepted: number; retryable_failures: number }> {
  const blobs = new MemoryBlobStore();
  const store = new ConflictingAuthorityStore();
  const service = new IngestionService(blobs, store);
  const metrics = new SyncMetricsRegistry();
  const batch = ingestPage(`R${seq}`, 0, records);
  const result = await service.ingest(
    batch,
    {
      attempt: {
        id: `attempt-${seq}`,
        org_id: BENCH_ORG,
        connector_installation_id: BENCH_CONNECTOR,
        stream_key: `channel:R${seq}`,
        delivery_id: batch.delivery_id,
        started_at: BENCH_NOW,
      },
      settle: {
        attempt_id: `attempt-${seq}`,
        installation_id: BENCH_CONNECTOR,
        stream_key: `channel:R${seq}`,
        lease_owner: "sync-perf",
        claim_token: `claim-${seq}`,
        finished_at: BENCH_NOW,
      },
    },
    store as unknown as ConnectorRuntimeStore,
  );
  if (!result.valid) {
    return { retryable: 0, accepted: 0, retryable_failures: 0 };
  }
  const summary = ingestAttemptSummary(result.records);
  metrics.record({
    name: "retryable_failures",
    value: summary.retryable_failure_count,
    labels: { source: "bench", status: "concurrent_source_update" },
  });
  const series = metrics.snapshot().find((row) => row.name === "retryable_failures");
  return {
    retryable: summary.retryable_failure_count,
    accepted: summary.accepted_count,
    retryable_failures: series?.sum ?? 0,
  };
}

async function commitAccepted(
  records: number,
  seq: number,
): Promise<{ retryable: number; accepted: number }> {
  const blobs = new MemoryBlobStore();
  const store = new MemoryAuthorityStore();
  const service = new IngestionService(blobs, store);
  const result = await service.ingest(ingestPage(`A${seq}`, 0, records));
  if (!result.valid) {
    return { retryable: 0, accepted: 0 };
  }
  const summary = ingestAttemptSummary(result.records);
  return {
    retryable: summary.retryable_failure_count,
    accepted: summary.accepted_count,
  };
}

class ConflictingAuthorityStore extends MemoryAuthorityStore {
  readonly atomicSyncPage = true as const;

  override async commitSyncPage(): Promise<CommitSyncPageResult> {
    throw new AuthorityConflictError();
  }
}
