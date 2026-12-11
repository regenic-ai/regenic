const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { QUARANTINE_CI, measureQuarantine } = require("../dist");

describe("sync ingest quarantine", () => {
  it("quarantines revise without a current record and accepts create", async () => {
    const options = {
      samples: QUARANTINE_CI.samples,
      warmup: QUARANTINE_CI.warmup,
    };
    const base = await measureQuarantine(QUARANTINE_CI.records, options);
    const doubled = await measureQuarantine(QUARANTINE_CI.doubled, options);
    assert.equal(base.quarantined, QUARANTINE_CI.records);
    assert.equal(doubled.quarantined, QUARANTINE_CI.doubled);
    assert.equal(base.accepted, 0);
    assert.equal(doubled.accepted, 0);
    assert.equal(base.control_quarantined, 0);
    assert.equal(base.control_accepted, QUARANTINE_CI.records);
    assert.equal(doubled.control_accepted, QUARANTINE_CI.doubled);
    const growth = doubled.ingest.p50_ms / Math.max(base.ingest.p50_ms, 0.001);
    assert.ok(
      growth < QUARANTINE_CI.ingestGrowth,
      `quarantine ingest p50 growth ${growth.toFixed(3)} (${doubled.ingest.p50_ms} / ${base.ingest.p50_ms})`,
    );
  });
});
