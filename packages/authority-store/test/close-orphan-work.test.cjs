const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { afterEach, test } = require("node:test");
const Database = require("better-sqlite3");
const { SqliteAuthorityStore } = require("../dist/sqlite");

const roots = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true })));
});

async function openStore() {
  const root = await mkdtemp(join(tmpdir(), "regenic-orphan-work-"));
  roots.push(root);
  const path = join(root, "authority.db");
  const store = new SqliteAuthorityStore(path);
  return { store, path };
}

function seedItem(path, item) {
  const db = new Database(path);
  try {
    db.pragma("foreign_keys = OFF");
    db.prepare(`INSERT INTO work_items (
      id, org_id, thread_id, unit_key, record_class, thread_facet, status,
      created_at, updated_at, current_run_id, version, visibility_intent_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      item.id, "local-owner", "slack:C1", item.id, "utterance", "chat", item.status,
      "2026-10-13T00:00:00.000Z", "2026-10-13T00:00:00.000Z", item.current_run_id ?? null, 0, 0,
    );
  } finally {
    db.close();
  }
}

test("a running item whose current run is gone is closed and no longer active", async () => {
  const { store, path } = await openStore();
  try {
    seedItem(path, { id: "ghost", status: "running", current_run_id: "run-missing" });
    const closed = await store.closeOrphanActiveWork("local-owner", "ghost", "2026-12-26T00:00:00.000Z");
    assert.equal(closed.status, "failed");
    assert.equal(closed.current_run_id, "run-missing");
    assert.equal(await store.getActiveWorkRun("local-owner", "ghost"), null);
    assert.equal((await store.listWorkItems("local-owner", { statuses: ["running"] })).length, 0);
  } finally {
    await store.close();
  }
});

function seedRun(path, run) {
  const db = new Database(path);
  try {
    db.pragma("foreign_keys = OFF");
    db.prepare(`INSERT INTO work_runs (
      id, org_id, work_item_id, recipe_id, executor_type, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.id, "local-owner", run.work_item_id, "recipe-1", "session", run.status,
      "2026-10-13T00:00:00.000Z", "2026-10-13T00:00:00.000Z",
    );
  } finally {
    db.close();
  }
}

const NOW = "2026-12-26T00:00:00.000Z";

test("a running item with a live current run is left alone", async () => {
  const { store, path } = await openStore();
  try {
    seedItem(path, { id: "live", status: "running", current_run_id: "run-live" });
    seedRun(path, { id: "run-live", work_item_id: "live", status: "running" });
    assert.equal(await store.closeOrphanActiveWork("local-owner", "live", NOW), null);
    assert.equal((await store.getWorkItem("local-owner", "live")).status, "running");
  } finally {
    await store.close();
  }
});

test("a running item whose pointer lost a still-running run is left alone", async () => {
  const { store, path } = await openStore();
  try {
    seedItem(path, { id: "unpointed", status: "running" });
    seedRun(path, { id: "run-unpointed", work_item_id: "unpointed", status: "running" });
    assert.equal(await store.closeOrphanActiveWork("local-owner", "unpointed", NOW), null);
    assert.equal((await store.getWorkItem("local-owner", "unpointed")).status, "running");
  } finally {
    await store.close();
  }
});

test("a finished current run closes with the status its own lifecycle would store", async () => {
  const { store, path } = await openStore();
  try {
    seedItem(path, { id: "cancelled", status: "running", current_run_id: "run-cancelled" });
    seedRun(path, { id: "run-cancelled", work_item_id: "cancelled", status: "cancelled" });
    seedItem(path, { id: "failed", status: "waiting_human", current_run_id: "run-failed" });
    seedRun(path, { id: "run-failed", work_item_id: "failed", status: "failed" });
    seedItem(path, { id: "completed", status: "running", current_run_id: "run-completed" });
    seedRun(path, { id: "run-completed", work_item_id: "completed", status: "completed" });
    assert.equal((await store.closeOrphanActiveWork("local-owner", "cancelled", NOW)).status, "skipped");
    assert.equal((await store.closeOrphanActiveWork("local-owner", "failed", NOW)).status, "failed");
    assert.equal((await store.closeOrphanActiveWork("local-owner", "completed", NOW)).status, "done");
  } finally {
    await store.close();
  }
});
