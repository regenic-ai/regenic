import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { MemoryConnectorRuntimeStore, planDueSyncWork } from "@regenic/domain";
import { catalogMembers } from "./catalog";

const T0 = "2026-09-21T00:00:00.000Z";
const T_CLAIM = "2026-09-21T00:00:01.000Z";
const T_HELD = "2026-09-21T00:00:02.000Z";
const T_EXPIRED = "2026-09-21T00:00:32.000Z";
const LEASE_MS = 30_000;

export interface RecoveryMeasurement {
  streams: number;
  reclaim: LatencyStats;
  claimed: number;
  blocked: number;
  replayed: number;
  attempts: number;
  cursor_advances_without_settle: number;
  cursor_advances_after_settle: number;
}

export async function measureRecovery(
  streams: number,
  options: SampleOptions & { claimLimit: number },
): Promise<RecoveryMeasurement> {
  const reclaim = await measureSamples(
    () => recoverOnce(streams, options.claimLimit),
    options,
  );
  return {
    streams,
    reclaim: reclaim.latency,
    claimed: reclaim.last.claimed,
    blocked: reclaim.last.blocked,
    replayed: reclaim.last.replayed,
    attempts: reclaim.last.attempts,
    cursor_advances_without_settle: reclaim.last.cursor_advances_without_settle,
    cursor_advances_after_settle: reclaim.last.cursor_advances_after_settle,
  };
}

async function recoverOnce(
  streams: number,
  limit: number,
): Promise<{
  claimed: number;
  blocked: number;
  replayed: number;
  attempts: number;
  cursor_advances_without_settle: number;
  cursor_advances_after_settle: number;
}> {
  const store = new MemoryConnectorRuntimeStore();
  await store.createInstallation({
    id: "install-1",
    org_id: "org-1",
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: T0,
  });
  const planned = planDueSyncWork({
    installation_id: "install-1",
    now: T0,
    plane: "bootstrap",
    preferredThreadId: "slack:C1",
    members: catalogMembers(streams, T0),
    states: new Map(),
  });
  await store.enqueueSyncWorkMany(planned);
  const claimed = await store.claimSyncWork({
    owner: "worker-a",
    now: T_CLAIM,
    lease_ms: LEASE_MS,
    limit,
    unassigned: true,
  });
  let cursorAdvancesWithoutSettle = 0;
  const heldStreams = new Set<string>();
  for (const work of claimed) {
    if (heldStreams.has(work.stream_key)) continue;
    heldStreams.add(work.stream_key);
    const lease = await store.acquireLease({
      installation_id: work.installation_id,
      stream_key: work.stream_key,
      lease_owner: "worker-a",
      now: T_CLAIM,
      lease_duration_ms: LEASE_MS,
    });
    if (!lease) continue;
    const before = lease.cursor_version;
    await store.beginAttempt({
      id: `attempt-held-${work.id}`,
      org_id: "org-1",
      connector_installation_id: work.installation_id,
      stream_key: work.stream_key,
      delivery_id: `delivery-held-${work.id}`,
      started_at: T_CLAIM,
    });
    const held = await store.getCursor(work.installation_id, work.stream_key);
    if ((held?.cursor_version ?? before) > before) {
      cursorAdvancesWithoutSettle += 1;
    }
  }
  const blocked = await store.claimSyncWork({
    owner: "worker-b",
    now: T_HELD,
    lease_ms: LEASE_MS,
    limit,
    unassigned: true,
  });
  const reclaimed = await store.claimSyncWork({
    owner: "worker-b",
    now: T_EXPIRED,
    lease_ms: LEASE_MS,
    limit,
    unassigned: true,
  });
  const claimedIds = new Set(claimed.map((row) => row.id));
  const overlapping = blocked.filter((row) => claimedIds.has(row.id));
  let cursorAdvancesAfterSettle = 0;
  const settledStreams = new Set<string>();
  for (const work of reclaimed.filter((row) => claimedIds.has(row.id))) {
    if (settledStreams.has(work.stream_key)) continue;
    settledStreams.add(work.stream_key);
    const lease = await store.acquireLease({
      installation_id: work.installation_id,
      stream_key: work.stream_key,
      lease_owner: "worker-b",
      now: T_EXPIRED,
      lease_duration_ms: LEASE_MS,
    });
    if (!lease) continue;
    const before = lease.cursor_version;
    await store.beginAttempt({
      id: `attempt-settle-${work.id}`,
      org_id: "org-1",
      connector_installation_id: work.installation_id,
      stream_key: work.stream_key,
      delivery_id: `delivery-settle-${work.id}`,
      started_at: T_EXPIRED,
    });
    await store.settleAttempt({
      attempt_id: `attempt-settle-${work.id}`,
      installation_id: work.installation_id,
      stream_key: work.stream_key,
      lease_owner: lease.lease_owner,
      claim_token: lease.claim_token,
      finished_at: T_EXPIRED,
      accepted_count: 1,
      duplicate_count: 0,
      quarantined_count: 0,
      retryable_failure_count: 0,
      next_cursor: "1",
      quarantines: [],
    });
    const after = await store.getCursor(work.installation_id, work.stream_key);
    if ((after?.cursor_version ?? before) > before) {
      cursorAdvancesAfterSettle += 1;
    }
  }
  return {
    claimed: claimed.length,
    blocked: overlapping.length,
    replayed: reclaimed.filter((row) => claimedIds.has(row.id)).length,
    attempts: reclaimed[0]?.attempts ?? 0,
    cursor_advances_without_settle: cursorAdvancesWithoutSettle,
    cursor_advances_after_settle: cursorAdvancesAfterSettle,
  };
}
