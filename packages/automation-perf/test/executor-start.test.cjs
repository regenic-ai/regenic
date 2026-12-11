const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { EXECUTOR_CI, measureExecutorStart } = require("../dist");

describe("automation executor start performance", () => {
  it("starts one in-process run per item and stays near-linear", async () => {
    const options = { samples: EXECUTOR_CI.samples, warmup: EXECUTOR_CI.warmup };
    const base = await measureExecutorStart(EXECUTOR_CI.items, options);
    const doubled = await measureExecutorStart(EXECUTOR_CI.doubled, options);
    assert.equal(base.started, EXECUTOR_CI.items);
    assert.equal(doubled.started, EXECUTOR_CI.doubled);
    assert.equal(base.missing, 0);
    assert.equal(doubled.missing, 0);
    assert.equal(base.control_started, 0);
    assert.equal(doubled.control_started, 0);
    assert.equal(base.control_missing, EXECUTOR_CI.items);
    assert.equal(doubled.control_missing, EXECUTOR_CI.doubled);
    const growth = doubled.start.p50_ms / Math.max(base.start.p50_ms, 0.001);
    assert.ok(
      growth < EXECUTOR_CI.startGrowth,
      `executor start p50 growth ${growth.toFixed(3)} (${doubled.start.p50_ms} / ${base.start.p50_ms})`,
    );
  });
});
