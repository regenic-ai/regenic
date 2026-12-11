const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { QUEUE_CI, measureQueue } = require("../dist");

describe("sync work queue lag", () => {
  it("records overdue lag and a held-stream lease conflict", async () => {
    const options = {
      samples: QUEUE_CI.samples,
      warmup: QUEUE_CI.warmup,
      claimLimit: QUEUE_CI.claim_limit,
      overdueMs: QUEUE_CI.overdue_ms,
    };
    const base = await measureQueue(QUEUE_CI.streams, options);
    const doubled = await measureQueue(QUEUE_CI.doubled, options);
    assert.equal(base.claimed, QUEUE_CI.claim_limit);
    assert.equal(doubled.claimed, QUEUE_CI.claim_limit);
    assert.equal(base.lag_ms, QUEUE_CI.overdue_ms);
    assert.equal(doubled.lag_ms, QUEUE_CI.overdue_ms);
    assert.equal(base.control_lag_ms, 0);
    assert.equal(doubled.control_lag_ms, 0);
    assert.equal(base.lease_conflicts, 1);
    assert.equal(base.control_conflicts, 0);
    assert.ok(Number.isFinite(base.lease_wait_ms) && base.lease_wait_ms >= 0);
    const growth = doubled.claim.p50_ms / Math.max(base.claim.p50_ms, 0.001);
    assert.ok(
      growth < QUEUE_CI.claimGrowth,
      `queue claim p50 growth ${growth.toFixed(3)} (${doubled.claim.p50_ms} / ${base.claim.p50_ms})`,
    );
  });
});
