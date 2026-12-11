const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { ATTRIBUTE_CANDIDATES_CI, measureAttributeCandidates } = require("../dist");

describe("automation attribute candidates", () => {
  it("filters attribute-change recipes and leaves push recipes unmatched", async () => {
    const options = {
      samples: ATTRIBUTE_CANDIDATES_CI.samples,
      warmup: ATTRIBUTE_CANDIDATES_CI.warmup,
      changes: ATTRIBUTE_CANDIDATES_CI.changes,
    };
    const base = await measureAttributeCandidates(ATTRIBUTE_CANDIDATES_CI.recipes, options);
    const doubled = await measureAttributeCandidates(ATTRIBUTE_CANDIDATES_CI.doubled, options);
    assert.equal(base.candidates, ATTRIBUTE_CANDIDATES_CI.recipes - 1);
    assert.equal(doubled.candidates, ATTRIBUTE_CANDIDATES_CI.doubled - 1);
    assert.equal(base.attribute_automation_candidates, ATTRIBUTE_CANDIDATES_CI.changes);
    assert.ok(base.matches > 0);
    assert.equal(base.control_candidates, 0);
    assert.equal(doubled.control_candidates, 0);
    const growth = doubled.scan.p50_ms / Math.max(base.scan.p50_ms, 0.001);
    assert.ok(
      growth < ATTRIBUTE_CANDIDATES_CI.scanGrowth,
      `attribute candidate p50 growth ${growth.toFixed(3)} (${doubled.scan.p50_ms} / ${base.scan.p50_ms})`,
    );
  });
});
