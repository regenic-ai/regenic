const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { TIMEOUT_CI, measurePollTimeout } = require("../dist");

describe("sync connector runner poll timeout", () => {
  it("times out slow polls and completes the no-delay control", async () => {
    const options = {
      samples: TIMEOUT_CI.samples,
      warmup: TIMEOUT_CI.warmup,
      timeoutMs: TIMEOUT_CI.timeout_ms,
      pageLatencyMs: TIMEOUT_CI.page_latency_ms,
      controlTimeoutMs: TIMEOUT_CI.control_timeout_ms,
    };
    const base = await measurePollTimeout(TIMEOUT_CI.pages, options);
    const doubled = await measurePollTimeout(TIMEOUT_CI.doubled, options);
    assert.equal(base.timed_out, TIMEOUT_CI.pages);
    assert.equal(doubled.timed_out, TIMEOUT_CI.doubled);
    assert.equal(base.completed, 0);
    assert.equal(doubled.completed, 0);
    assert.ok(Number.isFinite(base.source_poll_ms) && base.source_poll_ms >= 0);
    assert.equal(base.control_timed_out, 0);
    assert.equal(base.control_completed, TIMEOUT_CI.pages);
    assert.equal(doubled.control_completed, TIMEOUT_CI.doubled);
    const growth = doubled.timeout.p50_ms / Math.max(base.timeout.p50_ms, 0.001);
    assert.ok(
      growth < TIMEOUT_CI.timeoutGrowth,
      `poll timeout p50 growth ${growth.toFixed(3)} (${doubled.timeout.p50_ms} / ${base.timeout.p50_ms})`,
    );
  });
});
