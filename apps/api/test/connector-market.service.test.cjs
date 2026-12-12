const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { describe, it } = require("node:test");
const {
  ConnectorMarketService,
  OFFICIAL_CONNECTOR_MARKET_INDEX_URL,
} = require("../dist/connector-market.service");

const release = {
  version: "1.2.3",
  published_at: "2026-10-12T10:00:00.000Z",
  engines_regenic: "1.0",
  integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
  driver_exports: ["exampleDriver"],
  executor_exports: ["exampleExecutor"],
};

function index() {
  return {
    format: 1,
    title: "Regenic Connectors",
    connectors: [
      {
        name: "@example/regenic-connector-example",
        title: "Example",
        description: "An example connector",
        author: "Example team",
        homepage: "https://example.com",
        repository: "https://github.com/example/example",
        keywords: ["regenic-connector"],
        versions: [release],
      },
    ],
  };
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ConnectorMarketService", () => {
  it("supports explicitly disabling the official market without making a request", async () => {
    const service = new ConnectorMarketService();
    let fetched = false;
    const market = await service.getMarket(false, {
      REGENIC_CONNECTOR_MARKET_INDEX_URL: "off",
    }, async () => {
      fetched = true;
      return jsonResponse(index());
    });

    assert.deepEqual(market, { configured: false, title: null, connectors: [] });
    assert.equal(fetched, false);
  });

  it("uses the official index when no deployment override is configured", async () => {
    const service = new ConnectorMarketService();
    let requested;
    const market = await service.getMarket(false, {}, async (url) => {
      requested = url.href;
      return jsonResponse(index());
    });

    assert.equal(requested, OFFICIAL_CONNECTOR_MARKET_INDEX_URL);
    assert.equal(market.configured, true);
    assert.equal(market.connectors.length, 1);
  });

  it("reads a format 2 index and lists every official package", async () => {
    const service = new ConnectorMarketService();
    const root = path.resolve(__dirname, "../../..");
    const market = await service.getMarket(false, { REGENIC_REPO_ROOT: root }, async () => {
      throw new Error("the shipped index is local");
    });
    assert.deepEqual(
      market.connectors.map((connector) => connector.name).sort(),
      [
        "@regenic/connector-github-copilot",
        "@regenicapi/cursor-connector",
        "@regenicapi/dingtalk-connector",
        "@regenicapi/dsh-connector",
        "@regenicapi/feishu-connector",
        "@regenicapi/server-app-connector",
      ],
    );
    for (const connector of market.connectors) {
      assert.ok(connector.versions[0].driver_exports.length > 0);
    }
    const { officialPluginCatalog } = require("../dist/plugin-market.service");
    const document = JSON.parse(readFileSync(path.join(root, "market", "connectors.json"), "utf8"));
    const catalog = officialPluginCatalog(document, { id: "official", label: "npm", rank: "official" });
    const copilot = catalog.plugins.find((plugin) => plugin.id === "@regenic/connector-github-copilot");
    assert.ok(copilot.versions.some((version) => /GitHub Copilot/.test(version.changelog_md)));
    const insights = catalog.plugins.find((plugin) => plugin.id === "@regenicapi/regenic-insights");
    assert.equal(insights.versions[0].engines.regenic, "1.0");
    assert.equal(catalog.plugins.some((plugin) => plugin.id === "@regenicapi/dsh-connector"), true);
  });

  it("validates and normalizes a configured static index", async () => {
    const service = new ConnectorMarketService();
    let requestOptions;
    const unsafeLinks = index();
    unsafeLinks.connectors[0].homepage = "javascript:alert(1)";
    const market = await service.getMarket(
      false,
      { REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json" },
      async (_url, options) => {
        requestOptions = options;
        return jsonResponse(unsafeLinks);
      },
    );

    assert.equal(requestOptions.redirect, "error");
    assert.equal(market.configured, true);
    assert.equal(market.title, "Regenic Connectors");
    assert.equal(market.connectors[0].name, "@example/regenic-connector-example");
    assert.equal(market.connectors[0].versions[0].integrity, release.integrity);
    assert.deepEqual(
      market.connectors[0].versions[0].executor_exports,
      ["exampleExecutor"],
    );
    assert.equal(market.connectors[0].versions[0].compatible, true);
    assert.equal(market.connectors[0].homepage, undefined);
  });

  it("treats executor exports as optional for existing format-1 indexes", async () => {
    const legacy = index();
    delete legacy.connectors[0].versions[0].executor_exports;
    const service = new ConnectorMarketService();
    const market = await service.getMarket(
      false,
      { REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json" },
      async () => jsonResponse(legacy),
    );

    assert.deepEqual(market.connectors[0].versions[0].executor_exports, []);
  });

  it("uses the current exact connector protocol for compatibility status", async () => {
    const service = new ConnectorMarketService();
    const incompatible = index();
    incompatible.connectors[0].versions[0].engines_regenic = "^1.0";
    const market = await service.getMarket(
      true,
      { REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json" },
      async () => jsonResponse(incompatible),
    );

    assert.equal(market.connectors[0].versions[0].compatible, false);
  });

  it("caches a successful index and supports explicit refresh", async () => {
    const service = new ConnectorMarketService();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return jsonResponse(index());
    };
    const env = {
      REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json",
    };

    await service.getMarket(false, env, fetchImpl);
    await service.getMarket(false, env, fetchImpl);
    assert.equal(calls, 1);
    await service.getMarket(true, env, fetchImpl);
    assert.equal(calls, 2);
  });

  it("serves the last index when a later fetch fails", async () => {
    const service = new ConnectorMarketService();
    const env = {
      REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json",
    };
    let calls = 0;
    await service.getMarket(false, env, async () => {
      calls += 1;
      return jsonResponse(index());
    });
    service.cache.expiresAt = 0;
    const market = await service.getMarket(false, env, async () => {
      calls += 1;
      throw new Error("timeout");
    });
    assert.equal(calls, 2);
    assert.equal(market.configured, true);
    assert.equal(market.connectors[0].name, "@example/regenic-connector-example");
  });

  it("still reports unavailable when the index fails and nothing is cached", async () => {
    const service = new ConnectorMarketService();
    await assert.rejects(
      service.getMarket(
        false,
        { REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json" },
        async () => {
          throw new Error("timeout");
        },
      ),
      (error) => error.getStatus() === 503
        && error.getResponse().error.code === "connector_market_unavailable",
    );
  });

  it("rejects insecure URLs, redirect responses, and malformed index data", async () => {
    const service = new ConnectorMarketService();
    await assert.rejects(
      service.getMarket(false, {
        REGENIC_CONNECTOR_MARKET_INDEX_URL: "http://market.example/connectors.json",
      }),
      (error) => error.getStatus() === 503,
    );

    await assert.rejects(
      service.getMarket(
        true,
        { REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json" },
        async (_url, options) => {
          assert.equal(options.redirect, "error");
          return jsonResponse({}, 302);
        },
      ),
      (error) => error.getStatus() === 503,
    );

    await assert.rejects(
      service.getMarket(
        true,
        { REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json" },
        async () => jsonResponse({ format: 2 }),
      ),
      (error) => error.getStatus() === 503,
    );

    await assert.rejects(
      service.getMarket(
        true,
        { REGENIC_CONNECTOR_MARKET_INDEX_URL: "https://market.example/connectors.json" },
        async () => new Response("{}", {
          headers: { "content-length": String(2 * 1024 * 1024 + 1) },
        }),
      ),
      (error) => error.getStatus() === 503,
    );
  });
});
