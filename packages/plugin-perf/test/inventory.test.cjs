const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PLUGIN_INVENTORY_CI, measurePluginInventory } = require("../dist");

describe("plugin inventory performance", () => {
  it("lists extras and first-party stubs within the CI growth budget", async () => {
    const options = {
      samples: PLUGIN_INVENTORY_CI.samples,
      warmup: PLUGIN_INVENTORY_CI.warmup,
      firstParty: PLUGIN_INVENTORY_CI.firstParty,
    };
    const base = await measurePluginInventory(PLUGIN_INVENTORY_CI.extras, options);
    const doubled = await measurePluginInventory(PLUGIN_INVENTORY_CI.doubled, options);
    assert.equal(base.listed, PLUGIN_INVENTORY_CI.extras + PLUGIN_INVENTORY_CI.firstParty);
    assert.equal(doubled.listed, PLUGIN_INVENTORY_CI.doubled + PLUGIN_INVENTORY_CI.firstParty);
    assert.equal(base.control_listed, 0);
    assert.equal(doubled.control_listed, 0);
    const growth = doubled.list.p50_ms / Math.max(base.list.p50_ms, 0.001);
    assert.ok(
      growth < PLUGIN_INVENTORY_CI.listGrowth,
      `inventory list p50 growth ${growth.toFixed(3)} (${doubled.list.p50_ms} / ${base.list.p50_ms})`,
    );
  });
});
