const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { API_LOAD_CI, measureIngestApiLoad } = require("../dist");

describe("sync ingest API load performance", () => {
  it("reads inbox while ingesting and stays near-linear", async () => {
    const options = {
      samples: API_LOAD_CI.samples,
      warmup: API_LOAD_CI.warmup,
    };
    const base = await measureIngestApiLoad(API_LOAD_CI.records, options);
    const doubled = await measureIngestApiLoad(API_LOAD_CI.doubled, options);
    assert.ok(base.accepted > 0);
    assert.ok(doubled.accepted > 0);
    assert.equal(base.control_rows, 0);
    assert.equal(doubled.control_rows, 0);
    assert.ok(base.api.p50_ms > 0);
    assert.ok(Number.isFinite(base.api_latency_ms) && base.api_latency_ms >= 0);
    assert.ok(Number.isFinite(base.writer_wait_ms) && base.writer_wait_ms >= 0);
    const growth = doubled.api.p50_ms / Math.max(base.api.p50_ms, 0.001);
    assert.ok(
      growth < API_LOAD_CI.apiGrowth,
      `ingest API p50 growth ${growth.toFixed(3)} (${doubled.api.p50_ms} / ${base.api.p50_ms})`,
    );
  });
});
