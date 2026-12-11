const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { DURABLE_RECOVERY_CI, measureDurableRecovery } = require("../dist");

describe("sync durable recovery", () => {
  it("keeps settled cursors and a held lease after the store is closed and reopened", async () => {
    const options = {
      samples: DURABLE_RECOVERY_CI.samples,
      warmup: DURABLE_RECOVERY_CI.warmup,
    };
    const base = await measureDurableRecovery(DURABLE_RECOVERY_CI.streams, options);
    const doubled = await measureDurableRecovery(DURABLE_RECOVERY_CI.doubled, options);
    assert.equal(base.cursors_lost, 0);
    assert.equal(doubled.cursors_lost, 0);
    assert.equal(base.held_lease_stolen, 0);
    assert.equal(doubled.held_lease_stolen, 0);
    assert.equal(base.control_present, 0);
    const growth = doubled.reopen.p50_ms / Math.max(base.reopen.p50_ms, 0.001);
    assert.ok(
      growth < DURABLE_RECOVERY_CI.reopenGrowth,
      `reopen p50 growth ${growth.toFixed(3)} (${doubled.reopen.p50_ms} / ${base.reopen.p50_ms})`,
    );
  });
});
