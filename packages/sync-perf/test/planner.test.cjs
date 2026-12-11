const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PLANNER_CI, measurePlanner } = require("../dist");

describe("sync planner performance", () => {
  it("keeps plan latency near-linear when the catalog doubles", async () => {
    const base = await measurePlanner(PLANNER_CI.streams, {
      samples: PLANNER_CI.samples,
      warmup: PLANNER_CI.warmup,
      claimLimit: PLANNER_CI.claim_limit,
    });
    const doubled = await measurePlanner(PLANNER_CI.doubled, {
      samples: PLANNER_CI.samples,
      warmup: PLANNER_CI.warmup,
      claimLimit: PLANNER_CI.claim_limit,
    });
    assert.equal(base.planned, PLANNER_CI.streams);
    assert.equal(doubled.planned, PLANNER_CI.doubled);
    assert.ok(base.claimed > 0);
    assert.equal(doubled.claimed, base.claimed);
    const growth = doubled.plan.p50_ms / Math.max(base.plan.p50_ms, 0.001);
    assert.ok(
      growth < PLANNER_CI.planGrowth,
      `plan p50 growth ${growth.toFixed(3)} (${doubled.plan.p50_ms} / ${base.plan.p50_ms})`,
    );
  });
});
