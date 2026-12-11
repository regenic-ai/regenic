const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { CONNECTION_WAIT_CI, measureConnectionWait } = require("../dist");

describe("sync sqlite split connection wait", () => {
  it("reads inbox while the writer is stalled and stays near-linear", async () => {
    const options = {
      samples: CONNECTION_WAIT_CI.samples,
      warmup: CONNECTION_WAIT_CI.warmup,
    };
    const base = await measureConnectionWait(CONNECTION_WAIT_CI.records, options);
    const doubled = await measureConnectionWait(CONNECTION_WAIT_CI.doubled, options);
    assert.ok(base.accepted >= CONNECTION_WAIT_CI.records);
    assert.ok(doubled.accepted >= CONNECTION_WAIT_CI.doubled);
    assert.ok(base.rows > 0);
    assert.ok(base.control_rows > 0);
    for (const measured of [base, doubled]) {
      assert.ok(measured.connection_wait_ms <= CONNECTION_WAIT_CI.waitMaxMs);
      assert.ok(measured.writer_wait_ms <= CONNECTION_WAIT_CI.waitMaxMs);
      assert.ok(measured.api.p50_ms < 20);
    }
    const growth = doubled.api.p50_ms / Math.max(base.api.p50_ms, 0.001);
    assert.ok(
      growth < CONNECTION_WAIT_CI.apiGrowth,
      `connection-wait listInbox p50 growth ${growth.toFixed(3)} (${doubled.api.p50_ms} / ${base.api.p50_ms})`,
    );
  });
});
