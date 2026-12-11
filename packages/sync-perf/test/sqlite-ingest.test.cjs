const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SQLITE_INGEST_CI, measureSqliteIngest } = require("../dist");

describe("sync sqlite ingest performance", () => {
  it("persists accepted records and stays near-linear when the batch doubles", async () => {
    const options = {
      samples: SQLITE_INGEST_CI.samples,
      warmup: SQLITE_INGEST_CI.warmup,
    };
    const base = await measureSqliteIngest(SQLITE_INGEST_CI.records, options);
    const doubled = await measureSqliteIngest(SQLITE_INGEST_CI.doubled, options);
    assert.equal(base.accepted, SQLITE_INGEST_CI.records);
    assert.equal(doubled.accepted, SQLITE_INGEST_CI.doubled);
    assert.equal(base.invalid, 0);
    assert.equal(doubled.duplicates, 0);
    assert.equal(base.replay_duplicates, SQLITE_INGEST_CI.records);
    assert.equal(doubled.replay_duplicates, SQLITE_INGEST_CI.doubled);
    assert.equal(base.replay_accepted, 0);
    assert.equal(doubled.replay_accepted, 0);
    assert.equal(base.replay_shortfall, 0);
    assert.equal(doubled.replay_shortfall, 0);
    assert.ok(Number.isFinite(base.wal_bytes) && base.wal_bytes >= 0);
    assert.ok(base.rss_bytes > 0);
    assert.ok(base.heap_bytes > 0);
    assert.ok(Number.isFinite(base.database_transaction_ms) && base.database_transaction_ms >= 0);
    const growth = doubled.ingest.p50_ms / Math.max(base.ingest.p50_ms, 0.001);
    assert.ok(
      growth < SQLITE_INGEST_CI.ingestGrowth,
      `sqlite ingest p50 growth ${growth.toFixed(3)} (${doubled.ingest.p50_ms} / ${base.ingest.p50_ms})`,
    );
  });
});
