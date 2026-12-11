const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { RENEW_CI, measureRenew } = require("../dist");

describe("sync lease renew performance", () => {
  it("renews the owner and records wrong-owner and expired errors", async () => {
    const options = {
      samples: RENEW_CI.samples,
      warmup: RENEW_CI.warmup,
    };
    const base = await measureRenew(RENEW_CI.streams, options);
    const doubled = await measureRenew(RENEW_CI.doubled, options);
    assert.equal(base.renewed, RENEW_CI.streams);
    assert.equal(doubled.renewed, RENEW_CI.doubled);
    assert.equal(base.renewal_errors, RENEW_CI.streams * 2);
    assert.equal(doubled.renewal_errors, RENEW_CI.doubled * 2);
    assert.equal(base.control_renewed, 0);
    assert.equal(base.control_errors, 0);
    const growth = doubled.renew.p50_ms / Math.max(base.renew.p50_ms, 0.001);
    assert.ok(
      growth < RENEW_CI.renewGrowth,
      `lease renew p50 growth ${growth.toFixed(3)} (${doubled.renew.p50_ms} / ${base.renew.p50_ms})`,
    );
  });
});
