const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { HOST_BOUNDARY_CI, measureHostBoundary } = require("../dist");

describe("sync host boundary", () => {
  it("rejects a bad protocol, times out a slow child, and records one live-push tail error", async () => {
    const options = {
      samples: HOST_BOUNDARY_CI.samples,
      warmup: HOST_BOUNDARY_CI.warmup,
    };
    const base = await measureHostBoundary(HOST_BOUNDARY_CI.checks, options);
    const doubled = await measureHostBoundary(HOST_BOUNDARY_CI.doubled, options);
    assert.equal(base.protocol_accepted, HOST_BOUNDARY_CI.checks);
    assert.equal(doubled.protocol_accepted, HOST_BOUNDARY_CI.doubled);
    assert.equal(base.protocol_rejected, 1);
    assert.equal(base.protocol_missed, 0);
    assert.equal(doubled.protocol_missed, 0);
    assert.equal(base.timeouts, 1);
    assert.equal(doubled.timeouts, 1);
    assert.ok(base.tail_errors >= 1);
    assert.equal(base.control_tail_errors, 0);
    assert.equal(doubled.control_tail_errors, 0);
    const growth = doubled.round.p50_ms / Math.max(base.round.p50_ms, 0.001);
    assert.ok(
      growth < HOST_BOUNDARY_CI.roundGrowth,
      `protocol p50 growth ${growth.toFixed(3)} (${doubled.round.p50_ms} / ${base.round.p50_ms})`,
    );
  });
});
