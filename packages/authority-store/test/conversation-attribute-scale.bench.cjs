const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { describe, it } = require("node:test");
const Database = require("better-sqlite3");

const enabled = process.env.RUN_ATTRIBUTE_SCALE_BENCH === "1";

describe("conversation attribute indexed scale", { skip: !enabled }, () => {
  it("filters 100k conversations without scanning attribute rows", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE conversation_attribute_index (
        org_id TEXT NOT NULL,
        source TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        field_key TEXT NOT NULL,
        text_value TEXT,
        enum_value TEXT,
        number_value REAL,
        PRIMARY KEY (org_id, thread_id, field_key)
      );
      CREATE INDEX conversation_attribute_enum_idx
        ON conversation_attribute_index (org_id, source, field_key, enum_value, thread_id);
      CREATE INDEX conversation_attribute_number_idx
        ON conversation_attribute_index (org_id, source, field_key, number_value, thread_id);
      CREATE INDEX conversation_attribute_text_idx
        ON conversation_attribute_index (org_id, source, field_key, text_value, thread_id);
    `);
    const insert = db.prepare(`
      INSERT INTO conversation_attribute_index (
        org_id, source, thread_id, field_key, text_value, enum_value, number_value
      ) VALUES (?, 'synthetic', ?, ?, ?, ?, ?)
    `);
    db.transaction(() => {
      for (let index = 0; index < 100_000; index += 1) {
        const thread = `thread-${String(index).padStart(6, "0")}`;
        insert.run("local-owner", thread, "status", null, index % 4 === 0 ? "open" : "closed", null);
        insert.run("local-owner", thread, "score", null, null, index % 100);
        insert.run("local-owner", thread, "title", `account-${index}`, null, null);
      }
    })();
    const query = db.prepare(`
      SELECT status.thread_id
      FROM conversation_attribute_index status
      WHERE status.org_id = 'local-owner'
        AND status.source = 'synthetic'
        AND status.field_key = 'status'
        AND status.enum_value = 'open'
        AND EXISTS (
          SELECT 1 FROM conversation_attribute_index score
          WHERE score.org_id = status.org_id
            AND score.thread_id = status.thread_id
            AND score.field_key = 'score'
            AND score.number_value >= 90
        )
      ORDER BY status.thread_id
      LIMIT 200
    `);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${query.source}`).all()
      .map((row) => row.detail).join("\n");
    assert.match(plan, /conversation_attribute_enum_idx/);
    const timings = [];
    for (let run = 0; run < 25; run += 1) {
      const start = performance.now();
      assert.equal(query.all().length, 200);
      timings.push(performance.now() - start);
    }
    timings.sort((left, right) => left - right);
    const p95 = timings[Math.floor(timings.length * 0.95)];
    assert.ok(p95 < 100, `expected p95 < 100ms, received ${p95.toFixed(2)}ms`);
    const contains = db.prepare(`
      SELECT thread_id
      FROM conversation_attribute_index
      WHERE org_id = 'local-owner'
        AND source = 'synthetic'
        AND field_key = 'title'
        AND text_value LIKE '%999%'
      LIMIT 200
    `);
    const containsTimings = [];
    for (let run = 0; run < 25; run += 1) {
      const start = performance.now();
      assert.ok(contains.all().length > 0);
      containsTimings.push(performance.now() - start);
    }
    containsTimings.sort((left, right) => left - right);
    const containsP95 = containsTimings[Math.floor(containsTimings.length * 0.95)];
    assert.ok(
      containsP95 < 100,
      `expected contains p95 < 100ms, received ${containsP95.toFixed(2)}ms`,
    );
    db.close();
  });
});
