const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PUSH_RECONCILE_CI, measurePushReconcile } = require("../dist");

describe("sync push reconcile", () => {
  it("re-pushes watermark gaps and leaves a caught-up install unchanged", async () => {
    const options = {
      samples: PUSH_RECONCILE_CI.samples,
      warmup: PUSH_RECONCILE_CI.warmup,
    };
    const base = await measurePushReconcile(PUSH_RECONCILE_CI.watermarks, options);
    const doubled = await measurePushReconcile(PUSH_RECONCILE_CI.doubled, options);
    assert.equal(base.unpushed, 0);
    assert.equal(doubled.unpushed, 0);
    assert.equal(base.gaps_left, 0);
    assert.equal(doubled.gaps_left, 0);
    assert.equal(base.control_repushed, 0);
    assert.equal(doubled.control_repushed, 0);
    assert.ok(base.push_reconcile_ms >= 0);
    const growth = doubled.reconcile.p50_ms / Math.max(base.reconcile.p50_ms, 0.001);
    assert.ok(
      growth < PUSH_RECONCILE_CI.reconcileGrowth,
      `reconcile p50 growth ${growth.toFixed(3)} (${doubled.reconcile.p50_ms} / ${base.reconcile.p50_ms})`,
    );
  });
});
