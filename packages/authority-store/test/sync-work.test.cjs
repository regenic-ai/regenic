const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, afterEach, describe, it } = require("node:test");
const { Client } = require("pg");
const {
  SqliteAuthorityStore,
  SqliteSplitAuthorityStore,
} = require("../dist/sqlite");
const { PostgresAuthorityStore } = require("../dist/postgres");

const roots = [];
const installation = {
  id: "installation-1",
  org_id: "local-owner",
  connector_type: "fake-poll",
  status: "enabled",
  config: {},
  created_at: "2026-09-21T00:00:00.000Z",
};

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

async function createRoot() {
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-work-"));
  roots.push(root);
  return root;
}

async function seedInstallation(store) {
  await store.createInstallation(installation);
}

async function seedRun(store, extras = {}) {
  await store.createSyncRun({
    id: extras.id ?? "run-1",
    org_id: installation.org_id,
    installation_id: installation.id,
    mode: extras.mode ?? "quick_start",
    now: extras.now ?? "2026-09-21T00:00:00.000Z",
  });
}

async function seedWork(store, extras = {}) {
  return store.enqueueSyncWork({
    id: extras.id ?? "work-1",
    run_id: extras.run_id ?? "run-1",
    installation_id: installation.id,
    stream_key: extras.stream_key ?? "s-live",
    lane: extras.lane ?? "live",
    next_due_at: extras.next_due_at ?? "2026-09-21T00:00:00.000Z",
    generation: extras.generation ?? 1,
    now: extras.now ?? "2026-09-21T00:00:00.000Z",
  });
}

