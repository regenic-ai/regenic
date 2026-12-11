const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PROGRESS_CI, measureSyncProgress } = require("../dist");

describe("sync progress and ETA", () => {
  it("reports remaining streams as an ETA range, never a percentage", async () => {
    const options = {
      samples: PROGRESS_CI.samples,
      warmup: PROGRESS_CI.warmup,
    };
    const base = await measureSyncProgress(PROGRESS_CI.streams, options);
    const doubled = await measureSyncProgress(PROGRESS_CI.doubled, options);
    assert.equal(base.discovered, PROGRESS_CI.streams);
    assert.equal(doubled.discovered, PROGRESS_CI.doubled);
    assert.equal(base.remaining_streams, expectedRemaining(PROGRESS_CI.streams));
    assert.equal(doubled.remaining_streams, expectedRemaining(PROGRESS_CI.doubled));
    assert.ok(base.eta_low_ms !== null && base.eta_high_ms !== null);
    assert.ok(base.eta_high_ms >= base.eta_low_ms);
    assert.equal(base.control_remaining, 0);
    assert.equal(base.control_eta, null);
    const growth = doubled.scan.p50_ms / Math.max(base.scan.p50_ms, 0.001);
    assert.ok(
      growth < PROGRESS_CI.scanGrowth,
      `progress scan p50 growth ${growth.toFixed(3)} (${doubled.scan.p50_ms} / ${base.scan.p50_ms})`,
    );
  });
});

function expectedRemaining(streams) {
  let remaining = 0;
  for (let index = 0; index < streams; index += 1) {
    if (index % 4 === 0) remaining += 1;
    if (index % 4 === 1) remaining += 1;
    if (index % 8 === 0) remaining += 1;
  }
  return remaining;
}
