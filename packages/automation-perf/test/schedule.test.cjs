const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SCHEDULE_CI, measureSchedule } = require("../dist");

describe("automation schedule performance", () => {
  it("fires every pull after the injected interval with no clock drift", async () => {
    const options = {
      samples: SCHEDULE_CI.samples,
      warmup: SCHEDULE_CI.warmup,
      overdueMs: SCHEDULE_CI.overdue_ms,
    };
    const base = await measureSchedule(SCHEDULE_CI.recipes, options);
    const doubled = await measureSchedule(SCHEDULE_CI.doubled, options);
    assert.equal(base.due_before, 0);
    assert.equal(base.due_after, SCHEDULE_CI.recipes);
    assert.equal(doubled.due_after, SCHEDULE_CI.doubled);
    assert.equal(base.max_abs_drift_ms, 0);
    assert.equal(doubled.max_abs_drift_ms, 0);
    assert.equal(base.overdue_lag_p95_ms, SCHEDULE_CI.overdue_ms);
    assert.equal(base.overdue_lag_max_ms, SCHEDULE_CI.overdue_ms);
    const growth = doubled.scan.p50_ms / Math.max(base.scan.p50_ms, 0.001);
    assert.ok(
      growth < SCHEDULE_CI.scanGrowth,
      `schedule scan p50 growth ${growth.toFixed(3)} (${doubled.scan.p50_ms} / ${base.scan.p50_ms})`,
    );
  });
});
