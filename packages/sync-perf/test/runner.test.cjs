const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { RUNNER_CI, measureRunnerPoll } = require("../dist");

describe("sync connector runner poll", () => {
  it("records ingest_ms on pages and settle_ms on the empty-page control", async () => {
    const options = {
      samples: RUNNER_CI.samples,
      warmup: RUNNER_CI.warmup,
      recordsPerPage: RUNNER_CI.records_per_page,
    };
    const base = await measureRunnerPoll(RUNNER_CI.pages, options);
    const doubled = await measureRunnerPoll(RUNNER_CI.doubled, options);
    assert.equal(base.completed, RUNNER_CI.pages);
    assert.equal(doubled.completed, RUNNER_CI.doubled);
    assert.equal(base.accepted, RUNNER_CI.pages * RUNNER_CI.records_per_page);
    assert.equal(doubled.accepted, RUNNER_CI.doubled * RUNNER_CI.records_per_page);
    assert.ok(Number.isFinite(base.ingest_ms) && base.ingest_ms >= 0);
    assert.ok(Number.isFinite(base.source_poll_ms) && base.source_poll_ms >= 0);
    assert.equal(base.control_completed, RUNNER_CI.pages);
    assert.equal(base.control_accepted, 0);
    assert.equal(base.control_ingest_ms, 0);
    assert.ok(Number.isFinite(base.control_settle_ms) && base.control_settle_ms >= 0);
    const growth = doubled.poll.p50_ms / Math.max(base.poll.p50_ms, 0.001);
    assert.ok(
      growth < RUNNER_CI.pollGrowth,
      `runner poll p50 growth ${growth.toFixed(3)} (${doubled.poll.p50_ms} / ${base.poll.p50_ms})`,
    );
  });
});
