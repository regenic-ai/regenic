const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { mkdtemp, mkdir, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const {
  NO_CHANGELOG,
  findCatalogPlugin,
  mergeCatalogs,
  parseCatalog,
  parseSearchText,
  searchCatalog,
} = require("../dist/index.js");

const fixture = (name) => JSON.parse(readFileSync(join(__dirname, "fixtures", name), "utf8"));
const BUILD = join(__dirname, "..", "bin", "build-market.cjs");

const official = { id: "official", label: "Regenic 官方", rank: "official" };
const acme = { id: "acme", label: "Acme 私有源", rank: "user" };

async function pluginPackage(root, version, changelog) {
  const dir = join(root, "dingtalk");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: "@regenic/dingtalk-connector",
    version,
    description: "钉钉连接器",
    regenic: { plugin: true, kind: "connector", contributes: { drivers: ["dingtalkChatDriver"] } },
  }));
  if (changelog !== null) {
    await writeFile(join(dir, "CHANGELOG.md"), changelog);
  }
  await writeFile(join(root, "market.config.json"), JSON.stringify({
    title: "Regenic Marketplace",
    plugins: [{ dir: "dingtalk", name: "钉钉", publisher: { id: "regenic", name: "Regenic", official: true } }],
  }));
  return join(root, "market.config.json");
}

const CHANGELOG = [
  "# Changelog",
  "",
  "## [0.2.0] - 2026-12-09",
  "",
  "### 新增",
  "- 支持发送图片和文件",
  "",
  "### 修复",
  "- 同一张图片不再重复显示",
  "",
  "## [0.1.0] - 2026-11-01",
  "",
  "首个版本。",
  "",
].join("\n");

