const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { THROTTLED_CI, measureThrottled } = require("../dist");

describe("sync throttled ingest performance", () => {
  it("counts deterministic throttles and stays near-linear when streams double", async () => {
    const options = {
      samples: THROTTLED_CI.samples,
      warmup: THROTTLED_CI.warmup,
      recordsPerPage: THROTTLED_CI.records_per_page,
      pagesPerStream: THROTTLED_CI.pages_per_stream,
      throttleEvery: THROTTLED_CI.throttle_every,
    };
    const base = await measureThrottled(THROTTLED_CI.streams, options);
    const doubled = await measureThrottled(THROTTLED_CI.doubled, options);
    assert.ok(base.throttled > 0);
    assert.ok(doubled.throttled > 0);
    assert.equal(base.invalid, 0);
    assert.equal(base.throttle_every, THROTTLED_CI.throttle_every);
    const pages = (streams) => streams * THROTTLED_CI.pages_per_stream;
    assert.equal(
      base.accepted,
      (pages(THROTTLED_CI.streams) - base.throttled) * THROTTLED_CI.records_per_page,
    );
    assert.equal(
      doubled.accepted,
      (pages(THROTTLED_CI.doubled) - doubled.throttled) * THROTTLED_CI.records_per_page,
    );
    const growth = doubled.ingest.p50_ms / Math.max(base.ingest.p50_ms, 0.001);
    assert.ok(
      growth < THROTTLED_CI.ingestGrowth,
      `throttled ingest p50 growth ${growth.toFixed(3)} (${doubled.ingest.p50_ms} / ${base.ingest.p50_ms})`,
    );
  });
});
