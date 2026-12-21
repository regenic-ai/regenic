const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, describe, it } = require("node:test");
const Database = require("better-sqlite3");
const { SqliteAuthorityStore } = require("../dist/sqlite");
const { LATEST_SCHEMA_VERSION } = require("../dist/sqlite/migrations");
const { PG_BASELINE_SQL, PG_MIGRATIONS, PG_SCHEMA_VERSION } = require("../dist/postgres/schema");

const roots = [];

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const OLD_RUN_ITEMS = `
  CREATE TABLE run_items (
    org_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    kind TEXT NOT NULL CHECK (kind IN ('transcript', 'prompt', 'result')),
    body_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (org_id, run_id, seq)
  )
`;

describe("run item source migration", () => {
  it("widens an existing sqlite run_items check and keeps the stored result", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-run-item-source-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const created = new SqliteAuthorityStore(path);
    created.close();

    const legacy = new Database(path);
    legacy.exec(`
      ALTER TABLE run_items RENAME TO run_items_current;
      ${OLD_RUN_ITEMS};
      INSERT INTO run_items (org_id, run_id, seq, kind, body_json, created_at)
        SELECT org_id, run_id, seq, kind, body_json, created_at FROM run_items_current;
      DROP TABLE run_items_current;
      INSERT INTO run_items (org_id, run_id, seq, kind, body_json, created_at)
        VALUES ('local-owner', 'run-1', 1, 'result', '{"summary":"已有结果"}', '2026-12-18T00:00:00.000Z');
      PRAGMA user_version = 111;
    `);
    assert.throws(
      () => legacy.prepare(`
        INSERT INTO run_items (org_id, run_id, seq, kind, body_json, created_at)
          VALUES ('local-owner', 'run-1', 2, 'source', '{"thread_id":"dsh:sess"}', '2026-12-18T00:00:00.000Z')
      `).run(),
      /CHECK constraint failed/,
    );
    legacy.close();

    const store = new SqliteAuthorityStore(path);
    try {
      assert.equal(store.schemaVersion, LATEST_SCHEMA_VERSION);
      assert.equal(LATEST_SCHEMA_VERSION >= 112, true);
    } finally {
      store.close();
    }

    const verified = new Database(path);
    const definition = verified.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run_items'",
    ).get();
    assert.match(definition.sql, /'source'/);
    const kept = verified.prepare(
      "SELECT kind, body_json FROM run_items WHERE org_id = ? AND run_id = ? AND seq = 1",
    ).get("local-owner", "run-1");
    assert.equal(kept.kind, "result");
    assert.equal(JSON.parse(kept.body_json).summary, "已有结果");
    verified.prepare(`
      INSERT INTO run_items (org_id, run_id, seq, kind, body_json, created_at)
        VALUES ('local-owner', 'run-1', 2, 'source', '{"thread_id":"dsh:sess"}', '2026-12-18T00:00:01.000Z')
    `).run();
    const source = verified.prepare(
      "SELECT body_json FROM run_items WHERE seq = 2",
    ).get();
    assert.equal(JSON.parse(source.body_json).thread_id, "dsh:sess");
    assert.throws(
      () => verified.prepare(`
        INSERT INTO run_items (org_id, run_id, seq, kind, body_json, created_at)
          VALUES ('local-owner', 'run-1', 3, 'other', '{}', '2026-12-18T00:00:02.000Z')
      `).run(),
      /CHECK constraint failed/,
    );
    verified.close();
  });

  it("lets a fresh sqlite database store a source item", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-run-item-fresh-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    try {
      assert.equal(store.schemaVersion, LATEST_SCHEMA_VERSION);
    } finally {
      store.close();
    }
    const database = new Database(path);
    const definition = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run_items'",
    ).get();
    assert.match(definition.sql, /'source'/);
    database.prepare(`
      INSERT INTO run_items (org_id, run_id, seq, kind, body_json, created_at)
        VALUES ('local-owner', 'run-1', 1, 'source', '{"thread_id":"dsh:sess"}', '2026-12-18T00:00:00.000Z')
    `).run();
    database.close();
  });

  it("widens postgres run_items on upgrade and on a fresh baseline", () => {
    assert.equal(PG_SCHEMA_VERSION >= 109, true);
    const created = PG_MIGRATIONS.find((step) => step.version === 106);
    const widened = PG_MIGRATIONS.find((step) => step.version === 108);
    assert.match(created.sql, /CHECK \(kind IN \('transcript', 'prompt', 'result'\)\)/);
    assert.doesNotMatch(created.sql, /'source'/);
    assert.match(widened.sql, /DROP CONSTRAINT IF EXISTS run_items_kind_check/);
    assert.match(
      widened.sql,
      /CHECK \(kind IN \('transcript', 'prompt', 'result', 'source'\)\)/,
    );
    assert.match(
      PG_BASELINE_SQL,
      /CREATE TABLE run_items \([\s\S]*CHECK \(kind IN \('transcript', 'prompt', 'result', 'source'\)\)/,
    );
    const eventClass = PG_MIGRATIONS.find((step) => step.version === 109);
    assert.match(eventClass.sql, /ALTER TABLE events ADD COLUMN IF NOT EXISTS record_class TEXT/);
    assert.match(PG_BASELINE_SQL, /CREATE TABLE events \([\s\S]*record_class TEXT/);
  });
});