describe("plugin market catalog", () => {
  it("M2-1.01 用名称片段搜索 catalog-v2.json", () => {
    const catalog = parseCatalog(fixture("catalog-v2.json"), official);
    const page = searchCatalog(catalog.plugins, parseSearchText("钉"));
    assert.deepEqual(page.items.map((item) => item.id), ["@regenic/dingtalk-connector"]);
    assert.equal(page.items[0].summaries.zh, "同步并回复钉钉聊天。");
    assert.deepEqual(page.items[0].capabilities.zh, ["同步聊天", "发送回复"]);
    assert.equal(page.items[0].data_use.zh, "会使用你授权的钉钉聊天。");
    assert.equal(page.items[0].purpose, "chat");
    assert.equal(page.items[0].connection_mode, "any");
    assert.equal(page.items[0].versions[1].summaries.zh, "首个版本。");
    assert.equal(searchCatalog(catalog.plugins, parseSearchText("发送回复")).items[0].id, "@regenic/dingtalk-connector");
    assert.equal(page.total, 1);
    assert.equal(searchCatalog(catalog.plugins, parseSearchText("CRM 同步")).items[0].id, "@acme/crm-sync");
  });

  it("M2-1.02 /kind:connector、/category:crm、/source:acme", () => {
    const plugins = mergeCatalogs([
      parseCatalog(fixture("catalog-v2.json"), acme),
      parseCatalog(fixture("catalog-v1.json"), official),
    ]);
    const connectors = searchCatalog(plugins, parseSearchText("/kind:connector")).items;
    assert.ok(connectors.length > 0);
    assert.ok(connectors.every((item) => item.kind === "connector"));
    assert.ok(!connectors.some((item) => item.id === "@acme/insights"));
    assert.deepEqual(searchCatalog(plugins, parseSearchText("/category:crm")).items.map((item) => item.id), ["@acme/crm-sync"]);
    const fromAcme = searchCatalog(plugins, parseSearchText("/source:acme")).items;
    assert.ok(fromAcme.length === 3 && fromAcme.every((item) => item.source.id === "acme"));
    const combined = searchCatalog(plugins, parseSearchText("/kind:connector /source:official")).items;
    assert.deepEqual(combined.map((item) => item.id), ["@regenic/connector-github-copilot"]);
  });

  it("M2-1.03 读入 catalog-v1.json", () => {
    const catalog = parseCatalog(fixture("catalog-v1.json"), official);
    const [plugin] = catalog.plugins;
    assert.equal(plugin.id, "@regenic/connector-github-copilot");
    assert.equal(plugin.kind, "connector");
    assert.equal(plugin.versions[0].registry, "npm");
    assert.equal(plugin.versions[0].changelog_md, NO_CHANGELOG);
    assert.deepEqual(plugin.versions[0].contributes.drivers, ["githubCopilotSessionDriver"]);
    assert.deepEqual(searchCatalog(catalog.plugins, parseSearchText("copilot")).items.map((item) => item.id), [plugin.id]);
  });

  it("M2-1.04 锁定源、用户源、官方源有同一个插件 ID", () => {
    const entry = (label) => ({
      format: 2,
      plugins: [{ id: "@acme/same", name: label, versions: [{ version: "1.0.0", changelog_md: label }] }],
    });
    const plugins = mergeCatalogs([
      parseCatalog(entry("official"), official),
      parseCatalog(entry("user"), acme),
      parseCatalog(entry("locked"), { id: "corp", label: "公司锁定源", rank: "locked" }),
    ]);
    const hits = searchCatalog(plugins, parseSearchText("@acme/same")).items;
    assert.equal(hits.length, 1);
    assert.equal(hits[0].source.id, "corp");
    assert.equal(hits[0].name, "locked");
  });

  it("M2-5.01 CHANGELOG.md 含该版本", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-market-"));
    const config = await pluginPackage(root, "0.2.0", CHANGELOG);
    const out = join(root, "plugins.json");
    const run = spawnSync(process.execPath, [BUILD, config, out], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const market = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(market.format, 2);
    assert.equal(
      market.plugins[0].versions[0].changelog_md,
      "### 新增\n- 支持发送图片和文件\n\n### 修复\n- 同一张图片不再重复显示",
    );
  });

  it("M2-5.02 缺少该版本小节", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-market-"));
    const config = await pluginPackage(root, "0.3.0", CHANGELOG);
    const out = join(root, "plugins.json");
    const run = spawnSync(process.execPath, [BUILD, config, out], { encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /0\.3\.0/);
    assert.equal(existsSync(out), false);
  });

  it("M2-6.03 官方数据源里 official: true", () => {
    const plugin = parseCatalog(fixture("catalog-v2.json"), official).plugins.find((item) => item.id === "@regenic/dingtalk-connector");
    assert.equal(plugin.publisher.official, true);
  });

  it("format 1 entries carry the official publisher only from the official source", () => {
    const index = fixture("catalog-v1.json");
    index.connectors[0].publisher = { id: "regenic", name: "Regenic", official: true };
    const fromOfficial = parseCatalog(index, official).plugins[0];
    assert.deepEqual(fromOfficial.publisher, { id: "regenic", name: "Regenic", official: true });
    assert.equal(parseCatalog(index, acme).plugins[0].publisher.official, false);
  });

  it("renamed packages collapse onto the current id via legacy_ids", () => {
    const previous = parseCatalog({
      format: 2,
      plugins: [{
        id: "@regenicapi/feishu-connector",
        name: "Feishu",
        versions: [{ version: "0.1.0", changelog_md: "old" }],
      }],
    }, official);
    const next = parseCatalog({
      format: 2,
      plugins: [{
        id: "@regenic/feishu-connector",
        name: "Feishu",
        legacy_ids: ["@regenicapi/feishu-connector"],
        versions: [{ version: "0.2.0", changelog_md: "moved" }],
      }],
    }, { id: "locked", label: "锁定", rank: "locked" });
    const plugins = mergeCatalogs([previous, next]);
    assert.equal(plugins.length, 1);
    assert.equal(plugins[0].id, "@regenic/feishu-connector");
    assert.deepEqual(plugins[0].legacy_ids, ["@regenicapi/feishu-connector"]);
    assert.equal(searchCatalog(plugins, parseSearchText("@regenicapi/feishu-connector")).items[0].id, "@regenic/feishu-connector");
    assert.equal(findCatalogPlugin(plugins, "@regenicapi/feishu-connector").id, "@regenic/feishu-connector");
  });

  it("a later catalog row that lists the previous id as legacy becomes the current id", () => {
    const catalog = parseCatalog({
      format: 2,
      plugins: [
        {
          id: "@regenicapi/feishu-connector",
          name: "Feishu old",
          versions: [{ version: "0.1.0" }],
        },
        {
          id: "@regenic/feishu-connector",
          name: "Feishu",
          legacyIds: ["@regenicapi/feishu-connector"],
          versions: [{ version: "0.2.0" }],
        },
      ],
    }, official);
    assert.equal(catalog.plugins.length, 1);
    assert.equal(catalog.plugins[0].id, "@regenic/feishu-connector");
    assert.deepEqual(catalog.plugins[0].legacy_ids, ["@regenicapi/feishu-connector"]);
    assert.equal(catalog.plugins[0].versions[0].version, "0.2.0");
  });

  it("M2-6.04 私有数据源里写了 official: true", () => {
    const plugin = parseCatalog(fixture("catalog-v2.json"), acme).plugins.find((item) => item.id === "@regenic/dingtalk-connector");
    assert.equal(plugin.publisher.official, false);
    const locked = parseCatalog(fixture("catalog-v2.json"), { id: "corp", label: "公司", rank: "locked" });
    assert.equal(locked.plugins[0].publisher.official, false);
  });
});
