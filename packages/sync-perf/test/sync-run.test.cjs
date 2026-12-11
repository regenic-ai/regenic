const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SYNC_RUN_CI, measureSyncRunCommands } = require("../dist");

describe("sync run pause resume cancel", () => {
  it("pauses, resumes, then cancels attached work", async () => {
    const options = {
      samples: SYNC_RUN_CI.samples,
      warmup: SYNC_RUN_CI.warmup,
    };
    const base = await measureSyncRunCommands(SYNC_RUN_CI.work, options);
    const doubled = await measureSyncRunCommands(SYNC_RUN_CI.doubled, options);
    assert.equal(base.paused, 1);
    assert.equal(base.resumed, 1);
    assert.equal(base.cancelled, 1);
    assert.equal(base.cancelled_work, SYNC_RUN_CI.work);
    assert.equal(doubled.cancelled_work, SYNC_RUN_CI.doubled);
    assert.equal(base.control_cancelled, 1);
    assert.equal(base.control_cancelled_work, 0);
    const growth = doubled.command.p50_ms / Math.max(base.command.p50_ms, 0.001);
    assert.ok(
      growth < SYNC_RUN_CI.commandGrowth,
      `sync-run command p50 growth ${growth.toFixed(3)} (${doubled.command.p50_ms} / ${base.command.p50_ms})`,
    );
  });
});
