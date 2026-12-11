const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SEARCH_AUTH_CACHE_CI, measureAuthorizationCache } = require("../dist");

describe("lexical authorization cache performance", () => {
  it("reuses a compact authorization hash and stays near-linear", async () => {
    const options = {
      samples: SEARCH_AUTH_CACHE_CI.samples,
      warmup: SEARCH_AUTH_CACHE_CI.warmup,
    };
    const base = await measureAuthorizationCache(SEARCH_AUTH_CACHE_CI.documents, options);
    const doubled = await measureAuthorizationCache(SEARCH_AUTH_CACHE_CI.doubled, options);
    assert.equal(base.matched, SEARCH_AUTH_CACHE_CI.documents);
    assert.equal(doubled.matched, SEARCH_AUTH_CACHE_CI.doubled);
    assert.equal(base.control_matched, 0);
    assert.equal(doubled.control_matched, 0);
    const growth = doubled.warm.p50_ms / Math.max(base.warm.p50_ms, 0.001);
    assert.ok(
      growth < SEARCH_AUTH_CACHE_CI.queryGrowth,
      `authorization cache warm p50 growth ${growth.toFixed(3)} (${doubled.warm.p50_ms} / ${base.warm.p50_ms})`,
    );
  });
});
