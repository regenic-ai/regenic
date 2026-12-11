const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { BACKFILL_CI, measureBackfill } = require("../dist");

describe("sync archive backfill performance", () => {
  it("ingests until the record cap and stays near-linear", async () => {
    const options = {
      samples: BACKFILL_CI.samples,
      warmup: BACKFILL_CI.warmup,
      recordsPerPage: BACKFILL_CI.records_per_page,
    };
    const base = await measureBackfill(BACKFILL_CI.records, options);
    const doubled = await measureBackfill(BACKFILL_CI.doubled, options);
    assert.equal(base.accepted, BACKFILL_CI.records);
    assert.equal(doubled.accepted, BACKFILL_CI.doubled);
    assert.equal(base.pages, BACKFILL_CI.records / BACKFILL_CI.records_per_page);
    assert.equal(doubled.pages, BACKFILL_CI.doubled / BACKFILL_CI.records_per_page);
    assert.equal(base.control_accepted, 0);
    assert.equal(base.control_pages, 0);
    assert.ok(base.records_per_second > 0);
    const growth = doubled.backfill.p50_ms / Math.max(base.backfill.p50_ms, 0.001);
    assert.ok(
      growth < BACKFILL_CI.backfillGrowth,
      `backfill p50 growth ${growth.toFixed(3)} (${doubled.backfill.p50_ms} / ${base.backfill.p50_ms})`,
    );
  });
});
