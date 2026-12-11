import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteAuthorityStore } from "@regenic/authority-store/sqlite";
import { processSyncMetrics, type SyncMetricAggregate } from "@regenic/domain";
import { BENCH_NOW, BENCH_ORG } from "./source";

/** Same threshold as `WAL_CHECKPOINT_BYTES` in SqliteAuthorityStore. */
export const WAL_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const PAD_CHUNK_BYTES = 4 * 1024 * 1024;

export interface WalBlockedMeasurement {
  wal_bytes: number;
  pages: number;
  wal_blocked_by_reader: number;
  control_blocked: number;
}

export async function measureWalBlocked(): Promise<WalBlockedMeasurement> {
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-wal-"));
  const path = join(root, "authority.db");
  const store = new SqliteAuthorityStore(path);
  await store.createInstallation({
    id: "install-1",
    org_id: BENCH_ORG,
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: BENCH_NOW,
  });
  let reader: Database.Database | undefined;
  const before = processSyncMetrics.snapshot();
  try {
    reader = openPinningReader(path);
    await commitPage(store, "held");
    const held = processSyncMetrics.snapshot();
    const blocked = added(before, held, "wal_blocked_by_reader");
    reader.close();
    reader = undefined;
    await commitPage(store, "clear");
    const cleared = processSyncMetrics.snapshot();
    return {
      wal_bytes: await walFileBytes(path),
      pages: 2,
      wal_blocked_by_reader: blocked,
      control_blocked: added(held, cleared, "wal_blocked_by_reader"),
    };
  } finally {
    reader?.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function commitPage(store: SqliteAuthorityStore, id: string): Promise<void> {
  const now = new Date().toISOString();
  const lease = await store.acquireLease({
    installation_id: "install-1",
    stream_key: `bench:${id}`,
    lease_owner: "worker-a",
    now,
    lease_duration_ms: 60_000,
  });
  if (!lease) {
    throw new Error(`WAL bench could not lease ${id}`);
  }
  await store.commitSyncPage({
    attempt: {
      id: `attempt-${id}`,
      org_id: BENCH_ORG,
      connector_installation_id: "install-1",
      stream_key: `bench:${id}`,
      delivery_id: `delivery-${id}`,
      started_at: now,
    },
    settle: {
      attempt_id: `attempt-${id}`,
      installation_id: "install-1",
      stream_key: `bench:${id}`,
      lease_owner: lease.lease_owner,
      claim_token: lease.claim_token,
      finished_at: now,
      accepted_count: 0,
      duplicate_count: 0,
      quarantined_count: 0,
      retryable_failure_count: 0,
      next_cursor: id,
      quarantines: [],
    },
  });
}

function openPinningReader(path: string): Database.Database {
  growWal(path);
  const reader = new Database(path, { fileMustExist: true });
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) AS n FROM bench_wal_pad").get();
  return reader;
}

function growWal(path: string): void {
  const pad = new Database(path);
  try {
    pad.exec("CREATE TABLE IF NOT EXISTS bench_wal_pad (id INTEGER PRIMARY KEY, blob BLOB)");
    const insert = pad.prepare("INSERT INTO bench_wal_pad (blob) VALUES (randomblob(?))");
    const write = pad.transaction((chunks: number) => {
      for (let index = 0; index < chunks; index += 1) {
        insert.run(PAD_CHUNK_BYTES);
      }
    });
    write(WAL_CHECKPOINT_BYTES / PAD_CHUNK_BYTES);
  } finally {
    pad.close();
  }
}

async function walFileBytes(path: string): Promise<number> {
  try {
    return (await stat(`${path}-wal`)).size;
  } catch {
    return 0;
  }
}

function added(
  before: readonly SyncMetricAggregate[],
  after: readonly SyncMetricAggregate[],
  name: SyncMetricAggregate["name"],
): number {
  return count(after, name) - count(before, name);
}

function count(rows: readonly SyncMetricAggregate[], name: SyncMetricAggregate["name"]): number {
  return rows
    .filter((row) => row.name === name)
    .reduce((sum, row) => sum + row.count, 0);
}
