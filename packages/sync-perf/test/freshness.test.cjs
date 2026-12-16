const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { FRESHNESS_CI, measureFreshness } = require("../dist");

describe("sync freshness performance", () => {
  it("reports hot-stream age and stays within the CI growth budget when the catalog doubles", async () => {
    const options = { samples: FRESHNESS_CI.samples, warmup: FRESHNESS_CI.warmup };
    const base = await measureFreshness(FRESHNESS_CI.streams, options);
    const doubled = await measureFreshness(FRESHNESS_CI.doubled, options);
    assert.equal(base.freshness_ms, FRESHNESS_CI.age_ms);
    assert.equal(doubled.freshness_ms, FRESHNESS_CI.age_ms);
    assert.equal(base.freshness_source, "poll");
    assert.equal(base.control_freshness_ms, null);
    const growth = doubled.scan.p50_ms / Math.max(base.scan.p50_ms, 0.001);
    assert.ok(
      growth < FRESHNESS_CI.scanGrowth,
      `freshness scan p50 growth ${growth.toFixed(3)} (${doubled.scan.p50_ms} / ${base.scan.p50_ms})`,
    );
  });
});
