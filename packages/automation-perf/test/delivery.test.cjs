const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { DELIVERY_CI, measureDelivery } = require("../dist");

describe("automation delivery performance", () => {
  it("acks the happy path, injects fail/timeout, and stays near-linear", async () => {
    const options = { samples: DELIVERY_CI.samples, warmup: DELIVERY_CI.warmup };
    const base = await measureDelivery(DELIVERY_CI.items, options);
    const doubled = await measureDelivery(DELIVERY_CI.doubled, options);
    assert.equal(base.duplicates, 0);
    assert.equal(doubled.duplicates, 0);
    assert.equal(base.skipped, DELIVERY_CI.items);
    assert.equal(doubled.skipped, DELIVERY_CI.doubled);
    assert.equal(base.acked + base.failed + base.timed_out + base.dead, DELIVERY_CI.items);
    assert.equal(doubled.acked + doubled.failed + doubled.timed_out + doubled.dead, DELIVERY_CI.doubled);
    assert.ok(base.failed > 0);
    assert.ok(base.timed_out > 0);
    assert.ok(base.dead > 0);
    assert.equal(base.retried, base.failed);
    const growth = doubled.delivery.p50_ms / Math.max(base.delivery.p50_ms, 0.001);
    assert.ok(
      growth < DELIVERY_CI.deliveryGrowth,
      `delivery p50 growth ${growth.toFixed(3)} (${doubled.delivery.p50_ms} / ${base.delivery.p50_ms})`,
    );
  });
});
