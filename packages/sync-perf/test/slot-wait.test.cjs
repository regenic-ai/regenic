const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SLOT_CI, measureSlotWait } = require("../dist");

describe("sync connector slot wait performance", () => {
  it("records slot wait under a one-slot limiter and stays near-linear", async () => {
    const options = {
      samples: SLOT_CI.samples,
      warmup: SLOT_CI.warmup,
      slots: SLOT_CI.slots,
      pageLatencyMs: SLOT_CI.page_latency_ms,
    };
    const base = await measureSlotWait(SLOT_CI.streams, options);
    const doubled = await measureSlotWait(SLOT_CI.doubled, options);
    assert.equal(base.accepted, SLOT_CI.streams);
    assert.equal(doubled.accepted, SLOT_CI.doubled);
    assert.equal(base.control_accepted, SLOT_CI.streams);
    assert.ok(base.wait_ms > 0);
    const growth = doubled.wait.p50_ms / Math.max(base.wait.p50_ms, 0.001);
    assert.ok(
      growth < SLOT_CI.waitGrowth,
      `slot wait p50 growth ${growth.toFixed(3)} (${doubled.wait.p50_ms} / ${base.wait.p50_ms})`,
    );
  });
});
