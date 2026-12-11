const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { QUERY_DURING_CI, measureIncrementalQueryDuring } = require("../dist");

describe("incremental query-during-writer performance", () => {
  it("matches seeded documents while upserts cycle and stays near-linear", async () => {
    const options = {
      samples: QUERY_DURING_CI.samples,
      warmup: QUERY_DURING_CI.warmup,
    };
    const base = await measureIncrementalQueryDuring(QUERY_DURING_CI.documents, options);
    const doubled = await measureIncrementalQueryDuring(QUERY_DURING_CI.doubled, options);
    assert.equal(base.matched, QUERY_DURING_CI.documents);
    assert.equal(doubled.matched, QUERY_DURING_CI.doubled);
    assert.equal(base.control_matched, 0);
    assert.equal(doubled.control_matched, 0);
    assert.ok(base.idle.p50_ms > 0);
    const growth = doubled.query.p50_ms / Math.max(base.query.p50_ms, 0.001);
    assert.ok(
      growth < QUERY_DURING_CI.queryGrowth,
      `query-during p50 growth ${growth.toFixed(3)} (${doubled.query.p50_ms} / ${base.query.p50_ms})`,
    );
  });
});
