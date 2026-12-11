const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { LIVE_FRESHNESS_CI, measureLiveFreshness } = require("../dist");

describe("sync live freshness performance", () => {
  it("ages ingest timestamps on the memory clock and stays near-linear", async () => {
    const options = {
      samples: LIVE_FRESHNESS_CI.samples,
      warmup: LIVE_FRESHNESS_CI.warmup,
      records: LIVE_FRESHNESS_CI.records,
      ageMs: LIVE_FRESHNESS_CI.age_ms,
    };
    const base = await measureLiveFreshness(LIVE_FRESHNESS_CI.streams, options);
    const doubled = await measureLiveFreshness(LIVE_FRESHNESS_CI.doubled, options);
    assert.equal(base.freshness_ms, LIVE_FRESHNESS_CI.age_ms);
    assert.equal(doubled.freshness_ms, LIVE_FRESHNESS_CI.age_ms);
    assert.equal(base.freshness_source, "poll");
    assert.equal(base.control_freshness_ms, null);
    assert.equal(base.accepted, LIVE_FRESHNESS_CI.streams * LIVE_FRESHNESS_CI.records);
    assert.equal(doubled.accepted, LIVE_FRESHNESS_CI.doubled * LIVE_FRESHNESS_CI.records);
    const growth = doubled.scan.p50_ms / Math.max(base.scan.p50_ms, 0.001);
    assert.ok(
      growth < LIVE_FRESHNESS_CI.scanGrowth,
      `live freshness p50 growth ${growth.toFixed(3)} (${doubled.scan.p50_ms} / ${base.scan.p50_ms})`,
    );
  });
});
