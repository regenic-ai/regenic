const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { INCREMENTAL_INDEX_CI, measureIncrementalIndex } = require("../dist");

describe("incremental lexical index performance", () => {
  it("upserts documents then matches them and stays near-linear", async () => {
    const options = {
      samples: INCREMENTAL_INDEX_CI.samples,
      warmup: INCREMENTAL_INDEX_CI.warmup,
    };
    const base = await measureIncrementalIndex(INCREMENTAL_INDEX_CI.documents, options);
    const doubled = await measureIncrementalIndex(INCREMENTAL_INDEX_CI.doubled, options);
    assert.equal(base.matched, INCREMENTAL_INDEX_CI.documents);
    assert.equal(doubled.matched, INCREMENTAL_INDEX_CI.doubled);
    assert.equal(base.control_matched, 0);
    assert.equal(doubled.control_matched, 0);
    assert.ok(base.records_per_second > 0);
    assert.ok(doubled.query_after.p50_ms > 0);
    const growth = doubled.upsert.p50_ms / Math.max(base.upsert.p50_ms, 0.001);
    assert.ok(
      growth < INCREMENTAL_INDEX_CI.upsertGrowth,
      `incremental upsert p50 growth ${growth.toFixed(3)} (${doubled.upsert.p50_ms} / ${base.upsert.p50_ms})`,
    );
  });
});
