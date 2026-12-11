const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { RECIPE_MATCH_CI, measureRecipeMatch } = require("../dist");

describe("recipe match performance", () => {
  it("keeps match latency near-linear when the recipe list doubles", async () => {
    const base = await measureRecipeMatch(RECIPE_MATCH_CI.recipes, RECIPE_MATCH_CI.subjects, {
      samples: RECIPE_MATCH_CI.samples,
      warmup: RECIPE_MATCH_CI.warmup,
    });
    const doubled = await measureRecipeMatch(RECIPE_MATCH_CI.doubled, RECIPE_MATCH_CI.subjects, {
      samples: RECIPE_MATCH_CI.samples,
      warmup: RECIPE_MATCH_CI.warmup,
    });
    assert.equal(base.hits, RECIPE_MATCH_CI.subjects);
    assert.equal(doubled.hits, RECIPE_MATCH_CI.subjects);
    assert.equal(base.control_hits, 0);
    assert.equal(doubled.control_hits, 0);
    const growth = doubled.match.p50_ms / Math.max(base.match.p50_ms, 0.001);
    assert.ok(
      growth < RECIPE_MATCH_CI.matchGrowth,
      `match p50 growth ${growth.toFixed(3)} (${doubled.match.p50_ms} / ${base.match.p50_ms})`,
    );
  });
});
