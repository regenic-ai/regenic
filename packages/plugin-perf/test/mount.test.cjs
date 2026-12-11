const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PLUGIN_MOUNT_CI, measurePluginMount } = require("../dist");

describe("plugin mount performance", () => {
  it("keeps mount latency near-linear when plugin count doubles", async () => {
    const base = await measurePluginMount(PLUGIN_MOUNT_CI.plugins, {
      samples: PLUGIN_MOUNT_CI.samples,
      warmup: PLUGIN_MOUNT_CI.warmup,
    });
    const doubled = await measurePluginMount(PLUGIN_MOUNT_CI.doubled, {
      samples: PLUGIN_MOUNT_CI.samples,
      warmup: PLUGIN_MOUNT_CI.warmup,
    });
    const growth = doubled.independent.p50_ms / Math.max(base.independent.p50_ms, 0.001);
    assert.ok(base.control.p50_ms > 0);
    assert.ok(doubled.chain.p50_ms > 0);
    assert.ok(Number.isFinite(doubled.last_ready_ms));
    assert.ok(
      growth < PLUGIN_MOUNT_CI.mountGrowth,
      `independent mount p50 growth ${growth.toFixed(3)} (${doubled.independent.p50_ms} / ${base.independent.p50_ms})`,
    );
    const chainGrowth = doubled.chain.p50_ms / Math.max(base.chain.p50_ms, 0.001);
    assert.ok(
      chainGrowth < PLUGIN_MOUNT_CI.chainGrowth,
      `inject-chain mount p50 growth ${chainGrowth.toFixed(3)} (${doubled.chain.p50_ms} / ${base.chain.p50_ms})`,
    );
  });
});
