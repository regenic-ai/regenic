const assert = require("node:assert/strict");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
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

function demoPackument(version = "1.2.3", name = "@regenic/connector-demo") {
  return {
    name,
    versions: {
      [version]: {
        name,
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

function tempMarket(seed, packages = "@regenic/connector-demo\n") {
  const root = mkdtempSync(path.join(tmpdir(), "regenic-market-"));
  const dir = path.join(root, "market");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "connectors.txt"), packages);
  if (seed) writeFileSync(path.join(dir, "connectors.json"), JSON.stringify(seed));
  return root;
}

function savedPlugin(id) {
  return {
    format: 2,
    title: "Regenic Connectors",
    plugins: [{
      id,
      kind: "connector",
      name: "Saved",
      purpose: "chat",
      connection_mode: "any",
      publisher: { id: "regenic", name: "Regenic", official: true },
      summary: "saved",
      versions: [{
        version: "0.1.0",
        published_at: "2026-01-01T00:00:00.000Z",
        channel: "stable",
        engines: { connector_protocol: "1.0" },
        restart: "restart_kernel",
        integrity: demoIntegrity,
        registry: "npm",
        contributes: { drivers: ["savedDriver"], executors: [] },
      }],
    }],
  };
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
      const market = await service.getMarket(true, { REGENIC_REPO_ROOT: root }, async (url) => {
        requested = url.href;
        return jsonResponse(demoPackument("9.9.9"));
      });
      assert.equal(requested, "https://registry.npmjs.org/%40regenic%2Fconnector-demo");
      assert.equal(market.freshness, "live");
      assert.equal(market.connectors[0].name, "@regenic/connector-demo");
      assert.equal(market.connectors[0].versions[0].version, "9.9.9");
      assert.equal(market.connectors[0].versions[0].integrity, demoIntegrity);
      assert.deepEqual(market.stale_ids, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the other apps when one npm package fails", async () => {
    const failed = "@regenic/connector-other";
    const root = tempMarket(savedPlugin(failed), "@regenic/connector-demo\n@regenic/connector-other\n");
    const service = new ConnectorMarketService();
    try {
      const market = await service.getMarket(true, { REGENIC_REPO_ROOT: root }, async (url) => {
        if (String(url).includes("connector-other")) throw new Error("registry down");
        return jsonResponse(demoPackument("9.9.9"));
      });
      assert.equal(market.freshness, "mixed");
      assert.deepEqual(market.stale_ids, [failed]);
      assert.deepEqual(
        market.connectors.map((connector) => [connector.name, connector.versions[0].version]),
        [["@regenic/connector-demo", "9.9.9"], [failed, "0.1.0"]],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the allowlist and package metadata without a local market directory", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "regenic-empty-"));
    const service = new ConnectorMarketService();
    const requested = [];
    try {
      const market = await service.getMarket(false, { REGENIC_REPO_ROOT: root }, async (url) => {
        const href = typeof url === "string" ? url : url.href;
        requested.push(href);
        if (href.endsWith("/market/connectors.txt")) {
          return new Response("@regenic/connector-demo\n");
        }
        return jsonResponse(demoPackument("3.0.0"));
      });
      assert.equal(requested[0], "https://raw.githubusercontent.com/regenic-ai/regenic/main/market/connectors.txt");
      assert.equal(market.freshness, "live");
      assert.equal(market.connectors[0].versions[0].version, "3.0.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("asks npm for every allowlisted package at the same time", async () => {
    const root = tempMarket(undefined, "@regenic/connector-demo\n@regenic/connector-other\n");
    const service = new ConnectorMarketService();
    let started = 0;
    let release;
    const bothStarted = new Promise((resolve) => {
      release = resolve;
    });
    try {
      const market = await Promise.race([
        service.getMarket(false, { REGENIC_REPO_ROOT: root }, async (url) => {
          started += 1;
          if (started === 2) release();
          await bothStarted;
          const name = String(url).includes("connector-other")
            ? "@regenic/connector-other"
            : "@regenic/connector-demo";
          return jsonResponse(demoPackument("1.0.0", name));
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("packages were read one by one")), 500)),
      ]);
      assert.equal(market.connectors.length, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the stable release when an older version cannot be installed", async () => {
    const root = tempMarket();
    const service = new ConnectorMarketService();
    const packument = demoPackument("1.2.0");
    packument.versions["1.2.0"].description = "Stable connector";
    packument.versions["1.3.0-beta.1"] = {
      ...packument.versions["1.2.0"],
      version: "1.3.0-beta.1",
      description: "Beta connector",
    };
    packument.time["1.3.0-beta.1"] = "2026-12-20T00:00:00.000Z";
    packument.versions["0.1.0"] = {
      ...packument.versions["1.2.0"],
      version: "0.1.0",
      description: "Broken",
      dist: { integrity: "sha1-legacy" },
    };
    packument.time["0.1.0"] = "2026-01-01T00:00:00.000Z";
    try {
      const document = (await service.readIndexDocument(true, { REGENIC_REPO_ROOT: root }, async () => jsonResponse(packument))).document;
      const { officialPluginCatalog, currentMarketRelease } = require("../dist/plugin-market.service");
      const catalog = officialPluginCatalog(document, { id: "official", label: "npm", rank: "official" });
      const plugin = catalog.plugins[0];
      assert.equal(plugin.summary, "Stable connector");
      assert.deepEqual(plugin.versions.map((item) => item.version), ["1.3.0-beta.1", "1.2.0"]);
      assert.equal(currentMarketRelease(plugin.versions, () => true).version, "1.2.0");
      assert.equal(currentMarketRelease([plugin.versions[0]], () => true).version, "1.3.0-beta.1");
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

  it("reports an in-flight refresh while a fresh cache is still shown", async () => {
    const root = tempMarket(savedPlugin("@regenic/connector-demo"));
    const service = new ConnectorMarketService();
    const env = { REGENIC_REPO_ROOT: root };
    let release = () => {};
    const versionOf = (document) => document.plugins[0].versions[0].version;
    try {
      await service.getMarket(true, env, async () => jsonResponse(demoPackument("1.0.0")));
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const refreshFetch = async () => {
        calls += 1;
        await gate;
        return jsonResponse(demoPackument("2.0.0"));
      };
      const refreshing = service.getMarket(true, env, refreshFetch);
      const fast = await service.readIndexDocument(false, env, refreshFetch);
      assert.equal(fast.refreshing, true);
      assert.equal(versionOf(fast.document), "1.0.0");
      const waited = service.readIndexDocument(false, env, refreshFetch, true);
      const tooSoon = await Promise.race([
        waited.then(() => "done", () => "done"),
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 40)),
      ]);
      assert.equal(tooSoon, "waiting");
      assert.equal(calls, 1);
      release();
      await refreshing;
      const settled = await waited;
      assert.equal(settled.refreshing, false);
      assert.equal(versionOf(settled.document), "2.0.0");
      assert.equal(calls, 1);
    } finally {
      release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("serves the saved seed when npm has never succeeded", async () => {
    const service = new ConnectorMarketService();
    const root = path.resolve(__dirname, "../../..");
    const env = { REGENIC_REPO_ROOT: root };
    const fetchImpl = async () => {
      throw new Error("npm unavailable");
    };
    const market = await service.getMarket(false, env, fetchImpl);
    assert.equal(market.freshness, "seed");
    assert.deepEqual(
      market.connectors.map((connector) => connector.name).sort(),
      [
        "@regenic-ai/cursor-connector",
        "@regenic-ai/dsh-connector",
        "@regenic/connector-github-copilot",
        "@regenicapi/dingtalk-connector",
        "@regenicapi/feishu-connector",
        "@regenicapi/server-app-connector",
        "@regenicapi/wecom-connector",
      ],
    );
    const { officialPluginCatalog } = require("../dist/plugin-market.service");
    const document = JSON.parse(readFileSync(path.join(root, "market", "connectors.json"), "utf8"));
    const catalog = officialPluginCatalog(document, { id: "official", label: "npm", rank: "official" });
    const copilot = catalog.plugins.find((plugin) => plugin.id === "@regenic/connector-github-copilot");
    assert.ok(copilot.versions.some((version) => /GitHub Copilot/.test(version.changelog_md)));
    const insights = catalog.plugins.find((plugin) => plugin.id === "@regenicapi/regenic-insights");
    assert.equal(insights.versions[0].engines.regenic, "1.0");
    await service.settleOfficial(env, fetchImpl);
    assert.equal(service.refreshing, false);
  });

  it("returns a saved catalog without waiting for npm, then joins that one refresh", async () => {
    const root = tempMarket(savedPlugin("@regenic/connector-demo"));
    const pluginDir = path.join(root, "plugins");
    mkdirSync(pluginDir);
    const service = new ConnectorMarketService();
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const env = { REGENIC_REPO_ROOT: root, REGENIC_PLUGIN_DIR: pluginDir };
    const fetchImpl = async () => {
      calls += 1;
      await gate;
      return jsonResponse(demoPackument("9.9.9"));
    };
    try {
      const first = await service.getMarket(false, env, fetchImpl);
      assert.equal(first.freshness, "seed");
      assert.equal(first.connectors[0].versions[0].version, "0.1.0");
      assert.equal(service.refreshing, true);
      const waited = service.readIndexDocument(false, env, fetchImpl, true);
      release();
      await waited;
      const live = await service.getMarket(false, env, fetchImpl);
      assert.equal(calls, 1);
      assert.equal(service.refreshing, false);
      assert.equal(live.freshness, "live");
      assert.equal(live.connectors[0].versions[0].version, "9.9.9");
      const again = new ConnectorMarketService();
      let secondCalls = 0;
      let secondRelease = () => {};
      const secondGate = new Promise((resolve) => {
        secondRelease = resolve;
      });
      const secondFetch = async () => {
        secondCalls += 1;
        await secondGate;
        return jsonResponse(demoPackument("7.0.0"));
      };
      const disk = await again.getMarket(false, env, secondFetch);
      assert.equal(disk.freshness, "cached");
      assert.equal(disk.connectors[0].versions[0].version, "9.9.9");
      assert.equal(again.refreshing, true);
      secondRelease();
      await again.settleOfficial(env, secondFetch);
      assert.equal(secondCalls, 1);
      const updated = await again.getMarket(false, env, secondFetch);
      assert.equal(updated.connectors[0].versions[0].version, "7.0.0");
      assert.equal(secondCalls, 1);
    } finally {
      release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the saved catalog marked refreshing after npm finishes during a later read", async () => {
    const { PluginMarketService } = require("../dist/plugin-market.service");
    const root = tempMarket(savedPlugin("@regenic/connector-demo"));
    const pluginDir = path.join(root, "plugins");
    mkdirSync(pluginDir);
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const fetchImpl = async () => {
      await gate;
      return jsonResponse(demoPackument("9.9.9"));
    };
    const env = { REGENIC_REPO_ROOT: root, REGENIC_PLUGIN_DIR: pluginDir };
    class FinishDuringRead extends ConnectorMarketService {
      async readIndexDocument(refresh, marketEnv, _fetch, wait) {
        const read = await super.readIndexDocument(refresh, marketEnv, fetchImpl, wait);
        if (read.refreshing) {
          release();
          await this.settleOfficial(marketEnv, fetchImpl);
        }
        return read;
      }
    }
    const plugins = {
      deployment: () => "local",
      managedPluginDirectory: () => pluginDir,
    };
    const market = new PluginMarketService(plugins, new FinishDuringRead());
    try {
      const catalog = await market.catalog(false, env);
      const demo = catalog.plugins.find((plugin) => plugin.id === "@regenic/connector-demo");
      assert.equal(demo.version, "0.1.0");
      assert.equal(catalog.refreshing, true);
      assert.equal(catalog.freshness, "seed");
    } finally {
      release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("waits for an explicit refresh already in progress before an install settles", async () => {
    const root = tempMarket(savedPlugin("@regenic/connector-demo"));
    const service = new ConnectorMarketService();
    const env = { REGENIC_REPO_ROOT: root };
    let release = () => {};
    try {
      await service.getMarket(true, env, async () => jsonResponse(demoPackument("1.0.0")));
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const refreshFetch = async () => {
        calls += 1;
        await gate;
        return jsonResponse(demoPackument("2.0.0"));
      };
      const refreshing = service.getMarket(true, env, refreshFetch);
      const settled = service.settleOfficial(env, refreshFetch);
      const tooSoon = await Promise.race([
        settled.then(() => "done", () => "done"),
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 40)),
      ]);
      assert.equal(tooSoon, "waiting");
      release();
      await refreshing;
      await settled;
      const market = await service.getMarket(false, env, refreshFetch);
      assert.equal(market.connectors[0].versions[0].version, "2.0.0");
      assert.equal(calls, 1);
    } finally {
      release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores a snapshot built from an older seed", async () => {
    const root = tempMarket(savedPlugin("@regenic/connector-demo"));
    const pluginDir = path.join(root, "plugins");
    mkdirSync(pluginDir);
    const file = path.join(pluginDir, "official-market-cache.json");
    const stale = savedPlugin("@regenic/connector-demo");
    stale.plugins[0].versions[0].version = "8.0.0";
    writeFileSync(file, JSON.stringify({
      format: 1,
      allowlist_sha256: "old-allowlist",
      seed_sha256: "old-seed",
      stale_ids: [],
      document: stale,
    }));
    const service = new ConnectorMarketService();
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const env = { REGENIC_REPO_ROOT: root, REGENIC_PLUGIN_DIR: pluginDir };
    const fetchImpl = async () => {
      await gate;
      return jsonResponse(demoPackument("9.9.9"));
    };
    const settled = service.getMarket(false, env, fetchImpl, true);
    try {
      const market = await service.getMarket(false, env, fetchImpl);
      assert.equal(market.freshness, "seed");
      assert.equal(market.connectors[0].versions[0].version, "0.1.0");
      assert.equal(existsSync(file), true);
      release();
      await settled;
    } finally {
      release();
      await settled.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops a snapshot that is not a catalog and shows the seed", async () => {
    const root = tempMarket(savedPlugin("@regenic/connector-demo"));
    const pluginDir = path.join(root, "plugins");
    mkdirSync(pluginDir);
    const file = path.join(pluginDir, "official-market-cache.json");
    writeFileSync(file, JSON.stringify({
      format: 1,
      allowlist_sha256: "abc",
      seed_sha256: "def",
      document: { format: 2, plugins: [{}] },
    }));
    const service = new ConnectorMarketService();
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const env = { REGENIC_REPO_ROOT: root, REGENIC_PLUGIN_DIR: pluginDir };
    const fetchImpl = async () => {
      await gate;
      return jsonResponse(demoPackument("9.9.9"));
    };
    const settled = service.getMarket(false, env, fetchImpl, true);
    try {
      const market = await service.getMarket(false, env, fetchImpl);
      assert.equal(market.freshness, "seed");
      assert.equal(market.connectors[0].versions[0].version, "0.1.0");
      assert.equal(existsSync(file), false);
      release();
      await settled;
    } finally {
      release();
      await settled.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not save a snapshot that only reproduces the seed", async () => {
    const root = tempMarket(savedPlugin("@regenic/connector-demo"));
    const pluginDir = path.join(root, "plugins");
    mkdirSync(pluginDir);
    const service = new ConnectorMarketService();
    const env = { REGENIC_REPO_ROOT: root, REGENIC_PLUGIN_DIR: pluginDir };
    try {
      const market = await service.getMarket(true, env, async () => {
        throw new Error("npm unavailable");
      });
      assert.equal(market.freshness, "seed");
      assert.equal(existsSync(path.join(pluginDir, "official-market-cache.json")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a settled connector-market read waiting for npm", async () => {
    const root = tempMarket(savedPlugin("@regenic/connector-demo"));
    const service = new ConnectorMarketService();
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const env = { REGENIC_REPO_ROOT: root };
    const pending = service.getMarket(false, env, async () => {
      await gate;
      return jsonResponse(demoPackument("9.9.9"));
    }, true);
    try {
      const tooSoon = await Promise.race([
        pending.then(() => "done"),
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 40)),
      ]);
      assert.equal(tooSoon, "waiting");
      release();
      const market = await pending;
      assert.equal(market.connectors[0].versions[0].version, "9.9.9");
      assert.equal(market.freshness, "live");
    } finally {
      release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the last npm result when a later refresh fails", async () => {
    const root = tempMarket(index());
    const service = new ConnectorMarketService();
    const env = { REGENIC_REPO_ROOT: root };
    try {
      await service.getMarket(true, env, async () => jsonResponse(demoPackument("4.5.6")));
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
