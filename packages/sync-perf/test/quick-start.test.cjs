const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { QUICK_START_CI, measureQuickStart } = require("../dist");

describe("sync quick-start performance", () => {
  it("discovers the catalog then pulls the first live page per stream", async () => {
    const options = {
      samples: QUICK_START_CI.samples,
      warmup: QUICK_START_CI.warmup,
      pageSize: QUICK_START_CI.page_size,
      recordsPerPage: QUICK_START_CI.records_per_page,
    };
    const base = await measureQuickStart(QUICK_START_CI.streams, options);
    const doubled = await measureQuickStart(QUICK_START_CI.doubled, options);
    assert.equal(base.discovered, QUICK_START_CI.streams);
    assert.equal(doubled.discovered, QUICK_START_CI.doubled);
    assert.equal(base.accepted, QUICK_START_CI.streams * QUICK_START_CI.records_per_page);
    assert.equal(doubled.accepted, QUICK_START_CI.doubled * QUICK_START_CI.records_per_page);
    assert.equal(base.control_discovered, 1);
    const growth = doubled.start.p50_ms / Math.max(base.start.p50_ms, 0.001);
    assert.ok(
      growth < QUICK_START_CI.startGrowth,
      `quick-start p50 growth ${growth.toFixed(3)} (${doubled.start.p50_ms} / ${base.start.p50_ms})`,
    );
  });
});
