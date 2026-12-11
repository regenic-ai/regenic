const assert = require("node:assert/strict");
const { mkdtemp, mkdir, readFile, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const {
  DIVERGENCE_NOTICE,
  PluginSystem,
  autoUpdateDecision,
  manualUpdate,
  noteLocalDivergence,
  permissionEnforcementLabel,
  recordInstalledRelease,
} = require("../dist/index.js");

async function open(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "regenic-legacy-"));
  const pluginDir = join(root, "plugins");
  const dataRoot = join(root, "data");
  await mkdir(pluginDir);
  await mkdir(dataRoot);
  const loaded = [];
  const system = new PluginSystem({
    pluginDir,
    dataRoot,
    databasePath: join(root, "versions.sqlite"),
    installations: options.installations,
    load(id, directory) {
      loaded.push({ id, directory });
    },
  });
  return { root, pluginDir, dataRoot, system, loaded };
}

async function packageAt(directory, name, version, extra = {}) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({
    name,
    version,
    main: "index.js",
    ...extra,
  }));
  await writeFile(join(directory, "index.js"), "module.exports = {}\n");
  return directory;
}

describe("legacy plugin layout", () => {
  it("M1-1.02 旧 ID bioby.insights 首次启动", async () => {
    const { dataRoot, system } = await open();
    const oldPath = join(dataRoot, "extensions", "bioby.insights");
    await mkdir(oldPath, { recursive: true });
    await writeFile(join(oldPath, "marker.txt"), "kept");
    await system.start();
    assert.equal(await readFile(join(oldPath, "marker.txt"), "utf8"), "kept");
    await assert.rejects(readFile(join(dataRoot, "extensions", "@bioby__regenic-insights", "marker.txt"), "utf8"));
    await assert.rejects(readFile(join(dataRoot, "extensions", "@regenicapi__regenic-insights", "marker.txt"), "utf8"));
    await system.close();
    const again = new PluginSystem({
      pluginDir: join(dataRoot, "..", "plugins"),
      dataRoot,
      databasePath: join(dataRoot, "..", "versions.sqlite"),
    });
    await again.start();
    assert.equal(await readFile(join(oldPath, "marker.txt"), "utf8"), "kept");
    await again.close();
  });

  it("M1-1.03 现有 market-{哈希} 目录里直接放着 package.json", async () => {
    const { pluginDir, system, loaded } = await open();
    const market = join(pluginDir, "market-0123456789abcdef01234567");
    await packageAt(market, "@acme/legacy", "1.0.0", { engines: { regenic: "1.0" } });
    await system.start();
    const versionDir = join(pluginDir, "@acme__legacy", "1.0.0");
    assert.equal(await readFile(join(versionDir, "package.json"), "utf8").then((text) => JSON.parse(text).version), "1.0.0");
    const current = JSON.parse(await readFile(join(pluginDir, "@acme__legacy", "current.json"), "utf8"));
    assert.equal(current.version, "1.0.0");
    await assert.rejects(readFile(join(market, "package.json"), "utf8"));
    assert.equal(loaded.some((item) => item.directory === versionDir), true);
    await system.close();
  });

  it("M1-1.04 两个插件注册同一个 connector_type", async () => {
    const { root, system, loaded } = await open();
    const early = await packageAt(join(root, "early"), "@acme/early", "1.0.0", {
      regenic: { kind: "connector", contributes: { drivers: ["crm"] } },
    });
    const late = await packageAt(join(root, "late"), "@acme/late", "1.0.0", {
      regenic: { kind: "connector", contributes: { drivers: ["crm"] } },
    });
    await system.installFromDirectory(early, "link");
    await system.installFromDirectory(late, "link");
    await system.start();
    const state = await system.list();
    assert.equal(state["@acme/early"].enabled, true);
    assert.equal(state["@acme/late"].enabled, false);
    assert.match(state["@acme/late"].status, /类型 crm 已由 @acme\/early 注册/);
    assert.deepEqual(loaded.map((item) => item.id), ["@acme/early"]);
    await system.close();
  });

  it("M1-1.07 新版本去掉了一个仍有实例的类型", async () => {
    const { root, pluginDir, system } = await open({ installations: () => 1 });
    const current = await packageAt(join(root, "v1"), "@acme/demo", "1.0.0", {
      regenic: { kind: "connector", contributes: { drivers: ["crm"] } },
    });
    const next = await packageAt(join(root, "v2"), "@acme/demo", "1.1.0", {
      regenic: { kind: "connector", contributes: { drivers: [] } },
    });
    await system.installFromDirectory(current, "copy");
    await assert.rejects(system.installFromDirectory(next, "copy"), /仍有实例的类型/);
    const state = await system.list();
    assert.equal(state["@acme/demo"].version, "1.0.0");
    await assert.rejects(readFile(join(pluginDir, "@acme__demo", "1.1.0", "package.json"), "utf8"));
    await system.close();
  });

  it("M1-1.08 legacy-market-pending 中的待生效更新", async () => {
    const { pluginDir, system, loaded } = await open();
    const market = join(pluginDir, "market-aaaaaaaaaaaaaaaaaaaaaaaa");
    await packageAt(market, "@acme/legacy", "1.0.0", { regenic: { kind: "connector" } });
    await packageAt(join(market, "staged"), "@acme/legacy", "1.1.0", { regenic: { kind: "connector" } });
    await writeFile(join(market, ".regenic-legacy.json"), JSON.stringify({ status: "update_pending", to_version: "1.1.0" }));
    await system.start();
    const state = await system.list();
    assert.equal(state["@acme/legacy"].version, "1.0.0");
    assert.equal(state["@acme/legacy"].pending.to, "1.1.0");
    const current = JSON.parse(await readFile(join(pluginDir, "@acme__legacy", "current.json"), "utf8"));
    assert.equal(current.version, "1.0.0");
    assert.equal(loaded.some((item) => item.directory.endsWith("1.1.0")), false);
    assert.equal(await readFile(join(pluginDir, "@acme__legacy", "1.1.0", "package.json"), "utf8").then((text) => JSON.parse(text).version), "1.1.0");
    await system.close();
  });

  it("M1-1.09 旧市场留下了未完成的事务文件", async () => {
    const { pluginDir, system } = await open();
    const stage = join(pluginDir, ".regenic-market-stage-abc");
    await packageAt(stage, "@acme/legacy", "1.1.0", { regenic: { kind: "connector" } });
    await writeFile(join(pluginDir, ".regenic-market-transaction-abc.json"), JSON.stringify({ to_version: "1.1.0" }));
    await system.start();
    const names = await readdirSafe(pluginDir);
    assert.equal(names.some((name) => name.startsWith(".regenic-market-transaction-")), false);
    assert.equal(names.some((name) => name.startsWith(".regenic-market-stage-")), false);
    const state = await system.list();
    assert.equal(state["@acme/legacy"].version, "1.1.0");
    assert.equal(state["@acme/legacy"].pending, undefined);
    await system.close();
  });

  it("M1-1.10 legacy-market-pending 中的待生效回滚", async () => {
    const { pluginDir, system } = await open();
    const market = join(pluginDir, "market-bbbbbbbbbbbbbbbbbbbbbbbb");
    await packageAt(market, "@acme/legacy", "1.1.0", { regenic: { kind: "connector" } });
    await packageAt(join(market, "staged"), "@acme/legacy", "0.9.0", { regenic: { kind: "connector" } });
    await writeFile(join(market, ".regenic-legacy.json"), JSON.stringify({ status: "rollback_pending", to_version: "0.9.0" }));
    await system.start();
    const state = await system.list();
    assert.equal(state["@acme/legacy"].version, "1.1.0");
    assert.equal(state["@acme/legacy"].pending.to, "0.9.0");
    const current = JSON.parse(await readFile(join(pluginDir, "@acme__legacy", "current.json"), "utf8"));
    assert.equal(current.version, "1.1.0");
    await system.close();
  });

  it("M1-1.11 legacy-market-pending 中的待卸载", async () => {
    const { pluginDir, dataRoot, system } = await open();
    const market = join(pluginDir, "market-cccccccccccccccccccccccc");
    await packageAt(market, "@acme/legacy", "1.0.0", { regenic: { kind: "connector" } });
    await writeFile(join(market, ".regenic-legacy.json"), JSON.stringify({ status: "uninstall_pending" }));
    const dataDir = join(dataRoot, "@acme__legacy");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "keep.txt"), "data");
    await system.start();
    assert.equal((await system.list())["@acme/legacy"].pending.action, "uninstall");
    assert.equal(await readFile(join(pluginDir, "@acme__legacy", "1.0.0", "package.json"), "utf8").then((text) => JSON.parse(text).name), "@acme/legacy");
    await system.close();
    const again = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(dataRoot, "..", "versions.sqlite"),
    });
    await again.start();
    await assert.rejects(readFile(join(pluginDir, "@acme__legacy", "1.0.0", "package.json"), "utf8"));
    assert.equal(await readFile(join(dataDir, "keep.txt"), "utf8"), "data");
    assert.equal((await again.list())["@acme/legacy"].status, "已卸载但保留数据");
    await again.close();
  });

  it("M1-1.12 旧迁移进行到一半时进程退出，再次启动", async () => {
    const { pluginDir, system } = await open();
    const versionDir = join(pluginDir, "@acme__legacy", "1.0.0");
    await packageAt(versionDir, "@acme/legacy", "1.0.0", { regenic: { kind: "connector" } });
    const market = join(pluginDir, "market-dddddddddddddddddddddddd");
    await packageAt(market, "@acme/legacy", "1.0.0", { regenic: { kind: "connector" } });
    await packageAt(join(pluginDir, ".regenic-market-stage-left"), "@acme/other", "9.9.9");
    await system.start();
    await expectSingleLayout(pluginDir);
    await system.close();
    const again = new PluginSystem({
      pluginDir,
      dataRoot: join(pluginDir, "..", "data"),
      databasePath: join(pluginDir, "..", "versions.sqlite"),
    });
    await again.start();
    await expectSingleLayout(pluginDir);
    await again.close();
  });

  it("M3-2.01 「本机记录」下从市场安装", () => {
    const next = recordInstalledRelease({ format: 1, mode: "record", plugins: {}, lock: {} }, {
      id: "@acme/demo",
      version: "1.2.0",
      integrity: "sha512-abc",
      registry: "https://registry.npmjs.org/",
    });
    assert.deepEqual(next.plugins["@acme/demo"], { version: "1.2.0", enabled: true });
    assert.deepEqual(next.lock["@acme/demo"], {
      version: "1.2.0",
      registry: "https://registry.npmjs.org/",
      integrity: "sha512-abc",
      deps_integrity: null,
    });
  });

  it("M3-2.07 「以清单为准」下在界面里安装另一个插件", () => {
    const local = noteLocalDivergence({
      mode: "authoritative",
      source: { type: "file", path: "/shared/regenic-plugins.json" },
      plugins: { "@acme/demo": "1.0.0" },
    });
    assert.equal(local.diverged, true);
    assert.equal(local.mode, "authoritative");
    assert.equal(local.source.path, "/shared/regenic-plugins.json");
    assert.equal(DIVERGENCE_NOTICE, "本机与清单来源不一致，请同步回清单来源");
  });

  it("M3-2.08 自动更新候选的 rollback 为 blocked，或 data_version 与当前不同", () => {
    const current = { version: "1.0.0", data_version: 1, permissions: [], kind: "connector" };
    const blocked = autoUpdateDecision(current, { version: "1.1.0", rollback: "blocked" }, { policy: "all" });
    const migrated = autoUpdateDecision(current, { version: "1.1.0", data_version: 2 }, { policy: "all" });
    assert.equal(blocked.install, false);
    assert.equal(migrated.install, false);
  });

  it("M3-2.17 手动更新到多了权限的版本", () => {
    const result = manualUpdate(
      { version: "1.0.0", permissions: [] },
      { version: "1.1.0", permissions: ["secrets"] },
      false,
    );
    assert.equal(result.version, "1.0.0");
    assert.deepEqual(result.added, ["读取账号凭据"]);
  });

  it("M1-8.03 同一插件声明了 filesystem", () => {
    assert.equal(permissionEnforcementLabel("filesystem"), "声明，未强制");
  });
});

async function readdirSafe(directory) {
  const { readdir } = require("node:fs/promises");
  return readdir(directory);
}

async function expectSingleLayout(pluginDir) {
  const names = await readdirSafe(pluginDir);
  assert.equal(names.filter((name) => name.startsWith("market-")).length, 0);
  assert.equal(names.filter((name) => name.startsWith(".regenic-market-stage-")).length, 0);
  const versions = await readdirSafe(join(pluginDir, "@acme__legacy"));
  assert.deepEqual(versions.filter((name) => name !== "current" && name !== "current.json"), ["1.0.0"]);
  await rm(join(pluginDir, "journal"), { recursive: true, force: true }).catch(() => undefined);
}
