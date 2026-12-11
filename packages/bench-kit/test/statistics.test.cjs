const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { latencyRatio, latencyStats, throughputPerSecond } = require("../dist");

describe("latencyStats", () => {
  it("uses nearest-rank percentiles", () => {
    const stats = latencyStats([1, 2, 3, 4, 100]);
    assert.equal(stats.samples, 5);
    assert.equal(stats.p50_ms, 3);
    assert.equal(stats.p95_ms, 100);
    assert.equal(stats.p99_ms, 100);
    assert.equal(stats.max_ms, 100);
    assert.equal(stats.mean_ms, 22);
    assert.equal(stats.mad_ms, 1);
    assert.equal(stats.cv, 1.773);
  });

  it("rejects an empty sample set", () => {
    assert.throws(() => latencyStats([]), /empty/);
  });
});

describe("latencyRatio", () => {
  it("divides scoped p50 by unscoped p50", () => {
    const scoped = latencyStats([10, 10]);
    const unscoped = latencyStats([2, 2]);
    assert.equal(latencyRatio(scoped, unscoped), 5);
  });
});

describe("throughputPerSecond", () => {
  it("scales operations by elapsed milliseconds", () => {
    assert.equal(throughputPerSecond(100, 250), 400);
  });

  it("rejects negative inputs", () => {
    assert.throws(() => throughputPerSecond(-1, 10), /non-negative operation/);
    assert.throws(() => throughputPerSecond(1, -1), /non-negative elapsed/);
  });
});