describe("SQLite durable sync work", () => {
  it("does not open an incomplete census when the first stream is a push", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await store.noteSyncCatalogStream({
      installation_id: installation.id,
      stream_key: "room-9",
      thread_id: "fake-poll:room-9",
      now: "2026-11-16T00:01:00.000Z",
    });
    const head = await store.getSyncCatalogHead(installation.id);
    assert.equal(head.has_cursor, false);
    assert.equal(head.page_cursor, false);
    assert.equal(head.complete, false);
    assert.equal(head.member_count, 1);
    const catalog = await store.getSyncCatalog(installation.id);
    assert.equal(catalog.catalog, null);
    assert.equal(catalog.members[0]?.generation, 0);
    store.close();
  });

  it("drops a push-only member when the first census leaves it out", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await store.noteSyncCatalogStream({
      installation_id: installation.id,
      stream_key: "room-9",
      thread_id: "fake-poll:room-9",
      now: "2026-11-16T00:01:00.000Z",
    });
    await store.applySyncCatalogPage({
      installation_id: installation.id,
      members: [{ stream_key: "chat:kept", thread_id: "fake-poll:kept" }],
      now: "2026-11-16T00:02:00.000Z",
      next_cursor: "p2",
      complete: false,
    });
    await store.applySyncCatalogPage({
      installation_id: installation.id,
      members: [{ stream_key: "chat:kept", thread_id: "fake-poll:kept" }],
      now: "2026-11-16T00:03:00.000Z",
      complete: true,
    });
    const catalog = await store.getSyncCatalog(installation.id);
    assert.deepEqual(
      catalog.members.map((item) => item.stream_key),
      ["chat:kept"],
    );
    store.close();
  });

  it("reserves half a history claim for chats that have not imported a page", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    const early = "2026-09-21T00:00:00.000Z";
    const later = "2026-09-21T00:01:00.000Z";
    for (let index = 0; index < 4; index += 1) {
      const streamKey = `old-${index}`;
      await store.enqueueSyncWork({
        id: `old-work-${index}`,
        installation_id: installation.id,
        stream_key: streamKey,
        lane: "history",
        next_due_at: early,
        generation: 1,
        now: early,
      });
      await store.putSyncState({
        installation_id: installation.id,
        stream_key: streamKey,
        phase: "history",
        history_cursor: "page",
        media_pending: false,
        generation: 1,
        updated_at: early,
      });
    }
    for (let index = 0; index < 2; index += 1) {
      await store.enqueueSyncWork({
        id: `new-work-${index}`,
        installation_id: installation.id,
        stream_key: `new-${index}`,
        lane: "history",
        next_due_at: early,
        generation: 1,
        now: later,
      });
    }
    const claimed = await store.claimSyncWork({
      owner: "history",
      now: later,
      lease_ms: 30_000,
      limit: 4,
      lanes: ["history"],
      unassigned: true,
      reserve_first_page: true,
    });
    const ids = claimed.map((item) => item.id);
    assert.deepEqual(ids.filter((id) => id.startsWith("new-")).sort(), [
      "new-work-0",
      "new-work-1",
    ]);
    assert.equal(ids.filter((id) => id.startsWith("old-")).length, 2);
    store.close();
  });

  it("keeps a pushed stream that arrives after the directory is complete", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await store.applySyncCatalogPage({
      installation_id: installation.id,
      members: [{ stream_key: "chat:old", thread_id: "fake-poll:old" }],
      now: "2026-11-16T00:00:00.000Z",
      complete: true,
    });
    await store.noteSyncCatalogStream({
      installation_id: installation.id,
      stream_key: "room-9",
      thread_id: "fake-poll:room-9",
      now: "2026-11-16T00:01:00.000Z",
    });
    const head = await store.getSyncCatalogHead(installation.id);
    assert.equal(head.complete, true);
    assert.equal(head.member_count, 2);
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: "room-9",
      phase: "history",
      media_pending: false,
      generation: 1,
      updated_at: "2026-11-16T00:01:00.000Z",
    });
    assert.equal((await store.getSyncState(installation.id, "room-9"))?.phase, "history");
    const catalog = await store.getSyncCatalog(installation.id);
    assert.deepEqual(
      catalog.members.map((item) => item.stream_key).sort(),
      ["chat:old", "room-9"],
    );
    store.close();
  });

  it("writes sync state in the same note and still drops a stream a later census omits", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await store.applySyncCatalogPage({
      installation_id: installation.id,
      members: [{ stream_key: "chat:old", thread_id: "fake-poll:old" }],
      now: "2026-11-16T00:00:00.000Z",
      complete: true,
    });
    await store.noteSyncCatalogStream({
      installation_id: installation.id,
      stream_key: "room-9",
      thread_id: "fake-poll:room-9",
      now: "2026-11-16T00:01:00.000Z",
      sync_state: {
        installation_id: installation.id,
        stream_key: "room-9",
        phase: "history",
        media_pending: false,
        generation: 1,
        updated_at: "2026-11-16T00:01:00.000Z",
      },
    });
    assert.equal((await store.getSyncState(installation.id, "room-9"))?.phase, "history");
    const owed = await store.listUnassignedSyncWorkIdentities({
      installation_id: installation.id,
    });
    assert.equal(
      owed.some((work) => work.stream_key === "room-9" && work.lane === "history"),
      true,
    );
    await store.applySyncCatalogPage({
      installation_id: installation.id,
      members: [{ stream_key: "chat:old", thread_id: "fake-poll:old" }],
      now: "2026-11-16T00:02:00.000Z",
      complete: true,
      replaces: true,
    });
    assert.equal(await store.getSyncState(installation.id, "room-9"), null);
    store.close();
  });

  it("claims by priority, completes a run, and survives restart", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    let store = new SqliteAuthorityStore(path);
    await seedInstallation(store);
    await seedRun(store);
    await seedWork(store, { id: "history-1", stream_key: "s-history", lane: "history" });
    await seedWork(store, { id: "live-1", stream_key: "s-live", lane: "live" });

    const claimed = await store.claimSyncWork({
      owner: "worker-a",
      now: "2026-09-21T00:00:01.000Z",
      lease_ms: 30_000,
      limit: 2,
    });
    assert.deepEqual(
      claimed.map((work) => work.lane),
      ["live", "history"],
    );
    for (const work of claimed) {
      await store.settleSyncWork({
        id: work.id,
        owner: "worker-a",
        now: "2026-09-21T00:00:02.000Z",
        outcome: "succeeded",
        accepted_count: 2,
      });
    }
    store.close();

    store = new SqliteAuthorityStore(path);
    const run = await store.getSyncRun("run-1", installation.org_id);
    assert.equal(run.status, "succeeded");
    assert.equal(run.total_work, 2);
    assert.equal(run.completed_work, 2);
    assert.equal(run.accepted_count, 4);
    store.close();
  });

  it("reclaims expired work and respects pause and cancel", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await seedRun(store, { mode: "archive" });
    await seedWork(store, { stream_key: "s1", lane: "history" });
    await store.claimSyncWork({
      owner: "worker-a",
      now: "2026-09-21T00:00:01.000Z",
      lease_ms: 1_000,
      limit: 1,
    });
    await store.commandSyncRun({
      id: "run-1",
      org_id: installation.org_id,
      command: "pause",
      now: "2026-09-21T00:00:02.000Z",
    });
    assert.deepEqual(
      await store.claimSyncWork({
        owner: "worker-b",
        now: "2026-09-21T00:00:03.000Z",
        lease_ms: 1_000,
        limit: 1,
      }),
      [],
    );
    await store.commandSyncRun({
      id: "run-1",
      org_id: installation.org_id,
      command: "resume",
      now: "2026-09-21T00:00:04.000Z",
    });
    const reclaimed = await store.claimSyncWork({
      owner: "worker-b",
      now: "2026-09-21T00:00:04.000Z",
      lease_ms: 1_000,
      limit: 1,
    });
    assert.equal(reclaimed.length, 1);
    assert.equal(reclaimed[0].attempts, 2);
    await store.commandSyncRun({
      id: "run-1",
      org_id: installation.org_id,
      command: "cancel",
      now: "2026-09-21T00:00:05.000Z",
    });
    assert.equal(
      (await store.getSyncRun("run-1", installation.org_id)).status,
      "cancelled",
    );
    store.close();
  });

  it("clears the claim streak after a clean retry", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await seedRun(store);
    await seedWork(store, { stream_key: "s-history", lane: "history" });
    const [claimed] = await store.claimSyncWork({
      owner: "worker-a",
      now: "2026-09-21T00:00:01.000Z",
      lease_ms: 30_000,
      limit: 1,
    });
    assert.equal(claimed.attempts, 1);
    const clean = await store.settleSyncWork({
      id: claimed.id,
      owner: "worker-a",
      now: "2026-09-21T00:00:02.000Z",
      outcome: "retry",
      next_due_at: "2026-09-21T00:00:02.000Z",
    });
    assert.equal(clean.attempts, 0);
    const [again] = await store.claimSyncWork({
      owner: "worker-a",
      now: "2026-09-21T00:00:03.000Z",
      lease_ms: 30_000,
      limit: 1,
    });
    assert.equal(again.attempts, 1);
    const failed = await store.settleSyncWork({
      id: again.id,
      owner: "worker-a",
      now: "2026-09-21T00:00:04.000Z",
      outcome: "retry",
      next_due_at: "2026-09-21T00:00:14.000Z",
      error_code: "sync_failed",
    });
    assert.equal(failed.attempts, 1);
    store.close();
  });

  it("deletes only terminal sync runs and detaches retained work rows", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await seedRun(store);
    await seedWork(store);

    assert.equal(
      await store.deleteSyncRun({ id: "run-1", org_id: installation.org_id }),
      false,
    );
    await store.commandSyncRun({
      id: "run-1",
      org_id: installation.org_id,
      command: "cancel",
      now: "2026-09-21T00:00:01.000Z",
    });
    assert.equal(
      await store.deleteSyncRun({ id: "run-1", org_id: installation.org_id }),
      true,
    );
    assert.equal(await store.getSyncRun("run-1", installation.org_id), null);
    assert.deepEqual(
      await store.listSyncRuns({ org_id: installation.org_id }),
      [],
    );
    store.close();
  });

  it("lists selected cursors in one read", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await store.acquireLease({
      installation_id: installation.id,
      stream_key: "alpha",
      lease_owner: "worker-a",
      now: "2026-09-21T00:00:00.000Z",
      lease_duration_ms: 1_000,
    });
    await store.acquireLease({
      installation_id: installation.id,
      stream_key: "beta",
      lease_owner: "worker-a",
      now: "2026-09-21T00:00:00.000Z",
      lease_duration_ms: 1_000,
    });
    const cursors = await store.listCursors(installation.id, ["beta"]);
    assert.deepEqual(
      cursors.map((cursor) => cursor.stream_key),
      ["beta"],
    );
    store.close();
  });

  it("uninstalls leftover sync work with the installation", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await seedRun(store);
    await seedWork(store);
    assert.equal(
      await store.deleteInstallation(installation.id, installation.org_id),
      true,
    );
    assert.equal(await store.getSyncRun("run-1", installation.org_id), null);
    store.close();
  });

  it("clears durable sync work with operational data", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await seedRun(store);
    await seedWork(store);
    const cleared = await store.clearOperationalData(
      installation.org_id,
      "2026-09-21T00:01:00.000Z",
    );
    assert.equal(cleared.kept.connectors, 1);
    assert.equal(await store.getSyncRun("run-1", installation.org_id), null);
    assert.deepEqual(
      await store.claimSyncWork({
        owner: "worker-a",
        now: "2026-09-21T00:01:01.000Z",
        lease_ms: 1_000,
        limit: 1,
      }),
      [],
    );
    store.close();
  });

  it("claims unassigned background work without taking a user run", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await seedRun(store);
    await seedWork(store, { id: "run-work", stream_key: "s-run" });
    await store.enqueueSyncWork({
      id: "due-work",
      installation_id: installation.id,
      stream_key: "s-due",
      lane: "live",
      next_due_at: "2026-09-21T00:00:00.000Z",
      generation: 1,
      now: "2026-09-21T00:00:00.000Z",
    });
    const claimed = await store.claimSyncWork({
      owner: "planner",
      now: "2026-09-21T00:00:01.000Z",
      lease_ms: 1_000,
      limit: 8,
      unassigned: true,
    });
    assert.deepEqual(
      claimed.map((work) => work.id),
      ["due-work"],
    );
    store.close();
  });

  it("enqueues 10_000 unassigned rows in one batch without duplicating upserts", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    const now = "2026-09-21T00:00:00.000Z";
    const later = "2026-09-21T00:05:00.000Z";
    const items = Array.from({ length: 10_000 }, (_, index) => ({
      id: `due-${index}`,
      installation_id: installation.id,
      stream_key: `channel:C${index}`,
      lane: "live",
      next_due_at: later,
      generation: 1,
      now,
    }));
    const started = Date.now();
    assert.equal(await store.enqueueSyncWorkMany(items), 10_000);
    const elapsed = Date.now() - started;
    assert.equal(
      await store.enqueueSyncWorkMany(
        items.map((item) => ({
          ...item,
          id: `${item.id}-again`,
          next_due_at: now,
        })),
      ),
      10_000,
    );
    const identities = await store.listUnassignedSyncWorkIdentities({
      installation_id: installation.id,
    });
    assert.equal(identities.length, 10_000);
    const claimed = await store.claimSyncWork({
      owner: "planner",
      now: "2026-09-21T00:00:01.000Z",
      lease_ms: 1_000,
      limit: 8,
      unassigned: true,
    });
    assert.equal(claimed.length, 8);
    assert.ok(claimed.every((work) => work.next_due_at === now));
    assert.ok(elapsed < 1_000, `enqueueSyncWorkMany(10k) took ${elapsed}ms`);
    store.close();
  });

  it("wakes unassigned pending work by stream_key", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    await store.enqueueSyncWork({
      id: "due-work",
      installation_id: installation.id,
      stream_key: "channel:C123",
      lane: "live",
      next_due_at: "2026-09-21T00:05:00.000Z",
      generation: 1,
      now: "2026-09-21T00:00:00.000Z",
    });
    assert.equal(
      await store.hasUnassignedSyncWork({
        installation_id: installation.id,
        lanes: ["interactive", "live", "media"],
      }),
      true,
    );
    const woken = await store.wakeUnassignedSyncWork({
      installation_id: installation.id,
      stream_keys: ["channel:C123"],
      now: "2026-09-21T00:00:02.000Z",
    });
    assert.equal(woken, 1);
    const claimed = await store.claimSyncWork({
      owner: "planner",
      now: "2026-09-21T00:00:02.000Z",
      lease_ms: 1_000,
      limit: 1,
      unassigned: true,
    });
    assert.equal(claimed[0].next_due_at, "2026-09-21T00:00:02.000Z");
    store.close();
  });
});

