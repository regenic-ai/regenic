const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { CONCURRENCY_CI, measureConcurrency } = require("../dist");

describe("automation concurrency performance", () => {
  it("admits up to max_concurrent and stays near-linear as the queue doubles", async () => {
    const options = {
      samples: CONCURRENCY_CI.samples,
      warmup: CONCURRENCY_CI.warmup,
      maxConcurrent: CONCURRENCY_CI.max_concurrent,
    };
    const base = await measureConcurrency(CONCURRENCY_CI.items, options);
    const doubled = await measureConcurrency(CONCURRENCY_CI.doubled, options);
    assert.equal(base.admitted, CONCURRENCY_CI.max_concurrent);
    assert.equal(doubled.admitted, CONCURRENCY_CI.max_concurrent);
    assert.equal(base.rejected, CONCURRENCY_CI.items - CONCURRENCY_CI.max_concurrent);
    assert.equal(doubled.rejected, CONCURRENCY_CI.doubled - CONCURRENCY_CI.max_concurrent);
    assert.equal(base.control_admitted, CONCURRENCY_CI.items);
    assert.equal(doubled.control_admitted, CONCURRENCY_CI.doubled);
    const growth = doubled.admit.p50_ms / Math.max(base.admit.p50_ms, 0.001);
    assert.ok(
      growth < CONCURRENCY_CI.admitGrowth,
      `admit p50 growth ${growth.toFixed(3)} (${doubled.admit.p50_ms} / ${base.admit.p50_ms})`,
    );
  });
});
