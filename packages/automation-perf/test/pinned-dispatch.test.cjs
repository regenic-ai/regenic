const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PINNED_DISPATCH_CI, measurePinnedDispatch } = require("../dist");

describe("automation pinned dispatch performance", () => {
  it("starts work through LocalExecutorPluginRegistry.forSource and stays near-linear", async () => {
    const options = {
      samples: PINNED_DISPATCH_CI.samples,
      warmup: PINNED_DISPATCH_CI.warmup,
    };
    const base = await measurePinnedDispatch(PINNED_DISPATCH_CI.items, options);
    const doubled = await measurePinnedDispatch(PINNED_DISPATCH_CI.doubled, options);
    assert.equal(base.dispatched, PINNED_DISPATCH_CI.items);
    assert.equal(doubled.dispatched, PINNED_DISPATCH_CI.doubled);
    assert.equal(base.control_dispatched, 0);
    assert.equal(doubled.control_dispatched, 0);
    assert.equal(base.duplicate_writebacks, 0);
    assert.ok(base.dispatch_ms > 0);
    const growth = doubled.dispatch.p50_ms / Math.max(base.dispatch.p50_ms, 0.001);
    assert.ok(
      growth < PINNED_DISPATCH_CI.dispatchGrowth,
      `pinned dispatch p50 growth ${growth.toFixed(3)} (${doubled.dispatch.p50_ms} / ${base.dispatch.p50_ms})`,
    );
  });
});
