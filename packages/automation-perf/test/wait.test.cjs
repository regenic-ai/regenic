const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { WAIT_CI, measureAdmissionWait } = require("../dist");

describe("automation admission wait performance", () => {
  it("queues work behind max_concurrent delayed starts and stays near-linear", async () => {
    const options = {
      samples: WAIT_CI.samples,
      warmup: WAIT_CI.warmup,
      maxConcurrent: WAIT_CI.max_concurrent,
      runMs: WAIT_CI.run_ms,
    };
    const base = await measureAdmissionWait(WAIT_CI.items, options);
    const doubled = await measureAdmissionWait(WAIT_CI.doubled, options);
    assert.equal(base.started, WAIT_CI.items);
    assert.equal(doubled.started, WAIT_CI.doubled);
    assert.equal(base.control_started, WAIT_CI.items);
    assert.ok(base.queue_p50_ms > base.control_queue_p50_ms);
    const growth = doubled.wait.p50_ms / Math.max(base.wait.p50_ms, 0.001);
    assert.ok(
      growth < WAIT_CI.waitGrowth,
      `admission wait p50 growth ${growth.toFixed(3)} (${doubled.wait.p50_ms} / ${base.wait.p50_ms})`,
    );
  });
});
