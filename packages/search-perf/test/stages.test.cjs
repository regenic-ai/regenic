const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SEARCH_STAGES_CI, measureSearchStages } = require("../dist");

describe("search stages performance", () => {
  it("times hybrid lexical vector rerank publish without HTTP", async () => {
    const options = {
      samples: SEARCH_STAGES_CI.samples,
      warmup: SEARCH_STAGES_CI.warmup,
      dimensions: SEARCH_STAGES_CI.dimensions,
      threadEvents: SEARCH_STAGES_CI.threadEvents,
      limit: SEARCH_STAGES_CI.limit,
    };
    const base = await measureSearchStages(SEARCH_STAGES_CI.events, options);
    const doubled = await measureSearchStages(SEARCH_STAGES_CI.doubled, {
      ...options,
      threadEvents: SEARCH_STAGES_CI.threadEvents * 2,
    });
    assert.ok(base.matched > 0);
    assert.ok(doubled.matched > 0);
    assert.equal(base.control_matched, 0);
    assert.equal(doubled.control_matched, 0);
    const ids = new Set(base.stages.map((stage) => stage.id));
    assert.ok(ids.has("lexical"));
    assert.ok(ids.has("vector"));
    assert.ok(ids.has("rerank"));
    assert.ok(ids.has("publish"));
    const growth = doubled.search.p50_ms / Math.max(base.search.p50_ms, 0.001);
    assert.ok(
      growth < SEARCH_STAGES_CI.searchGrowth,
      `search stages p50 growth ${growth.toFixed(3)} (${doubled.search.p50_ms} / ${base.search.p50_ms})`,
    );
  });
});
