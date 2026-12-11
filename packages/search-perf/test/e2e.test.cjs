const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SEARCH_E2E_CI, measureSearchE2e } = require("../dist");

describe("search e2e performance", () => {
  it("serves hybrid search over HTTP and stays near-linear", async () => {
    const options = {
      samples: SEARCH_E2E_CI.samples,
      warmup: SEARCH_E2E_CI.warmup,
      dimensions: SEARCH_E2E_CI.dimensions,
      threadEvents: SEARCH_E2E_CI.threadEvents,
      limit: SEARCH_E2E_CI.limit,
    };
    const base = await measureSearchE2e(SEARCH_E2E_CI.events, options);
    const doubled = await measureSearchE2e(SEARCH_E2E_CI.doubled, {
      ...options,
      threadEvents: SEARCH_E2E_CI.threadEvents * 2,
    });
    assert.ok(base.matched > 0);
    assert.ok(doubled.matched > 0);
    assert.equal(base.control_matched, 0);
    assert.equal(doubled.control_matched, 0);
    assert.ok(base.bytes > 0);
    const ids = new Set(base.stages.map((stage) => stage.id));
    assert.ok(ids.has("lexical"));
    assert.ok(ids.has("vector"));
    assert.ok(ids.has("rerank"));
    assert.ok(ids.has("publish"));
    const growth = doubled.request.p50_ms / Math.max(base.request.p50_ms, 0.001);
    assert.ok(
      growth < SEARCH_E2E_CI.requestGrowth,
      `search e2e p50 growth ${growth.toFixed(3)} (${doubled.request.p50_ms} / ${base.request.p50_ms})`,
    );
  });
});
