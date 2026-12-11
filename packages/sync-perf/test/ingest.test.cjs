const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { INGEST_CI, measureIngest } = require("../dist");

describe("sync ingest performance", () => {
  it("keeps ingest latency near-linear when stream count doubles", async () => {
    const options = {
      samples: INGEST_CI.samples,
      warmup: INGEST_CI.warmup,
      recordsPerPage: INGEST_CI.records_per_page,
      pagesPerStream: INGEST_CI.pages_per_stream,
    };
    const base = await measureIngest(INGEST_CI.streams, options);
    const doubled = await measureIngest(INGEST_CI.doubled, options);
    const expected = (streams) => streams * INGEST_CI.pages_per_stream * INGEST_CI.records_per_page;
    assert.equal(base.accepted, expected(INGEST_CI.streams));
    assert.equal(doubled.accepted, expected(INGEST_CI.doubled));
    assert.equal(base.invalid, 0);
    assert.equal(doubled.throttled, 0);
    assert.equal(base.control_accepted, 0);
    assert.equal(doubled.control_accepted, 0);
    const growth = doubled.ingest.p50_ms / Math.max(base.ingest.p50_ms, 0.001);
    assert.ok(
      growth < INGEST_CI.ingestGrowth,
      `ingest p50 growth ${growth.toFixed(3)} (${doubled.ingest.p50_ms} / ${base.ingest.p50_ms})`,
    );
  });

  it("counts deterministic throttles without accepting those pages", async () => {
    const measured = await measureIngest(INGEST_CI.streams, {
      samples: 1,
      warmup: 1,
      recordsPerPage: INGEST_CI.records_per_page,
      pagesPerStream: INGEST_CI.pages_per_stream,
      throttleEvery: 4,
    });
    assert.ok(measured.throttled > 0);
    assert.equal(measured.invalid, 0);
    const pages = INGEST_CI.streams * INGEST_CI.pages_per_stream;
    assert.equal(measured.accepted, (pages - measured.throttled) * INGEST_CI.records_per_page);
  });
});
