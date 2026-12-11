const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { HTTP_RPC_CI, measureHttpRpc } = require("../dist");

describe("automation HTTP executor performance", () => {
  it("completes one child-process start per item and stays near-linear", async () => {
    const options = { samples: HTTP_RPC_CI.samples, warmup: HTTP_RPC_CI.warmup };
    const base = await measureHttpRpc(HTTP_RPC_CI.items, options);
    const doubled = await measureHttpRpc(HTTP_RPC_CI.doubled, options);
    assert.equal(base.started, HTTP_RPC_CI.items);
    assert.equal(doubled.started, HTTP_RPC_CI.doubled);
    const growth = doubled.start.p50_ms / Math.max(base.start.p50_ms, 0.001);
    assert.ok(
      growth < HTTP_RPC_CI.startGrowth,
      `HTTP start p50 growth ${growth.toFixed(3)} (${doubled.start.p50_ms} / ${base.start.p50_ms})`,
    );
  });
});
