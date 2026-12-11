const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  createLatencyHistogram,
  histogramPercentile,
  isDurationMetricName,
  observeLatency,
} = require("../dist");

describe("latency histogram", () => {
  it("maps samples onto bucket upper bounds", () => {
    const histogram = createLatencyHistogram();
    for (let index = 0; index < 4; index += 1) observeLatency(histogram, 1);
    observeLatency(histogram, 500);
    assert.equal(histogramPercentile(histogram, 0.5, 500), 1);
    assert.equal(histogramPercentile(histogram, 0.95, 500), 500);
  });

  it("uses the observed max for the overflow bucket", () => {
    const histogram = createLatencyHistogram();
    observeLatency(histogram, 400_000);
    assert.equal(histogramPercentile(histogram, 0.5, 400_000), 400_000);
  });

  it("treats names ending in _ms as duration series", () => {
    assert.equal(isDurationMetricName("source_poll_ms"), true);
    assert.equal(isDurationMetricName("accepted_records"), false);
    assert.equal(isDurationMetricName("wal_blocked_by_reader"), false);
  });
});
