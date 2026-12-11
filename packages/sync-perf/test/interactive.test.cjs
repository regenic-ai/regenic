const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { INTERACTIVE_CI, measureInteractiveRefresh } = require("../dist");

describe("sync interactive refresh performance", () => {
  it("plans the preferred live thread first and stays near-linear", async () => {
    const options = {
      samples: INTERACTIVE_CI.samples,
      warmup: INTERACTIVE_CI.warmup,
    };
    const base = await measureInteractiveRefresh(INTERACTIVE_CI.streams, options);
    const doubled = await measureInteractiveRefresh(INTERACTIVE_CI.doubled, options);
    assert.equal(base.interactive, 1);
    assert.equal(doubled.interactive, 1);
    assert.equal(base.live, INTERACTIVE_CI.streams - 1);
    assert.equal(doubled.live, INTERACTIVE_CI.doubled - 1);
    assert.equal(base.control_interactive, 0);
    assert.equal(doubled.control_interactive, 0);
    const growth = doubled.refresh.p50_ms / Math.max(base.refresh.p50_ms, 0.001);
    assert.ok(
      growth < INTERACTIVE_CI.refreshGrowth,
      `interactive refresh p50 growth ${growth.toFixed(3)} (${doubled.refresh.p50_ms} / ${base.refresh.p50_ms})`,
    );
  });
});
