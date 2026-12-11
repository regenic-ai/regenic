const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PIPELINE_CI, measurePipeline } = require("../dist");

describe("automation inbound-to-delivery pipeline performance", () => {
  it("matches, opens, dispatches, and acks write-back and stays near-linear", async () => {
    const options = {
      samples: PIPELINE_CI.samples,
      warmup: PIPELINE_CI.warmup,
    };
    const base = await measurePipeline(PIPELINE_CI.items, options);
    const doubled = await measurePipeline(PIPELINE_CI.doubled, options);
    assert.equal(base.delivered, PIPELINE_CI.items);
    assert.equal(doubled.delivered, PIPELINE_CI.doubled);
    assert.equal(base.control_delivered, 0);
    assert.equal(doubled.control_delivered, 0);
    assert.equal(base.duplicate_writebacks, 0);
    assert.ok(base.match_ms > 0);
    assert.ok(base.open_ms > 0);
    assert.ok(base.dispatch_ms > 0);
    assert.ok(base.delivery_ms > 0);
    assert.ok(Number.isFinite(base.dispatch_p50_ms) && base.dispatch_p50_ms >= 0);
    assert.ok(Number.isFinite(base.outbox_lag_p50_ms) && base.outbox_lag_p50_ms >= 0);
    const growth = doubled.pipeline.p50_ms / Math.max(base.pipeline.p50_ms, 0.001);
    assert.ok(
      growth < PIPELINE_CI.pipelineGrowth,
      `pipeline p50 growth ${growth.toFixed(3)} (${doubled.pipeline.p50_ms} / ${base.pipeline.p50_ms})`,
    );
  });
});
