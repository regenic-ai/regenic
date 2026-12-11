const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PLUGIN_HOT_RELOAD_CI, measurePluginHotReload, replaceProvidingOnce } = require("../dist");

describe("plugin hot reload performance", () => {
  it("drops the old provider and exposes the replacement", async () => {
    const replaced = await replaceProvidingOnce();
    assert.equal(replaced.before, "hot-before");
    assert.equal(replaced.after, "hot-after");
  });

  it("keeps replace latency near-linear when cycle count doubles", async () => {
    const options = {
      samples: PLUGIN_HOT_RELOAD_CI.samples,
      warmup: PLUGIN_HOT_RELOAD_CI.warmup,
    };
    const base = await measurePluginHotReload(PLUGIN_HOT_RELOAD_CI.cycles, options);
    const doubled = await measurePluginHotReload(PLUGIN_HOT_RELOAD_CI.doubled, options);
    assert.ok(base.control.p50_ms > 0);
    assert.ok(doubled.reload.p50_ms > 0);
    const growth = doubled.reload.p50_ms / Math.max(base.reload.p50_ms, 0.001);
    assert.ok(
      growth < PLUGIN_HOT_RELOAD_CI.reloadGrowth,
      `hot reload p50 growth ${growth.toFixed(3)} (${doubled.reload.p50_ms} / ${base.reload.p50_ms})`,
    );
  });
});
