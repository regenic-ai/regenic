const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PLUGIN_WATCH_CI, WATCH_DEBOUNCE_MS, measurePluginWatch } = require("../dist");

describe("plugin directory watch performance", () => {
  it("observes a write and lists debounce separately", async () => {
    const options = {
      samples: PLUGIN_WATCH_CI.samples,
      warmup: PLUGIN_WATCH_CI.warmup,
    };
    const base = await measurePluginWatch(PLUGIN_WATCH_CI.files, options);
    const doubled = await measurePluginWatch(PLUGIN_WATCH_CI.doubled, options);
    assert.equal(base.debounce_ms, 400);
    assert.equal(doubled.debounce_ms, WATCH_DEBOUNCE_MS);
    assert.equal(
      doubled.detect_plus_debounce_p50_ms,
      Number((doubled.detect.p50_ms + WATCH_DEBOUNCE_MS).toFixed(3)),
    );
    assert.ok(base.detect.p50_ms > 0);
    assert.ok(base.control.p50_ms > 0);
    const growth = doubled.detect.p50_ms / Math.max(base.detect.p50_ms, 0.001);
    assert.ok(
      growth < PLUGIN_WATCH_CI.detectGrowth,
      `watch detect p50 growth ${growth.toFixed(3)} (${doubled.detect.p50_ms} / ${base.detect.p50_ms})`,
    );
  });
});
