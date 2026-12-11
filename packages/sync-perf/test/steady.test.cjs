const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { STEADY_CI, measureSteady } = require("../dist");

describe("sync steady performance", () => {
  it("ingests live_rate records per stream per tick and stays near-linear", async () => {
    const options = {
      samples: STEADY_CI.samples,
      warmup: STEADY_CI.warmup,
      ticks: STEADY_CI.ticks,
      liveRate: STEADY_CI.live_rate,
      recordsPerTick: STEADY_CI.records_per_tick,
    };
    const base = await measureSteady(STEADY_CI.streams, options);
    const doubled = await measureSteady(STEADY_CI.doubled, options);
    const expected = (streams) => streams * STEADY_CI.ticks * STEADY_CI.records_per_tick;
    assert.equal(base.accepted, expected(STEADY_CI.streams));
    assert.equal(doubled.accepted, expected(STEADY_CI.doubled));
    assert.equal(base.control_accepted, 0);
    assert.equal(base.live_rate, STEADY_CI.live_rate);
    assert.ok(base.freshness_ms > 0);
    const growth = doubled.tick.p50_ms / Math.max(base.tick.p50_ms, 0.001);
    assert.ok(
      growth < STEADY_CI.tickGrowth,
      `steady tick p50 growth ${growth.toFixed(3)} (${doubled.tick.p50_ms} / ${base.tick.p50_ms})`,
    );
  });
});