describe("SQLite split durable sync work", () => {
  it("claims through the write worker and reads the run from the reader", async () => {
    const root = await createRoot();
    const store = await SqliteSplitAuthorityStore.open(join(root, "authority.db"));
    try {
      await seedInstallation(store);
      await seedRun(store);
      await seedWork(store);
      const claimed = await store.claimSyncWork({
        owner: "split-worker",
        now: "2026-09-21T00:00:01.000Z",
        lease_ms: 30_000,
        limit: 1,
      });
      assert.equal(claimed.length, 1);
      const run = await store.getSyncRun("run-1", installation.org_id);
      assert.equal(run.status, "running");
      const batched = await store.enqueueSyncWorkMany([
        {
          id: "split-batch-1",
          installation_id: installation.id,
          stream_key: "s-live-2",
          lane: "live",
          next_due_at: "2026-09-21T00:00:00.000Z",
          generation: 1,
          now: "2026-09-21T00:00:02.000Z",
        },
      ]);
      assert.equal(batched, 1);
      assert.equal(
        (
          await store.listUnassignedSyncWorkIdentities({
            installation_id: installation.id,
          })
        ).length,
        1,
      );
    } finally {
      await store.close();
    }
  });

  it("batches 10_000 unassigned rows through the write worker", async () => {
    const root = await createRoot();
    const store = await SqliteSplitAuthorityStore.open(join(root, "authority.db"));
    try {
      await seedInstallation(store);
      const now = "2026-09-21T00:00:00.000Z";
      const items = Array.from({ length: 10_000 }, (_, index) => ({
        id: `due-${index}`,
        installation_id: installation.id,
        stream_key: `channel:C${index}`,
        lane: "live",
        next_due_at: now,
        generation: 1,
        now,
      }));
      const started = Date.now();
      assert.equal(await store.enqueueSyncWorkMany(items), 10_000);
      const elapsed = Date.now() - started;
      assert.equal(
        (
          await store.listUnassignedSyncWorkIdentities({
            installation_id: installation.id,
          })
        ).length,
        10_000,
      );
      assert.ok(
        elapsed < 2_000,
        `split enqueueSyncWorkMany(10k) took ${elapsed}ms`,
      );
    } finally {
      await store.close();
    }
  });
});

