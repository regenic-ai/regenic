import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  MemoryConnectorRuntimeStore,
  SyncMetricsRegistry,
  recordSyncDuration,
  recordWorkQueueLag,
  type EnqueueSyncWork,
} from "@regenic/domain";

const T0 = "2026-09-21T00:00:00.000Z";
const LEASE_MS = 30_000;

export interface QueueMeasurement {
  streams: number;
  overdue_ms: number;
  claim: LatencyStats;
  claimed: number;
  lag_ms: number;
  lease_wait_ms: number;
  lease_conflicts: number;
  control_lag_ms: number;
  control_conflicts: number;
}

export async function measureQueue(
  streams: number,
  options: SampleOptions & { claimLimit: number; overdueMs?: number },
): Promise<QueueMeasurement> {
  const overdueMs = options.overdueMs ?? 5_000;
  const claim = await measureSamples(
    () => queueOnce(streams, options.claimLimit, overdueMs),
    options,
  );
  const control = await queueOnce(streams, options.claimLimit, 0);
  return {
    streams,
    overdue_ms: overdueMs,
    claim: claim.latency,
    claimed: claim.last.claimed,
    lag_ms: claim.last.lag_ms,
    lease_wait_ms: claim.last.lease_wait_ms,
    lease_conflicts: claim.last.lease_conflicts,
    control_lag_ms: control.lag_ms,
    control_conflicts: control.lease_conflicts,
  };
}

async function queueOnce(
  streams: number,
  limit: number,
  overdueMs: number,
): Promise<{
  claimed: number;
  lag_ms: number;
  lease_wait_ms: number;
  lease_conflicts: number;
}> {
  const store = new MemoryConnectorRuntimeStore();
  const metrics = new SyncMetricsRegistry();
  await store.createInstallation({
    id: "install-1",
    org_id: "org-1",
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: T0,
  });
  await store.enqueueSyncWorkMany(dueLiveWork(streams));
  if (overdueMs > 0) {
    await store.acquireLease({
      installation_id: "install-1",
      stream_key: "channel:C0",
      lease_owner: "worker-a",
      now: T0,
      lease_duration_ms: LEASE_MS,
    });
    const conflicted = await store.acquireLease({
      installation_id: "install-1",
      stream_key: "channel:C0",
      lease_owner: "worker-b",
      now: T0,
      lease_duration_ms: LEASE_MS,
    });
    if (!conflicted) {
      metrics.record({
        name: "lease_conflicts",
        value: 1,
        labels: { source: "bench", lane: "live" },
      });
    }
  }
  const claimAt = new Date(Date.parse(T0) + overdueMs).toISOString();
  const leaseStarted = Date.now();
  const claimed = await store.claimSyncWork({
    owner: "sync-perf",
    now: claimAt,
    lease_ms: LEASE_MS,
    limit,
    unassigned: true,
  });
  recordSyncDuration(metrics, "lease_wait_ms", leaseStarted, {
    source: "bench",
    lane: "live",
  });
  const claimMs = Date.parse(claimAt);
  for (const work of claimed) {
    recordWorkQueueLag(metrics, work.next_due_at, { source: "bench", lane: work.lane }, claimMs);
  }
  const snapshot = metrics.snapshot();
  const lag = snapshot.find((row) => row.name === "work_queue_lag_ms");
  const wait = snapshot.find((row) => row.name === "lease_wait_ms");
  const conflicts = snapshot.find((row) => row.name === "lease_conflicts");
  return {
    claimed: claimed.length,
    lag_ms: lag?.max ?? 0,
    lease_wait_ms: wait?.last ?? 0,
    lease_conflicts: conflicts?.sum ?? 0,
  };
}

function dueLiveWork(streams: number): EnqueueSyncWork[] {
  return Array.from({ length: streams }, (_, index) => ({
    id: `due:install-1:live:1:channel:C${index}`,
    installation_id: "install-1",
    stream_key: `channel:C${index}`,
    lane: "live",
    next_due_at: T0,
    generation: 1,
    now: T0,
  }));
}
