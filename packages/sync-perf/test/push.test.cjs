const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { PUSH_CI, measurePushIngest } = require("../dist");

describe("sync push ingest performance", () => {
  it("acks unique batches, dedupes replays, and records backpressure", async () => {
    const options = {
      samples: PUSH_CI.samples,
      warmup: PUSH_CI.warmup,
      events: PUSH_CI.events,
      lagMs: PUSH_CI.lag_ms,
    };
    const base = await measurePushIngest(PUSH_CI.batches, options);
    const doubled = await measurePushIngest(PUSH_CI.doubled, options);
    assert.equal(base.accepted, PUSH_CI.batches * PUSH_CI.events);
    assert.equal(doubled.accepted, PUSH_CI.doubled * PUSH_CI.events);
    assert.equal(base.duplicates, 0);
    assert.equal(base.replay_duplicates, PUSH_CI.events);
    assert.equal(base.control_accepted, 0);
    assert.equal(base.backpressure, 1);
    assert.ok(Number.isFinite(base.ack_latency_ms) && base.ack_latency_ms >= 0);
    assert.equal(base.push_lag_ms, PUSH_CI.lag_ms);
    const growth = doubled.ack.p50_ms / Math.max(base.ack.p50_ms, 0.001);
    assert.ok(
      growth < PUSH_CI.ackGrowth,
      `push ack p50 growth ${growth.toFixed(3)} (${doubled.ack.p50_ms} / ${base.ack.p50_ms})`,
    );
  });
});
