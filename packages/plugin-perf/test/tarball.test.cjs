const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PLUGIN_TARBALL_CI, measurePluginTarball } = require("../dist");

describe("plugin tarball performance", () => {
  it("unpacks manifests without activation and stays near-linear", async () => {
    const options = {
      samples: PLUGIN_TARBALL_CI.samples,
      warmup: PLUGIN_TARBALL_CI.warmup,
    };
    const base = await measurePluginTarball(PLUGIN_TARBALL_CI.plugins, options);
    const doubled = await measurePluginTarball(PLUGIN_TARBALL_CI.doubled, options);
    assert.equal(base.loaded, PLUGIN_TARBALL_CI.plugins);
    assert.equal(doubled.loaded, PLUGIN_TARBALL_CI.doubled);
    assert.equal(base.control_loaded, 0);
    assert.equal(doubled.control_loaded, 0);
    const growth = doubled.unpack.p50_ms / Math.max(base.unpack.p50_ms, 0.001);
    assert.ok(
      growth < PLUGIN_TARBALL_CI.unpackGrowth,
      `tarball unpack p50 growth ${growth.toFixed(3)} (${doubled.unpack.p50_ms} / ${base.unpack.p50_ms})`,
    );
  });
});
