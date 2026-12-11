const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SOURCE_CI, SOURCE_LOGNORMAL_CI, measureSourcePoll } = require("../dist");

describe("sync source poll performance", () => {
  it("keeps injected page latency near-linear when streams double", async () => {
    const options = {
      samples: SOURCE_CI.samples,
      warmup: SOURCE_CI.warmup,
      recordsPerPage: SOURCE_CI.records_per_page,
      pagesPerStream: SOURCE_CI.pages_per_stream,
      pageLatencyMs: SOURCE_CI.page_latency_ms,
    };
    const base = await measureSourcePoll(SOURCE_CI.streams, options);
    const doubled = await measureSourcePoll(SOURCE_CI.doubled, options);
    const expected = (streams) => streams * SOURCE_CI.pages_per_stream * SOURCE_CI.records_per_page;
    assert.equal(base.accepted, expected(SOURCE_CI.streams));
    assert.equal(doubled.accepted, expected(SOURCE_CI.doubled));
    assert.equal(base.errors, 0);
    assert.equal(base.control_accepted, expected(SOURCE_CI.streams));
    assert.ok(base.poll.p50_ms > base.control_poll.p50_ms);
    const growth = doubled.poll.p50_ms / Math.max(base.poll.p50_ms, 0.001);
    assert.ok(
      growth < SOURCE_CI.pollGrowth,
      `source poll p50 growth ${growth.toFixed(3)} (${doubled.poll.p50_ms} / ${base.poll.p50_ms})`,
    );
  });

  it("counts deterministic poll errors without accepting those pages", async () => {
    const measured = await measureSourcePoll(SOURCE_CI.streams, {
      samples: 1,
      warmup: 1,
      recordsPerPage: SOURCE_CI.records_per_page,
      pagesPerStream: SOURCE_CI.pages_per_stream,
      errorEvery: SOURCE_CI.error_every,
    });
    assert.ok(measured.errors > 0);
    const pages = SOURCE_CI.streams * SOURCE_CI.pages_per_stream;
    assert.equal(measured.accepted, (pages - measured.errors) * SOURCE_CI.records_per_page);
  });

  it("counts deterministic 429 throttles without accepting those pages", async () => {
    const measured = await measureSourcePoll(SOURCE_CI.streams, {
      samples: 1,
      warmup: 1,
      recordsPerPage: SOURCE_CI.records_per_page,
      pagesPerStream: SOURCE_CI.pages_per_stream,
      throttleEvery: SOURCE_CI.throttle_every,
    });
    assert.ok(measured.throttled > 0);
    const pages = SOURCE_CI.streams * SOURCE_CI.pages_per_stream;
    assert.equal(measured.accepted, (pages - measured.throttled) * SOURCE_CI.records_per_page);
  });

  it("keeps log-normal page latency near-linear when streams double", async () => {
    const options = {
      samples: SOURCE_LOGNORMAL_CI.samples,
      warmup: SOURCE_LOGNORMAL_CI.warmup,
      recordsPerPage: SOURCE_LOGNORMAL_CI.records_per_page,
      pagesPerStream: SOURCE_LOGNORMAL_CI.pages_per_stream,
      pageLatencyMs: SOURCE_LOGNORMAL_CI.page_latency_ms,
      latencyShape: "lognormal",
      latencySigma: SOURCE_LOGNORMAL_CI.latency_sigma,
    };
    const base = await measureSourcePoll(SOURCE_LOGNORMAL_CI.streams, options);
    const doubled = await measureSourcePoll(SOURCE_LOGNORMAL_CI.doubled, options);
    const expected = (streams) =>
      streams * SOURCE_LOGNORMAL_CI.pages_per_stream * SOURCE_LOGNORMAL_CI.records_per_page;
    assert.equal(base.accepted, expected(SOURCE_LOGNORMAL_CI.streams));
    assert.equal(doubled.accepted, expected(SOURCE_LOGNORMAL_CI.doubled));
    assert.equal(base.latency_shape, "lognormal");
    assert.ok(base.poll.p50_ms > base.control_poll.p50_ms);
    const growth = doubled.poll.p50_ms / Math.max(base.poll.p50_ms, 0.001);
    assert.ok(
      growth < SOURCE_LOGNORMAL_CI.pollGrowth,
      `log-normal poll p50 growth ${growth.toFixed(3)} (${doubled.poll.p50_ms} / ${base.poll.p50_ms})`,
    );
  });
});
