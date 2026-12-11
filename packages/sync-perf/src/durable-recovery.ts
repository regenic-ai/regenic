import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { SqliteAuthorityStore } from "@regenic/authority-store/sqlite";

const INSTALL = "install-1";
const ORG = "org-1";
const HELD = "bench:stream-held";
const MISSING = "bench:missing";
const LEASE_MS = 600_000;

export interface DurableRecoveryMeasurement {
  streams: number;
  reopen: LatencyStats;
  cursors_lost: number;
  held_lease_stolen: number;
  control_present: number;
}

export async function measureDurableRecovery(
  streams: number,
  options: SampleOptions,
): Promise<DurableRecoveryMeasurement> {
  if (!Number.isSafeInteger(streams) || streams < 1) {
    throw new Error("Durable recovery needs at least one stream");
  }
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-durable-"));
  const path = join(root, "authority.db");
  try {
    await seed(path, streams);
    const reopen = await measureSamples(() => readBack(path, streams), options);
    return {
      streams,
      reopen: reopen.latency,
      cursors_lost: reopen.last.cursors_lost,
      held_lease_stolen: reopen.last.held_lease_stolen,
      control_present: reopen.last.control_present,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function seed(path: string, streams: number): Promise<void> {
  const store = new SqliteAuthorityStore(path);
  try {
    const now = new Date().toISOString();
    await store.createInstallation({
      id: INSTALL,
      org_id: ORG,
      connector_type: "fake",
      status: "enabled",
      config: {},
      created_at: now,
    });
    for (let index = 0; index < streams; index += 1) {
      await settleStream(store, `bench:stream-${index}`, `c-${index}`, index, now);
    }
    await store.acquireLease({
      installation_id: INSTALL,
      stream_key: HELD,
      lease_owner: "worker-a",
      now,
      lease_duration_ms: LEASE_MS,
    });
  } finally {
    store.close();
  }
}

async function settleStream(
  store: SqliteAuthorityStore,
  streamKey: string,
  cursor: string,
  index: number,
  now: string,
): Promise<void> {
  const lease = await store.acquireLease({
    installation_id: INSTALL,
    stream_key: streamKey,
    lease_owner: "worker-a",
    now,
    lease_duration_ms: LEASE_MS,
  });
  if (!lease) {
    throw new Error(`Durable recovery could not lease ${streamKey}`);
  }
  await store.beginAttempt({
    id: `attempt-${index}`,
    org_id: ORG,
    connector_installation_id: INSTALL,
    stream_key: streamKey,
    delivery_id: `delivery-${index}`,
    started_at: now,
  });
  await store.settleAttempt({
    attempt_id: `attempt-${index}`,
    installation_id: INSTALL,
    stream_key: streamKey,
    lease_owner: lease.lease_owner,
    claim_token: lease.claim_token,
    finished_at: now,
    accepted_count: 1,
    duplicate_count: 0,
    quarantined_count: 0,
    retryable_failure_count: 0,
    next_cursor: cursor,
    quarantines: [],
  });
}

async function readBack(
  path: string,
  streams: number,
): Promise<{ cursors_lost: number; held_lease_stolen: number; control_present: number }> {
  const store = new SqliteAuthorityStore(path);
  try {
    const rows = await store.listCursors(INSTALL);
    const byKey = new Map(rows.map((row) => [row.stream_key, row]));
    let cursorsLost = 0;
    for (let index = 0; index < streams; index += 1) {
      const row = byKey.get(`bench:stream-${index}`);
      if (!row || row.cursor !== `c-${index}` || row.cursor_version < 2) {
        cursorsLost += 1;
      }
    }
    const stolen = await store.acquireLease({
      installation_id: INSTALL,
      stream_key: HELD,
      lease_owner: "worker-b",
      now: new Date().toISOString(),
      lease_duration_ms: LEASE_MS,
    });
    return {
      cursors_lost: cursorsLost,
      held_lease_stolen: stolen ? 1 : 0,
      control_present: byKey.has(MISSING) ? 1 : 0,
    };
  } finally {
    store.close();
  }
}
