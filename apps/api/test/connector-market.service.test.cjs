const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");
const { ConnectorMarketService } = require("../dist/connector-market.service");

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

const demoIntegrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;

function demoPackument(version = "1.2.3") {
  return {
    name: "@regenic/connector-demo",
    versions: {
      [version]: {
        name: "@regenic/connector-demo",
        version,
        description: "Demo connector",
        regenic: {
          plugin: true,
          displayName: "Demo",
          displayNames: { en: "Demo", zh: "示例" },
          summaries: { en: "Bring demo messages into Regenic.", zh: "将示例消息同步到 Regenic。" },
          capabilities: {
            en: ["Sync messages"],
            zh: ["同步消息"],
          },
          dataUse: { en: "Uses demo messages.", zh: "会使用示例消息。" },
          releaseSummaries: { en: "First release.", zh: "首个版本。" },
          purpose: "chat",
          connectionMode: "any",
          engines: { regenic: "1.0" },
          contributes: { drivers: ["demoDriver"] },
        },
        dist: { integrity: demoIntegrity },
      },
    },
    time: { [version]: "2026-12-14T00:00:00.000Z" },
  };
}

function tempMarket(seed) {
  const root = mkdtempSync(path.join(tmpdir(), "regenic-market-"));
  const dir = path.join(root, "market");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "connectors.txt"), "@regenic/connector-demo\n");
  if (seed) writeFileSync(path.join(dir, "connectors.json"), JSON.stringify(seed));
  return root;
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

  it("reads official versions from npm for the reviewed package list", async () => {
    const root = tempMarket(index());
    const service = new ConnectorMarketService();
    let requested;
    try {
      const market = await service.getMarket(false, { REGENIC_REPO_ROOT: root }, async (url) => {
        requested = url.href;
        return jsonResponse(demoPackument("9.9.9"));
      });
      assert.equal(requested, "https://registry.npmjs.org/%40regenic%2Fconnector-demo");
      assert.equal(market.freshness, "live");
      assert.equal(market.connectors[0].name, "@regenic/connector-demo");
      assert.equal(market.connectors[0].versions[0].version, "9.9.9");
      assert.equal(market.connectors[0].versions[0].integrity, demoIntegrity);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("caches an official npm catalog for a later read and refreshes on demand", async () => {
    const root = tempMarket();
    const service = new ConnectorMarketService();
    let calls = 0;
    const env = { REGENIC_REPO_ROOT: root };
    const fetchImpl = async () => {
      calls += 1;
      return jsonResponse(demoPackument());
    };
    try {
      await service.getMarket(false, env, fetchImpl);
      await service.getMarket(false, env, fetchImpl);
      assert.equal(calls, 1);
      await service.getMarket(true, env, fetchImpl);
      assert.equal(calls, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("serves the saved seed when npm has never succeeded", async () => {
    const service = new ConnectorMarketService();
    const root = path.resolve(__dirname, "../../..");
    const market = await service.getMarket(false, { REGENIC_REPO_ROOT: root }, async () => {
      throw new Error("npm unavailable");
    });
    assert.equal(market.freshness, "seed");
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
    const { officialPluginCatalog } = require("../dist/plugin-market.service");
    const document = JSON.parse(readFileSync(path.join(root, "market", "connectors.json"), "utf8"));
    const catalog = officialPluginCatalog(document, { id: "official", label: "npm", rank: "official" });
    const copilot = catalog.plugins.find((plugin) => plugin.id === "@regenic/connector-github-copilot");
    assert.ok(copilot.versions.some((version) => /GitHub Copilot/.test(version.changelog_md)));
    const insights = catalog.plugins.find((plugin) => plugin.id === "@regenicapi/regenic-insights");
    assert.equal(insights.versions[0].engines.regenic, "1.0");
  });

  it("keeps the last npm result when a later refresh fails", async () => {
    const root = tempMarket(index());
    const service = new ConnectorMarketService();
    const env = { REGENIC_REPO_ROOT: root };
    try {
      await service.getMarket(false, env, async () => jsonResponse(demoPackument("4.5.6")));
      service.cache.expiresAt = 0;
      const market = await service.getMarket(true, env, async () => {
        throw new Error("npm unavailable");
      });
      assert.equal(market.freshness, "cached");
      assert.equal(market.connectors[0].versions[0].version, "4.5.6");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
