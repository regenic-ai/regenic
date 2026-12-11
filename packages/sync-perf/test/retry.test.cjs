const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { RETRY_CI, measureRetryableIngest } = require("../dist");

describe("sync retryable ingest", () => {
  it("marks concurrent Authority conflicts as retryable and accepts the control", async () => {
    const options = {
      samples: RETRY_CI.samples,
      warmup: RETRY_CI.warmup,
    };
    const base = await measureRetryableIngest(RETRY_CI.records, options);
    const doubled = await measureRetryableIngest(RETRY_CI.doubled, options);
    assert.equal(base.retryable, RETRY_CI.records);
    assert.equal(doubled.retryable, RETRY_CI.doubled);
    assert.equal(base.accepted, 0);
    assert.equal(base.retryable_failures, RETRY_CI.records);
    assert.equal(base.control_retryable, 0);
    assert.equal(base.control_accepted, RETRY_CI.records);
    assert.equal(doubled.control_accepted, RETRY_CI.doubled);
    const growth = doubled.ingest.p50_ms / Math.max(base.ingest.p50_ms, 0.001);
    assert.ok(
      growth < RETRY_CI.ingestGrowth,
      `retryable ingest p50 growth ${growth.toFixed(3)} (${doubled.ingest.p50_ms} / ${base.ingest.p50_ms})`,
    );
  });
});
