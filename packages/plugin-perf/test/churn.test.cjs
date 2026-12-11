const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PLUGIN_CHURN_CI, measurePluginChurn } = require("../dist");

describe("plugin churn performance", () => {
  it("keeps later cycles from drifting far from earlier ones", async () => {
    const base = await measurePluginChurn(PLUGIN_CHURN_CI.cycles);
    const doubled = await measurePluginChurn(PLUGIN_CHURN_CI.doubled);
    assert.equal(base.cycles, PLUGIN_CHURN_CI.cycles);
    assert.equal(doubled.cycles, PLUGIN_CHURN_CI.doubled);
    assert.ok(
      base.second_to_first < PLUGIN_CHURN_CI.secondToFirst,
      `churn second/first p50 ${base.second_to_first}`,
    );
    assert.ok(
      doubled.second_to_first < PLUGIN_CHURN_CI.secondToFirst,
      `churn second/first p50 ${doubled.second_to_first}`,
    );
    assert.ok(base.heap_after_bytes > 0);
    assert.ok(Number.isFinite(base.resources_after));
    assert.ok(Number.isFinite(base.listeners_after));
    const growth = doubled.cycle.p50_ms / Math.max(base.cycle.p50_ms, 0.001);
    assert.ok(
      growth < PLUGIN_CHURN_CI.cycleGrowth,
      `churn cycle p50 growth ${growth.toFixed(3)} (${doubled.cycle.p50_ms} / ${base.cycle.p50_ms})`,
    );
  });
});
