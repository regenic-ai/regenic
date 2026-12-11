const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { CATALOG_CI, measureCatalogRefresh } = require("../dist");

describe("sync catalog refresh performance", () => {
  it("keeps refresh latency near-linear when the directory doubles", async () => {
    const base = await measureCatalogRefresh(CATALOG_CI.streams, {
      samples: CATALOG_CI.samples,
      warmup: CATALOG_CI.warmup,
      pageSize: CATALOG_CI.page_size,
    });
    const doubled = await measureCatalogRefresh(CATALOG_CI.doubled, {
      samples: CATALOG_CI.samples,
      warmup: CATALOG_CI.warmup,
      pageSize: CATALOG_CI.page_size,
    });
    assert.equal(base.discovered, CATALOG_CI.streams);
    assert.equal(doubled.discovered, CATALOG_CI.doubled);
    assert.equal(base.control_discovered, 1);
    const growth = doubled.refresh.p50_ms / Math.max(base.refresh.p50_ms, 0.001);
    assert.ok(
      growth < CATALOG_CI.refreshGrowth,
      `catalog refresh p50 growth ${growth.toFixed(3)} (${doubled.refresh.p50_ms} / ${base.refresh.p50_ms})`,
    );
  });
});
