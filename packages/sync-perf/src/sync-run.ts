import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { MemoryConnectorRuntimeStore, type EnqueueSyncWork } from "@regenic/domain";

const T0 = "2026-09-21T00:00:00.000Z";
const T1 = "2026-09-21T00:00:01.000Z";
const T2 = "2026-09-21T00:00:02.000Z";
const T3 = "2026-09-21T00:00:03.000Z";

export interface SyncRunCommandMeasurement {
  work: number;
  command: LatencyStats;
  paused: number;
  resumed: number;
  cancelled: number;
  cancelled_work: number;
  control_cancelled: number;
  control_cancelled_work: number;
}

export async function measureSyncRunCommands(
  work: number,
  options: SampleOptions,
): Promise<SyncRunCommandMeasurement> {
  const command = await measureSamples(() => commandOnce(work), options);
  const control = await commandOnce(0);
  return {
    work,
    command: command.latency,
    paused: command.last.paused,
    resumed: command.last.resumed,
    cancelled: command.last.cancelled,
    cancelled_work: command.last.cancelled_work,
    control_cancelled: control.cancelled,
    control_cancelled_work: control.cancelled_work,
  };
}

async function commandOnce(work: number): Promise<{
  paused: number;
  resumed: number;
  cancelled: number;
  cancelled_work: number;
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
  await store.createSyncRun({
    id: "run-1",
    org_id: "org-1",
    installation_id: "install-1",
    mode: "archive",
    now: T0,
  });
  await store.enqueueSyncWorkMany(dueWork(work));
  const paused = await store.commandSyncRun({
    id: "run-1",
    org_id: "org-1",
    command: "pause",
    now: T1,
  });
  const resumed = await store.commandSyncRun({
    id: "run-1",
    org_id: "org-1",
    command: "resume",
    now: T2,
  });
  const cancelled = await store.commandSyncRun({
    id: "run-1",
    org_id: "org-1",
    command: "cancel",
    now: T3,
  });
  const stillClaimable = await store.claimSyncWork({
    owner: "sync-perf",
    now: T3,
    lease_ms: 30_000,
    limit: Math.max(work, 1),
  });
  return {
    paused: paused?.status === "paused" ? 1 : 0,
    resumed: resumed?.status === "queued" ? 1 : 0,
    cancelled: cancelled?.status === "cancelled" ? 1 : 0,
    cancelled_work: Math.max(0, work - stillClaimable.length),
  };
}

function dueWork(count: number): EnqueueSyncWork[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `due:install-1:history:1:channel:C${index}`,
    run_id: "run-1",
    installation_id: "install-1",
    stream_key: `channel:C${index}`,
    lane: "history",
    next_due_at: T0,
    generation: 1,
    now: T0,
  }));
}