const describePg = process.env.TEST_DATABASE_URL?.trim() ? describe : describe.skip;

describePg("postgres concurrent sync work claim", () => {
  const stores = [];

  after(async () => {
    await Promise.all(stores.splice(0).map((store) => store.close()));
  });

  async function isolatedUrl() {
    const schema = `s${randomUUID().replaceAll("-", "")}`;
    const client = new Client({
      connectionString: process.env.TEST_DATABASE_URL.trim(),
    });
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await client.end();
    }
    const url = new URL(process.env.TEST_DATABASE_URL.trim());
    url.searchParams.set("options", `-csearch_path=${schema}`);
    return url.toString();
  }

  it("does not let two claimers take the same work row", async () => {
    const connectionString = await isolatedUrl();
    const writer = await PostgresAuthorityStore.open(connectionString);
    const first = await PostgresAuthorityStore.open(connectionString);
    const second = await PostgresAuthorityStore.open(connectionString);
    stores.push(writer, first, second);
    await writer.createInstallation(installation);
    await writer.createSyncRun({
      id: "run-1",
      org_id: installation.org_id,
      installation_id: installation.id,
      mode: "quick_start",
      now: "2026-09-21T00:00:00.000Z",
    });
    await writer.enqueueSyncWork({
      id: "work-1",
      run_id: "run-1",
      installation_id: installation.id,
      stream_key: "s-live",
      lane: "live",
      next_due_at: "2026-09-21T00:00:00.000Z",
      generation: 1,
      now: "2026-09-21T00:00:00.000Z",
    });
    const now = "2026-09-21T00:00:01.000Z";
    const [left, right] = await Promise.all([
      first.claimSyncWork({
        owner: "worker-a",
        now,
        lease_ms: 60_000,
        limit: 10,
      }),
      second.claimSyncWork({
        owner: "worker-b",
        now,
        lease_ms: 60_000,
        limit: 10,
      }),
    ]);
    const ids = [...left, ...right].map((work) => work.id);
    assert.equal(ids.length, 1);
    assert.equal(ids[0], "work-1");
  });

  it("claims a batch once and rejects the other owner's settle", async () => {
    const count = 32;
    const connectionString = await isolatedUrl();
    const writer = await PostgresAuthorityStore.open(connectionString);
    const first = await PostgresAuthorityStore.open(connectionString);
    const second = await PostgresAuthorityStore.open(connectionString);
    stores.push(writer, first, second);
    await writer.createInstallation(installation);
    await writer.createSyncRun({
      id: "run-batch",
      org_id: installation.org_id,
      installation_id: installation.id,
      mode: "quick_start",
      now: "2026-09-21T00:00:00.000Z",
    });
    const now = "2026-09-21T00:00:01.000Z";
    assert.equal(await writer.enqueueSyncWorkMany(Array.from({ length: count }, (_, index) => ({
      id: `work-${index}`,
      run_id: "run-batch",
      installation_id: installation.id,
      stream_key: `s-${index}`,
      lane: "live",
      next_due_at: "2026-09-21T00:00:00.000Z",
      generation: 1,
      now: "2026-09-21T00:00:00.000Z",
    }))), count);
    const [left, right] = await Promise.all([
      first.claimSyncWork({
        owner: "worker-a",
        now,
        lease_ms: 60_000,
        limit: count,
      }),
      second.claimSyncWork({
        owner: "worker-b",
        now,
        lease_ms: 60_000,
        limit: count,
      }),
    ]);
    const claimed = [...left, ...right];
    const ids = claimed.map((work) => work.id);
    assert.equal(new Set(ids).size, count);
    assert.equal(ids.length, count);
    let settled = 0;
    let rejected = 0;
    for (const work of left) {
      assert.ok(await first.settleSyncWork({
        id: work.id,
        owner: "worker-a",
        now,
        outcome: "succeeded",
      }));
      assert.equal(await second.settleSyncWork({
        id: work.id,
        owner: "worker-b",
        now,
        outcome: "succeeded",
      }), null);
      settled += 1;
      rejected += 1;
    }
    for (const work of right) {
      assert.ok(await second.settleSyncWork({
        id: work.id,
        owner: "worker-b",
        now,
        outcome: "succeeded",
      }));
      assert.equal(await first.settleSyncWork({
        id: work.id,
        owner: "worker-a",
        now,
        outcome: "succeeded",
      }), null);
      settled += 1;
      rejected += 1;
    }
    assert.equal(settled, count);
    assert.equal(rejected, count);
  });
});

