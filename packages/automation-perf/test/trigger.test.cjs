const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { TRIGGER_CI, measureTrigger } = require("../dist");

describe("automation trigger performance", () => {
  it("opens one work item per matching subject and stays near-linear", async () => {
    const base = await measureTrigger(TRIGGER_CI.recipes, TRIGGER_CI.subjects, {
      samples: TRIGGER_CI.samples,
      warmup: TRIGGER_CI.warmup,
    });
    const doubled = await measureTrigger(TRIGGER_CI.doubled, TRIGGER_CI.subjects, {
      samples: TRIGGER_CI.samples,
      warmup: TRIGGER_CI.warmup,
    });
    assert.equal(base.opened, TRIGGER_CI.subjects);
    assert.equal(doubled.opened, TRIGGER_CI.subjects);
    assert.equal(base.control_opened, 0);
    assert.equal(doubled.control_opened, 0);
    assert.ok(Number.isFinite(base.match_ms) && base.match_ms >= 0);
    assert.ok(Number.isFinite(base.open_ms) && base.open_ms >= 0);
    const growth = doubled.trigger.p50_ms / Math.max(base.trigger.p50_ms, 0.001);
    assert.ok(
      growth < TRIGGER_CI.triggerGrowth,
      `trigger p50 growth ${growth.toFixed(3)} (${doubled.trigger.p50_ms} / ${base.trigger.p50_ms})`,
    );
  });
});
