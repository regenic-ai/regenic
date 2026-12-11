const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { RECOVERY_CI, measureRecovery } = require("../dist");

describe("sync lease recovery", () => {
  it("replays the held page after the lease expires and never double-claims it", async () => {
    const measured = await measureRecovery(RECOVERY_CI.streams, {
      samples: RECOVERY_CI.samples,
      warmup: RECOVERY_CI.warmup,
      claimLimit: RECOVERY_CI.claim_limit,
    });
    assert.ok(measured.claimed > 0);
    assert.equal(measured.blocked, 0);
    assert.equal(measured.replayed, measured.claimed);
    assert.equal(measured.attempts, 2);
    assert.equal(measured.cursor_advances_without_settle, 0);
    assert.ok(measured.cursor_advances_after_settle > 0);
  });
});