describe("phase writes owe their lanes", () => {
  it("owes history without ever creating a latest-poll row", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    const first = "2026-09-21T00:00:00.000Z";
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: "chat:1",
      phase: "history",
      media_pending: true,
      generation: 1,
      live_cursor: "{\"blob\":\"cursor\"}",
      history_cursor: "{\"token\":\"page\"}",
      updated_at: first,
    });
    assert.deepEqual(await store.listSyncWorkGaps(installation.id), []);
    const claimed = await store.claimSyncWork({
      owner: "worker",
      now: first,
      lease_ms: 60_000,
      limit: 8,
      installation_id: installation.id,
      unassigned: true,
    });
    assert.deepEqual(
      claimed.map((work) => work.lane).sort(),
      ["history", "media"],
    );
    assert.ok(claimed.every((work) => work.next_due_at === first));
    await store.settleSyncWork({
      id: claimed.find((work) => work.lane === "history").id,
      owner: "worker",
      now: first,
      outcome: "succeeded",
    });
    const gaps = await store.listSyncWorkGaps(installation.id);
    assert.deepEqual(
      gaps.map((gap) => gap.missing_lane),
      ["history"],
    );
    assert.equal("live_cursor" in gaps[0], false);
    assert.equal("history_cursor" in gaps[0], false);
    const later = "2026-09-21T00:00:30.000Z";
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: "chat:1",
      phase: "steady",
      media_pending: false,
      generation: 1,
      updated_at: later,
    });
    const pending = await store.claimSyncWork({
      owner: "worker-b",
      now: later,
      lease_ms: 60_000,
      limit: 8,
      installation_id: installation.id,
      unassigned: true,
    });
    assert.deepEqual(
      pending.map((work) => work.lane).sort(),
      [],
    );
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: "chat:2",
      phase: "history",
      media_pending: true,
      generation: 1,
      updated_at: later,
    });
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: "chat:2",
      phase: "steady",
      media_pending: false,
      generation: 1,
      updated_at: later,
    });
    const dropped = await store.claimSyncWork({
      owner: "worker-c",
      now: later,
      lease_ms: 60_000,
      limit: 8,
      installation_id: installation.id,
      lanes: ["history", "media"],
      unassigned: true,
    });
    assert.deepEqual(dropped, []);
    await store.updateInstallationConfig({
      id: installation.id,
      org_id: installation.org_id,
      config: { history_policy: "incremental", sync_mode: "conversation" },
      updated_at: later,
    });
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: "chat:3",
      phase: "history",
      media_pending: false,
      generation: 1,
      updated_at: later,
    });
    const incremental = await store.claimSyncWork({
      owner: "worker-d",
      now: later,
      lease_ms: 60_000,
      limit: 8,
      installation_id: installation.id,
      unassigned: true,
    });
    assert.deepEqual(incremental, []);
    store.close();
  });

  it("pages unseeded catalog members without loading phase cursors", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    const now = "2026-09-21T00:00:00.000Z";
    await store.applySyncCatalogPage({
      installation_id: installation.id,
      members: [
        { stream_key: "chat:new", thread_id: "t-new" },
        { stream_key: "chat:older", thread_id: "t-old" },
      ],
      now,
      complete: true,
    });
    const head = await store.getSyncCatalogHead(installation.id);
    assert.equal(head.member_count, 2);
    assert.equal(head.complete, true);
    assert.equal(head.has_cursor, true);
    assert.deepEqual(await store.listSyncWorkGaps(installation.id), []);
    const page = await store.listSyncWorkGaps(installation.id, {
      unseeded_limit: 1,
    });
    assert.equal(page.length, 1);
    assert.equal(page[0].phase, "unseeded");
    assert.equal(page[0].missing_lane, "live");
    assert.equal("live_cursor" in page[0], false);
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: page[0].stream_key,
      phase: "steady",
      media_pending: false,
      generation: 1,
      updated_at: now,
    });
    const after = await store.listSyncWorkGaps(installation.id, {
      unseeded_limit: 8,
    });
    assert.equal(
      after.some((gap) => gap.stream_key === page[0].stream_key && gap.phase === "unseeded"),
      false,
    );
    assert.equal(after.filter((gap) => gap.phase === "unseeded").length, 1);
    store.close();
  });
});

