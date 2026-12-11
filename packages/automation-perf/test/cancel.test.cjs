const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { CANCEL_CI, measureCancel } = require("../dist");

describe("automation cancel performance", () => {
  it("cancels every running work item and stays near-linear", async () => {
    const options = { samples: CANCEL_CI.samples, warmup: CANCEL_CI.warmup };
    const base = await measureCancel(CANCEL_CI.items, options);
    const doubled = await measureCancel(CANCEL_CI.doubled, options);
    assert.equal(base.cancelled, CANCEL_CI.items);
    assert.equal(doubled.cancelled, CANCEL_CI.doubled);
    assert.equal(base.notified, CANCEL_CI.items);
    assert.equal(doubled.notified, CANCEL_CI.doubled);
    assert.equal(base.control_cancelled, CANCEL_CI.items);
    assert.equal(doubled.control_cancelled, CANCEL_CI.doubled);
    assert.equal(base.control_notified, 0);
    assert.equal(doubled.control_notified, 0);
    const growth = doubled.cancel.p50_ms / Math.max(base.cancel.p50_ms, 0.001);
    assert.ok(
      growth < CANCEL_CI.cancelGrowth,
      `cancel p50 growth ${growth.toFixed(3)} (${doubled.cancel.p50_ms} / ${base.cancel.p50_ms})`,
    );
  });
});
