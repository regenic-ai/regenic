const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const Database = require("better-sqlite3");
const {
  maintainLegacyThreadSummaryFile,
  purgeLegacyThreadSummary,
  vacuumDatabaseInto,
} = require("../dist/sqlite/legacy-thread-summary");

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const HASH_SHARED = "d".repeat(64);
const HASH_EVIDENCE = "e".repeat(64);
const HASH_KEPT = "f".repeat(64);

function openFixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE blobs (
      content_hash TEXT PRIMARY KEY,
      media_type TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      state TEXT NOT NULL,
      unreferenced_at TEXT
    );
    CREATE TABLE blob_references (
      owner_org_id TEXT NOT NULL,
      owner_type TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      reference_kind TEXT NOT NULL,
      content_hash TEXT NOT NULL REFERENCES blobs(content_hash),
      created_at TEXT NOT NULL,
      PRIMARY KEY (owner_org_id, owner_type, owner_id, reference_kind, content_hash)
    );
    CREATE INDEX blob_references_owner_idx
      ON blob_references (owner_org_id, owner_type, owner_id);
    CREATE TABLE context_artifacts (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      generation TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (org_id, id)
    );
    CREATE TABLE context_artifact_states (
      org_id TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      status TEXT NOT NULL,
      decided_at TEXT NOT NULL,
      PRIMARY KEY (org_id, artifact_id),
      FOREIGN KEY (org_id, artifact_id) REFERENCES context_artifacts(org_id, id)
    );
    CREATE TABLE context_artifact_segments (
      org_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (org_id, content_hash)
    );
    CREATE TABLE context_projection_checkpoints (
      org_id TEXT NOT NULL,
      projector_id TEXT NOT NULL,
      generation TEXT NOT NULL,
      algorithm_version TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      watermark TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (org_id, projector_id, generation)
    );
  `);
  const blob = db.prepare(`
    INSERT INTO blobs (content_hash, media_type, byte_size, created_at, state)
    VALUES (?, 'text/plain', 1, '2026-12-05T00:00:00.000Z', 'protected')
  `);
  for (const hash of [HASH_EVIDENCE, HASH_KEPT]) blob.run(hash);
  db.prepare(`
    INSERT INTO context_artifacts (
      org_id, id, kind, status, generation, recorded_at, payload_json
    ) VALUES
      ('org', 'legacy', 'thread_summary', 'accepted', 'g', '2026-12-05T00:00:00.000Z', ?),
      ('org', 'other-summary', 'thread_summary', 'accepted', 'g', '2026-12-05T00:00:00.000Z', ?),
      ('org', 'kept', 'daily_note', 'accepted', 'g', '2026-12-05T00:00:00.000Z', ?)
  `).run(
    JSON.stringify({
      algorithm_version: "thread-summary-deterministic-v2",
      segment: HASH_A,
      shared: HASH_SHARED,
    }),
    JSON.stringify({ algorithm_version: "thread-summary-other", segment: HASH_C }),
    JSON.stringify({ algorithm_version: "daily-note", segment: HASH_SHARED }),
  );
  db.prepare(`
    INSERT INTO context_artifact_states (org_id, artifact_id, status, decided_at)
    VALUES ('org', 'legacy', 'accepted', '2026-12-05T00:00:00.000Z'),
           ('org', 'kept', 'accepted', '2026-12-05T00:00:00.000Z')
  `).run();
  db.prepare(`
    INSERT INTO context_artifact_segments (org_id, content_hash, payload_json)
    VALUES ('org', ?, ?), ('org', ?, '{}'), ('org', ?, '{}'), ('org', ?, '{}')
  `).run(HASH_A, JSON.stringify({ child: HASH_B }), HASH_B, HASH_C, HASH_SHARED);
  db.prepare(`
    INSERT INTO blob_references (
      owner_org_id, owner_type, owner_id, reference_kind, content_hash, created_at
    ) VALUES
      ('org', 'context_artifact', 'legacy', 'evidence', ?, '2026-12-05T00:00:00.000Z'),
      ('org', 'context_artifact', 'legacy', 'evidence', ?, '2026-12-05T00:00:00.000Z'),
      ('org', 'event', 'event-1', 'body', ?, '2026-12-05T00:00:00.000Z')
  `).run(HASH_EVIDENCE, HASH_KEPT, HASH_KEPT);
  db.prepare(`
    INSERT INTO context_projection_checkpoints (
      org_id, projector_id, generation, algorithm_version, sequence, watermark, updated_at, payload_json
    ) VALUES
      ('org', 'thread-summary-deterministic', 'g', 'thread-summary-deterministic-v2', 1, 'w', '2026-12-05T00:00:00.000Z', '{}'),
      ('org', 'other', 'g', 'other-algorithm', 1, 'w', '2026-12-05T00:00:00.000Z', '{}')
  `).run();
  return db;
}

describe("legacy thread summary purge", () => {
  it("removes the retired projection and keeps everything it does not own", () => {
    const db = openFixture();
    const result = purgeLegacyThreadSummary(db, "2026-12-05T01:00:00.000Z");
    assert.deepEqual(result, {
      artifacts: 1,
      states: 1,
      references: 2,
      segments: 2,
      checkpoints: 1,
      blobs_marked: 1,
      index_dropped: true,
    });
    assert.deepEqual(
      db.prepare("SELECT id FROM context_artifacts ORDER BY id").all().map((row) => row.id),
      ["kept", "other-summary"],
    );
    assert.deepEqual(
      db.prepare("SELECT content_hash FROM context_artifact_segments ORDER BY content_hash")
        .all().map((row) => row.content_hash),
      [HASH_C, HASH_SHARED],
    );
    assert.equal(
      db.prepare("SELECT unreferenced_at FROM blobs WHERE content_hash = ?").get(HASH_EVIDENCE).unreferenced_at,
      "2026-12-05T01:00:00.000Z",
    );
    assert.equal(
      db.prepare("SELECT unreferenced_at FROM blobs WHERE content_hash = ?").get(HASH_KEPT).unreferenced_at,
      null,
    );
    assert.equal(
      db.prepare("SELECT algorithm_version FROM context_projection_checkpoints").get().algorithm_version,
      "other-algorithm",
    );
    assert.equal(
      db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = 'blob_references_owner_idx'").get(),
      undefined,
    );
    db.close();
  });

  it("copies a database with incremental vacuum and does not touch the source", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-vacuum-"));
    try {
      const sourcePath = join(root, "source.db");
      const destination = join(root, "copied.db");
      const source = new Database(sourcePath);
      source.exec("CREATE TABLE kept (id INTEGER PRIMARY KEY); INSERT INTO kept (id) VALUES (1);");
      vacuumDatabaseInto(source, destination);
      assert.equal(source.prepare("SELECT id FROM kept").get().id, 1);
      source.close();
      const copied = new Database(destination);
      assert.equal(copied.prepare("SELECT id FROM kept").get().id, 1);
      assert.equal(copied.pragma("auto_vacuum", { simple: true }), 2);
      copied.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("backs up, purges, and compacts into a new file without replacing the source", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-maintain-"));
    const sourcePath = join(root, "source.db");
    const backup = join(root, "backup.db");
    const destination = join(root, "compact.db");
    const fixture = openFixture();
    try {
      await fixture.backup(sourcePath);
      fixture.close();
      const result = await maintainLegacyThreadSummaryFile(sourcePath, {
        backup,
        destination,
        now: "2026-12-05T01:00:00.000Z",
      });
      assert.equal(result.purge.artifacts, 1);
      assert.equal(existsSync(sourcePath), true);
      const source = new Database(sourcePath);
      assert.equal(source.prepare("SELECT id FROM context_artifacts WHERE id = 'legacy'").get(), undefined);
      assert.equal(source.prepare("SELECT id FROM context_artifacts WHERE id = 'kept'").get().id, "kept");
      source.close();
      const saved = new Database(backup);
      assert.equal(saved.prepare("SELECT id FROM context_artifacts WHERE id = 'legacy'").get().id, "legacy");
      saved.close();
      const compact = new Database(destination);
      assert.equal(compact.prepare("SELECT id FROM context_artifacts WHERE id = 'legacy'").get(), undefined);
      assert.equal(compact.pragma("auto_vacuum", { simple: true }), 2);
      compact.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops before copying when another connection holds the database", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-maintain-lock-"));
    const sourcePath = join(root, "source.db");
    const backup = join(root, "backup.db");
    const destination = join(root, "compact.db");
    const source = new Database(sourcePath);
    source.exec("CREATE TABLE kept (id INTEGER PRIMARY KEY);");
    source.close();
    const holder = new Database(sourcePath);
    holder.exec("BEGIN EXCLUSIVE");
    try {
      await assert.rejects(
        maintainLegacyThreadSummaryFile(sourcePath, {
          backup,
          destination,
          now: "2026-12-05T01:00:00.000Z",
        }),
        /Stop Regenic/,
      );
      assert.equal(existsSync(backup), false);
      assert.equal(existsSync(destination), false);
    } finally {
      holder.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
