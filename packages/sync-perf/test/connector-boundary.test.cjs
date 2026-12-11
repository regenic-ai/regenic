const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { BOUNDARY_CI, measureConnectorBoundary } = require("../dist");

describe("sync connector boundary performance", () => {
  it("accepts the same records over stdio as in-process and stays near-linear", async () => {
    const options = {
      samples: BOUNDARY_CI.samples,
      warmup: BOUNDARY_CI.warmup,
      recordsPerPage: BOUNDARY_CI.records_per_page,
      pagesPerStream: BOUNDARY_CI.pages_per_stream,
    };
    const expected = (streams) =>
      streams * BOUNDARY_CI.pages_per_stream * BOUNDARY_CI.records_per_page;
    const base = await measureConnectorBoundary(BOUNDARY_CI.streams, options);
    const doubled = await measureConnectorBoundary(BOUNDARY_CI.doubled, options);
    assert.equal(base.embedded_accepted, expected(BOUNDARY_CI.streams));
    assert.equal(base.subprocess_accepted, expected(BOUNDARY_CI.streams));
    assert.equal(doubled.embedded_accepted, expected(BOUNDARY_CI.doubled));
    assert.equal(doubled.subprocess_accepted, expected(BOUNDARY_CI.doubled));
    assert.ok(base.subprocess_ms > 0);
    const growth = doubled.subprocess.p50_ms / Math.max(base.subprocess.p50_ms, 0.001);
    assert.ok(
      growth < BOUNDARY_CI.subprocessGrowth,
      `subprocess p50 growth ${growth.toFixed(3)} (${doubled.subprocess.p50_ms} / ${base.subprocess.p50_ms})`,
    );
  });
});
