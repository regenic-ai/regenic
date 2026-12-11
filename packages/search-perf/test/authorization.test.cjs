const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SEARCH_AUTH_CI, measureAuthorization } = require("../dist");

describe("lexical authorization set performance", () => {
  it("matches the authorized subset and stays near-linear", async () => {
    const options = {
      samples: SEARCH_AUTH_CI.samples,
      warmup: SEARCH_AUTH_CI.warmup,
    };
    const base = await measureAuthorization(SEARCH_AUTH_CI.documents, options);
    const doubled = await measureAuthorization(SEARCH_AUTH_CI.doubled, options);
    assert.equal(base.matched, SEARCH_AUTH_CI.documents);
    assert.equal(doubled.matched, SEARCH_AUTH_CI.doubled);
    assert.equal(base.half_matched, SEARCH_AUTH_CI.documents / 2);
    assert.equal(doubled.half_matched, SEARCH_AUTH_CI.doubled / 2);
    assert.equal(base.control_matched, 0);
    assert.equal(doubled.control_matched, 0);
    const growth = doubled.query.p50_ms / Math.max(base.query.p50_ms, 0.001);
    assert.ok(
      growth < SEARCH_AUTH_CI.queryGrowth,
      `authorization query p50 growth ${growth.toFixed(3)} (${doubled.query.p50_ms} / ${base.query.p50_ms})`,
    );
  });
});
