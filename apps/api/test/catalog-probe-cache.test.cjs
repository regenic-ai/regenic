const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { CatalogProbeCache } = require("../dist/catalog-probe-cache");

describe("CatalogProbeCache", () => {
  it("does not wait for a live probe on peek", async () => {
    const cache = new CatalogProbeCache();
    let resolveProbe;
    const pending = new Promise((resolve) => {
      resolveProbe = resolve;
    });
    cache.schedule({
      probeCatalog: () => pending,
    });
    assert.deepEqual(cache.peek().services, {});
    resolveProbe({
      services: { "lark-cli": { ready: true } },
      field_options: {},
    });
    await pending;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    assert.equal(cache.peek().services["lark-cli"].ready, true);
  });

  it("merges probe keys instead of replacing prior readiness", async () => {
    let clock = 0;
    const cache = new CatalogProbeCache();
    cache.schedule(
      {
        probeCatalog: async () => ({
          services: { "lark-cli": { ready: true } },
          field_options: {},
        }),
      },
      process.env,
      () => clock,
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    clock = 25_000;
    cache.schedule(
      {
        probeCatalog: async () => ({
          services: {},
          field_options: {},
        }),
      },
      process.env,
      () => clock,
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    assert.equal(cache.peek().services["lark-cli"].ready, true);
  });

  it("reprobes when an installation target changes", async () => {
    const cache = new CatalogProbeCache();
    const seen = [];
    const drivers = {
      probeCatalog: async (_env, installations = []) => {
        seen.push(installations.map((item) => item.config.base_url));
        return { services: { "dsh-web": { ready: true } }, field_options: {} };
      },
    };
    const installation = {
      id: "dsh-1",
      org_id: "org",
      connector_type: "dsh-session",
      status: "enabled",
      config: { base_url: "http://127.0.0.1:3080" },
      created_at: "2026-12-23T00:00:00.000Z",
      updated_at: "2026-12-23T00:00:00.000Z",
    };
    cache.schedule(drivers, process.env, () => 0, [installation]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    cache.schedule(drivers, process.env, () => 1, [{
      ...installation,
      config: { base_url: "http://127.0.0.1:4080" },
    }]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(seen, [
      ["http://127.0.0.1:3080"],
      ["http://127.0.0.1:4080"],
    ]);
  });
});