describe("a completed directory drops streams that left", () => {
  it("stops sync for chats a replacement page removed", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await seedInstallation(store);
    const now = "2026-10-12T00:00:00.000Z";
    await store.applySyncCatalogPage({
      installation_id: installation.id,
      members: [
        { stream_key: "chat:keep", thread_id: "t-keep" },
        { stream_key: "chat:drop", thread_id: "t-drop" },
      ],
      now,
      next_cursor: "page-2",
      complete: false,
    });
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: "chat:drop",
      phase: "history",
      media_pending: false,
      generation: 1,
      updated_at: now,
    });
    await store.applySyncCatalogPage({
      installation_id: installation.id,
      members: [{ stream_key: "chat:keep", thread_id: "t-keep" }],
      now: "2026-10-12T00:01:00.000Z",
      complete: true,
      replaces: true,
    });
    assert.equal(await store.getSyncState(installation.id, "chat:drop"), null);
    const claimed = await store.claimSyncWork({
      owner: "worker",
      now: "2026-10-12T00:01:00.000Z",
      lease_ms: 60_000,
      limit: 10,
      installation_id: installation.id,
      unassigned: true,
    });
    assert.equal(
      claimed.some((work) => work.stream_key === "chat:drop"),
      false,
    );
    await store.putSyncState({
      installation_id: installation.id,
      stream_key: "chat:drop",
      phase: "history",
      media_pending: false,
      generation: 1,
      updated_at: "2026-10-12T00:02:00.000Z",
    });
    assert.equal(await store.getSyncState(installation.id, "chat:drop"), null);
    const catalog = await store.getSyncCatalog(installation.id);
    assert.deepEqual(
      catalog.members.map((member) => member.stream_key),
      ["chat:keep"],
    );
    store.close();
  });
});
