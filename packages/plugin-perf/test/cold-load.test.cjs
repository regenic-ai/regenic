const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PLUGIN_COLD_LOAD_CI, measurePluginColdLoad } = require("../dist");

describe("plugin cold load performance", () => {
  it("reads metadata without activation and stays near-linear", async () => {
    const options = {
      samples: PLUGIN_COLD_LOAD_CI.samples,
      warmup: PLUGIN_COLD_LOAD_CI.warmup,
    };
    const base = await measurePluginColdLoad(PLUGIN_COLD_LOAD_CI.plugins, options);
    const doubled = await measurePluginColdLoad(PLUGIN_COLD_LOAD_CI.doubled, options);
    assert.equal(base.loaded, PLUGIN_COLD_LOAD_CI.plugins);
    assert.equal(doubled.loaded, PLUGIN_COLD_LOAD_CI.doubled);
    assert.equal(base.control_loaded, 0);
    assert.equal(doubled.control_loaded, 0);
    assert.ok(base.rss_before_bytes > 0);
    assert.ok(Number.isFinite(base.rss_after_bytes) && base.rss_after_bytes >= base.rss_before_bytes);
    assert.ok(Number.isFinite(base.rss_per_plugin));
    const growth = doubled.load.p50_ms / Math.max(base.load.p50_ms, 0.001);
    assert.ok(
      growth < PLUGIN_COLD_LOAD_CI.loadGrowth,
      `cold load p50 growth ${growth.toFixed(3)} (${doubled.load.p50_ms} / ${base.load.p50_ms})`,
    );
  });
});
