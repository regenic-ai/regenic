import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  MemoryConnectorRuntimeStore,
  planDueSyncWork,
  type EnqueueSyncWork,
} from "@regenic/domain";
import { catalogMembers } from "./catalog";

const NOW = "2026-09-21T00:00:00.000Z";
const CLAIM_AT = "2026-09-21T00:00:01.000Z";

export interface PlannerMeasurement {
  streams: number;
  plan: LatencyStats;
  planned: number;
  enqueue_and_claim: LatencyStats;
  claimed: number;
}

export async function measurePlanner(
  streams: number,
  options: SampleOptions & { claimLimit: number },
): Promise<PlannerMeasurement> {
  const members = catalogMembers(streams);
  const planned = planDueSyncWork({
    installation_id: "install-1",
    now: NOW,
    plane: "bootstrap",
    preferredThreadId: "slack:C1",
    members,
    states: new Map(),
  });
  const plan = await measureSamples(
    () => planDueSyncWork({
      installation_id: "install-1",
      now: NOW,
      plane: "bootstrap",
      preferredThreadId: "slack:C1",
      members,
      states: new Map(),
    }),
    options,
  );
  const claim = await measureSamples(
    () => enqueueAndClaim(planned, options.claimLimit),
    options,
  );
  return {
    streams,
    plan: plan.latency,
    planned: plan.last.length,
    enqueue_and_claim: claim.latency,
    claimed: claim.last,
  };
}

async function enqueueAndClaim(planned: readonly EnqueueSyncWork[], limit: number): Promise<number> {
  const store = new MemoryConnectorRuntimeStore();
  await store.createInstallation({
    id: "install-1",
    org_id: "org-1",
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: NOW,
  });
  await store.enqueueSyncWorkMany(planned);
  const claimed = await store.claimSyncWork({
    owner: "sync-perf",
    now: CLAIM_AT,
    lease_ms: 30_000,
    limit,
    unassigned: true,
  });
  return claimed.length;
}
