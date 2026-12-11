const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { mkdtemp, mkdir, readFile, writeFile, utimes } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const {
  LockHeldError,
  PluginError,
  PluginSystem,
  acquireLock,
  appPluginInstallError,
  authorizePluginWrite,
  cliCredential,
  deploymentMode,
  exportPluginManifest,
  isLoopbackAddress,
  kernelRestartRequired,
  installRestartRequired,
  lockKey,
  managedAppDirectoriesSync,
  managedLoadPathsSync,
  pluginAccessError,
  pluginScheduleAllowed,
  pluginWriteIsRemote,
  runRequirements,
} = require("../dist/index.js");

async function tree(root, name, version, regenic = {}, extra = {}) {
  const dir = join(root, `${name.replace("/", "__")}-${version}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name,
    version,
    main: "index.js",
    ...extra.package,
    regenic: {
      manifest_version: 2,
      kind: regenic.kind ?? "connector",
      data_version: regenic.data_version ?? 1,
      rollback: regenic.rollback ?? "safe",
      ...regenic,
    },
  }));
  await writeFile(join(dir, "index.js"), `module.exports = { version: ${JSON.stringify(version)} }\n`);
  if (extra.files) {
    for (const [file, contents] of Object.entries(extra.files)) {
      await mkdir(join(dir, file, ".."), { recursive: true });
      await writeFile(join(dir, file), contents);
    }
  }
  return dir;
}

async function open(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "regenic-cases-"));
  const pluginDir = join(root, "plugins");
  const dataRoot = join(root, "data");
  await mkdir(pluginDir);
  await mkdir(dataRoot);
  const system = new PluginSystem({
    pluginDir,
    dataRoot,
    databasePath: join(root, "versions.sqlite"),
    now: options.now,
    stableMs: options.stableMs ?? 60_000,
    load: options.load,
    migrate: options.migrate,
    down: options.down,
    kernelVersion: options.kernelVersion,
    platform: options.platform,
    nodeAbi: options.nodeAbi,
    executor: options.executor,
    registeredChecks: options.registeredChecks,
    installations: options.installations,
    deleteCredentials: options.deleteCredentials,
    loadTimeoutMs: options.loadTimeoutMs,
    deployment: options.deployment,
  });
  return { root, pluginDir, dataRoot, system };
}

describe("plugin cases", () => {
  it("M1-1.01 复制安装一个连接器", async () => {
    const { root, pluginDir, system } = await open();
    try {
      const source = await tree(root, "@acme/demo", "1.0.0");
      const entry = await system.installFromDirectory(source, "copy");
      assert.equal(entry.source.type, "directory");
      assert.equal(entry.source.mode, "copy");
      assert.match(entry.integrity ?? "", /^sha512-/);
      const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8"));
      const stored = state.plugins["@acme/demo"];
      assert.equal(stored.source.type, "directory");
      assert.equal(stored.source.mode, "copy");
      assert.match(stored.integrity, /^sha512-/);
    } finally {
      system.close();
    }
  });

  it("M1-2.02 改原目录后重新加载", async () => {
    const seen = [];
    const { root, system } = await open({
      async load(_id, directory) {
        seen.push(JSON.parse(await readFile(join(directory, "package.json"), "utf8")).version);
      },
    });
    const source = await tree(root, "@acme/app", "1.0.0", { kind: "app" });
    await system.installFromDirectory(source, "link");
    const pkgPath = join(source, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    pkg.version = "1.1.0";
    await writeFile(pkgPath, JSON.stringify(pkg));
    await utimes(pkgPath, new Date(), new Date());
    await system.reload("@acme/app");
    assert.deepEqual(seen, ["1.1.0"]);
    system.close();
  });

  it("应用插件的安装和启用不需要重启内核", () => {
    assert.equal(kernelRestartRequired({ kind: "app" }), false);
    assert.equal(kernelRestartRequired({ kind: "theme" }), false);
    assert.equal(kernelRestartRequired({ kind: "app", pending: { restart: "none" } }), false);
    assert.equal(kernelRestartRequired({ kind: "app", pending: { restart: "restart_kernel" } }), true);
    assert.equal(kernelRestartRequired({ kind: "connector" }), true);
    assert.equal(kernelRestartRequired({ kind: "connector", pending: { restart: "refresh_window" } }), false);
    assert.equal(kernelRestartRequired(null), true);
    assert.equal(installRestartRequired({ kind: "connector" }, { status: "loaded", connector_types: ["demo"] }), false);
    assert.equal(installRestartRequired({
      kind: "connector",
      pending: { to: "1.1.0", restart: "restart_kernel" },
    }, { status: "loaded", connector_types: ["demo"] }), true);
    assert.equal(installRestartRequired({ kind: "connector" }, { status: "failed", connector_types: [] }), true);
    assert.equal(installRestartRequired({ kind: "app" }), false);
  });

  it("App Host 只拿到启用的应用插件目录", async () => {
    const { root, pluginDir, system } = await open();
    try {
      const linked = await tree(root, "@acme/app", "1.0.0", { kind: "app" });
      await system.installFromDirectory(linked, "link");
      await system.installFromDirectory(await tree(root, "@acme/stats", "1.0.0", { kind: "app" }), "copy");
      await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
      assert.deepEqual(managedAppDirectoriesSync(pluginDir), [
        { id: "@acme/app", directory: linked, dataId: "@acme/app" },
        { id: "@acme/stats", directory: join(pluginDir, "@acme__stats", "1.0.0"), dataId: "@acme/stats" },
      ]);
      await system.setEnabled("@acme/app", false);
      assert.deepEqual(managedAppDirectoriesSync(pluginDir).map((item) => item.id), ["@acme/stats"]);
    } finally {
      system.close();
    }
  });

  it("M1-2.03 复制安装后改原目录", async () => {
    const { root, pluginDir, system } = await open();
    const source = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(source, "copy");
    await writeFile(join(source, "index.js"), "module.exports = { version: 'changed' }\n");
    const copied = await readFile(join(pluginDir, "@acme__demo", "1.0.0", "index.js"), "utf8");
    assert.match(copied, /1\.0\.0/);
    system.close();
  });

  it("M1-2.04 bundle-dir", async () => {
    const { root, system } = await open();
    const bundle = join(root, "bundle");
    await mkdir(join(bundle, "a"), { recursive: true });
    await mkdir(join(bundle, "b"), { recursive: true });
    await writeFile(join(bundle, "package.json"), JSON.stringify({
      name: "@acme/bundle",
      version: "1.0.0",
      regenic: { kind: "bundle", contributes: { plugins: ["./a", "./b"] } },
    }));
    await writeFile(join(bundle, "a", "package.json"), JSON.stringify({
      name: "@acme/a", version: "1.0.0", regenic: { kind: "connector", data_version: 1 },
    }));
    await writeFile(join(bundle, "a", "index.js"), "module.exports = {}\n");
    await writeFile(join(bundle, "b", "package.json"), JSON.stringify({
      name: "@acme/b", version: "1.0.0", regenic: { kind: "connector", data_version: 1 },
    }));
    await writeFile(join(bundle, "b", "index.js"), "module.exports = {}\n");
    const preview = await system.previewDirectory(bundle);
    assert.deepEqual(preview.map((item) => item.id).sort(), ["@acme/a", "@acme/b"]);
    await system.installSelected(bundle, "copy", ["@acme/a"]);
    const listed = await system.list();
    assert.equal(listed["@acme/a"].version, "1.0.0");
    assert.equal(listed["@acme/b"], undefined);
    system.close();
  });

  it("M1-2.05 开发模式打开的应用插件", async () => {
    let loads = 0;
    const { root, system } = await open({ load() { loads += 1; } });
    const source = await tree(root, "@acme/app", "1.0.0", { kind: "app" });
    await system.installFromDirectory(source, "link");
    await system.setDevMode("@acme/app", true);
    await writeFile(join(source, "index.js"), "module.exports = { version: '1.0.1' }\n");
    await utimes(join(source, "index.js"), new Date(), new Date());
    await system.reload("@acme/app");
    assert.equal(loads, 1);
    assert.equal(system.isKernelAlive(), true);
    system.close();
  });

  it("M1-2.06 开发模式打开的连接器", async () => {
    let loads = 0;
    const { root, system } = await open({ load() { loads += 1; } });
    const source = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(source, "link");
    await system.setDevMode("@acme/demo", true);
    await writeFile(join(source, "index.js"), "module.exports = { version: 'next' }\n");
    await utimes(join(source, "index.js"), new Date(), new Date());
    await system.reload("@acme/demo");
    assert.equal(loads, 0);
    assert.equal((await system.list())["@acme/demo"].status, "需要重启内核");
    system.close();
  });

  it("M1-2.07 环境变量加载的插件", async () => {
    const { root, system } = await open();
    const envDir = await tree(root, "@acme/demo", "9.0.0");
    const userDir = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(userDir, "copy");
    await system.recordEnvPlugin(envDir);
    assert.deepEqual(await system.loadPaths(), [envDir]);
    await assert.rejects(system.uninstall("@acme/demo", false), (error) => error.code === "env_plugin");
    system.close();
  });

  it("M1-3.02 卸载仍有连接实例的连接器", async () => {
    const { root, pluginDir, system } = await open({ installations: () => 1 });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await assert.rejects(system.uninstall("@acme/demo", false), (error) => error.code === "instances_remain");
    assert.equal((await system.list())["@acme/demo"].version, "1.0.0");
    assert.match(await readFile(join(pluginDir, "@acme__demo", "1.0.0", "index.js"), "utf8"), /module/);
    system.close();
  });

  it("M1-3.03 回滚到上一版本", async () => {
    const { root, pluginDir, system } = await open();
    await system.start();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.noteStable();
    await system.abandon();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    await system.start();
    await system.tick(Date.now() + 120_000);
    await system.rollback("@acme/demo");
    const current = JSON.parse(await readFile(join(pluginDir, "@acme__demo", "current.json"), "utf8"));
    assert.equal(current.version, "1.0.0");
    assert.match(await readFile(join(pluginDir, "@acme__demo", "1.1.0", "index.js"), "utf8"), /1\.1\.0/);
    system.close();
  });

  it("M1-3.04 只监听回环地址、未设置 REGENIC_KERNEL_MODE", () => {
    assert.equal(deploymentMode({}, "127.0.0.1"), "local");
    assert.equal(authorizePluginWrite("local", "personal", false), true);
  });

  it("M1-3.05 监听非回环地址，或 REGENIC_KERNEL_MODE=server", () => {
    assert.equal(deploymentMode({ REGENIC_KERNEL_MODE: "server" }, "127.0.0.1"), "server");
    assert.equal(authorizePluginWrite("server", "personal", false), false);
    assert.equal(authorizePluginWrite("server", "cli", false), true);
  });

  it("M1-3.06 REGENIC_KERNEL_MODE=local 但监听非回环地址", () => {
    assert.throws(() => deploymentMode({ REGENIC_KERNEL_MODE: "local" }, "0.0.0.0"), /non-loopback/);
  });

  it("M1-3.07 .cli-token 从非回环地址发来", () => {
    const token = "ab".repeat(32);
    assert.equal(authorizePluginWrite("server", "cli", true), false);
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackAddress("::1"), true);
    assert.equal(isLoopbackAddress("10.1.2.3"), false);
    assert.equal(isLoopbackAddress(undefined), false);
    assert.equal(cliCredential("", token), "personal");
    assert.equal(cliCredential("x", token), "none");
    assert.equal(cliCredential(token, null), "none");
    assert.equal(cliCredential(token, token), "cli");
    assert.equal(pluginWriteIsRemote("127.0.0.1", {}), false);
    assert.equal(pluginWriteIsRemote("127.0.0.1", { "x-forwarded-for": "10.1.2.3" }), true);
    assert.equal(pluginWriteIsRemote("10.1.2.3", {}), true);
    assert.equal(authorizePluginWrite("server", cliCredential("x", token), pluginWriteIsRemote("127.0.0.1", {})), false);
    assert.equal(authorizePluginWrite("server", cliCredential(token, token), pluginWriteIsRemote("127.0.0.1", {})), true);
    assert.equal(authorizePluginWrite("server", cliCredential(token, token), pluginWriteIsRemote("10.1.2.3", {})), false);
  });

  it("M1-3.08 内核退出", async () => {
    const { system } = await open();
    await system.start();
    assert.ok(await system.cliToken());
    await system.requestStop("ready");
    assert.equal(await system.cliToken(), null);
    system.close();
  });

  it("M1-3.11a 启用和停用等待提交锁", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    const held = await acquireLock(lockKey(pluginDir, "commit"), "commit");
    const pending = system.setEnabled("@acme/demo", false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal((await system.list())["@acme/demo"].enabled, true);
    await held.release();
    await pending;
    assert.equal((await system.list())["@acme/demo"].enabled, false);
    system.close();
  });

  it("M1-3.11 持有提交锁的进程已经不存在", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-commit-"));
    const held = await acquireLock(lockKey(root, "commit"), "commit");
    await held.drop();
    const next = await acquireLock(lockKey(root, "commit"), "commit");
    await next.release();
  });

  it("M1-3.13a 撤销对当前版本的重新安装仍留下可加载的文件", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    const again = await tree(root, "@acme/demo", "1.0.0");
    await writeFile(join(again, "index.js"), "module.exports = { version: 'replaced' };\n");
    await system.installFromDirectory(again, "copy");
    await system.cancel("@acme/demo");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.pending, undefined);
    const restored = await readFile(join(pluginDir, "@acme__demo", "1.0.0", "index.js"), "utf8");
    assert.match(restored, /1\.0\.0/);
    assert.doesNotMatch(restored, /replaced/);
    system.close();
  });

  it("M1-3.13b 撤销把目录链接换成复制的安装后回到原来的目录", async () => {
    const { root, system } = await open();
    const link = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(link, "link");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    assert.equal((await system.list())["@acme/demo"].source.mode, "copy");
    await system.cancel("@acme/demo");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.pending, undefined);
    assert.equal(entry.source.mode, "link");
    assert.equal(entry.source.path, link);
    assert.deepEqual(await system.loadPaths(), [link]);
    system.close();
  });

  it("M1-3.13d 把复制安装换成目录链接后，取消仍加载原来的文件", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    const link = await tree(root, "@acme/demo", "1.1.0");
    await system.installFromDirectory(link, "link");
    assert.equal((await system.list())["@acme/demo"].version, "1.0.0");
    assert.deepEqual(await system.loadPaths(), [join(pluginDir, "@acme__demo", "1.0.0")]);
    assert.deepEqual(managedLoadPathsSync(pluginDir), [join(pluginDir, "@acme__demo", "1.0.0")]);
    await system.cancel("@acme/demo");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.pending, undefined);
    assert.equal(entry.source.mode, "copy");
    assert.deepEqual(await system.loadPaths(), [join(pluginDir, "@acme__demo", "1.0.0")]);
    system.close();
  });

  it("M1-3.13c 回滚尚未生效的目录迁移回到链接目录", async () => {
    const { root, system } = await open();
    const link = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(link, "link");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    await system.rollback("@acme/demo");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.source.mode, "link");
    assert.equal(entry.source.path, link);
    assert.deepEqual(await system.loadPaths(), [link]);
    system.close();
  });

  it("M1-3.13 撤销一个待生效的连接器更新", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    await system.cancel("@acme/demo");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.pending, undefined);
    await assert.rejects(readFile(join(pluginDir, "@acme__demo", "1.1.0", "index.js"), "utf8"));
    assert.deepEqual((await system.restartPlan()).plugins, []);
    system.close();
  });

  it("M1-3.14 对带 pending 的插件再更新到更高版本", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.2.0"), "copy");
    assert.equal((await system.list())["@acme/demo"].pending.to, "1.2.0");
    await assert.rejects(readFile(join(pluginDir, "@acme__demo", "1.1.0", "index.js"), "utf8"));
    system.close();
  });

  it("M1-3.15 对带 pending 的插件卸载", async () => {
    const { root, pluginDir, dataRoot, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    await mkdir(join(dataRoot, "@acme__demo"), { recursive: true });
    await writeFile(join(dataRoot, "@acme__demo", "kept.txt"), "keep");
    await system.uninstall("@acme/demo", false);
    await assert.rejects(readFile(join(pluginDir, "@acme__demo", "1.1.0", "index.js"), "utf8"));
    assert.equal(await readFile(join(dataRoot, "@acme__demo", "kept.txt"), "utf8"), "keep");
    system.close();
  });

  it("从目录链接安装的插件卸载后不保留安装记录", async () => {
    const { root, dataRoot, system } = await open();
    const source = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(source, "link");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "kept.txt"), "keep");
    await system.uninstall("@acme/demo", false);
    assert.equal((await system.list())["@acme/demo"], undefined);
    assert.equal(await readFile(join(dataDir, "kept.txt"), "utf8"), "keep");
    const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    assert.equal(manifest.name, "@acme/demo");
    system.close();
  });

  it("启动时清掉以前留下的目录链接卸载记录", async () => {
    const { pluginDir, system } = await open();
    await writeFile(join(pluginDir, "state.json"), JSON.stringify({
      plugins: {
        "@acme/demo": {
          version: "1.0.0",
          enabled: false,
          kind: "connector",
          source: { type: "directory", path: "/tmp/demo", mode: "link" },
          installed_at: "2026-12-11T00:00:00.000Z",
          data_version: 1,
          uninstalled: true,
          status: "已卸载但保留数据",
        },
        "@acme/kept": {
          version: "1.0.0",
          enabled: false,
          kind: "connector",
          source: { type: "npm", mode: "copy" },
          installed_at: "2026-12-11T00:00:00.000Z",
          data_version: 1,
          uninstalled: true,
        },
      },
    }));
    await system.start("offline");
    const listed = await system.list();
    assert.equal(listed["@acme/demo"], undefined);
    assert.equal(listed["@acme/kept"].uninstalled, true);
    system.close();
  });

  it("M1-3.16 卸载应用插件，默认选项", async () => {
    const { root, dataRoot, system } = await open();
    const source = await tree(root, "@acme/app", "1.0.0", { kind: "app" });
    await system.installFromDirectory(source, "copy");
    const dataDir = join(dataRoot, "@acme__app");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "kept.txt"), "keep");
    await system.uninstall("@acme/app", false);
    assert.equal((await system.list())["@acme/app"].status, "已卸载但保留数据");
    await system.installFromDirectory(source, "copy");
    assert.equal(await readFile(join(dataDir, "kept.txt"), "utf8"), "keep");
    assert.equal((await system.list())["@acme/app"].uninstalled, undefined);
    system.close();
  });

  it("M1-3.17 卸载时选择同时删除数据", async () => {
    const deleted = [];
    const { root, dataRoot, system } = await open({
      deleteCredentials(id) { deleted.push(id); },
    });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(join(dataDir, ".backups"), { recursive: true });
    await writeFile(join(dataDir, "settings.json"), "{}");
    await system.uninstall("@acme/demo", true);
    await assert.rejects(readFile(join(dataDir, "settings.json"), "utf8"));
    assert.deepEqual(deleted, ["@acme/demo"]);
    assert.equal((await system.list())["@acme/demo"], undefined);
    system.close();
  });

  it("M1-3.19 local 形态，请求带 X-Forwarded-For 或 Forwarded", () => {
    const result = pluginAccessError("local", { "x-forwarded-for": "1.2.3.4" }, "127.0.0.1");
    assert.equal(result.status, 403);
    assert.match(result.message, /REGENIC_KERNEL_MODE=server/);
  });

  it("M1-3.20 local 形态，Host 是非回环的主机名", () => {
    const result = pluginAccessError("local", {}, "example.com");
    assert.equal(result.status, 403);
  });

  it("M1-3.22 内核运行期间", async () => {
    const { pluginDir, system } = await open();
    await system.start();
    assert.equal(await readFile(join(pluginDir, ".kernel.lock"), "utf8"), "kernel");
    await assert.rejects(acquireLock(lockKey(pluginDir, "kernel"), "offline"), (error) => error instanceof LockHeldError);
    system.close();
  });

  it("M1-3.23 第二个内核实例用同一个插件目录启动", async () => {
    const { root, pluginDir, dataRoot, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.start();
    const second = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions-2.sqlite"),
    });
    await assert.rejects(second.start(), (error) => error instanceof LockHeldError);
    assert.equal((await system.list())["@acme/demo"].version, "1.0.0");
    second.close();
    system.close();
  });

  it("M1-5.01 连接器首次安装", async () => {
    const loaded = [];
    const { root, system } = await open({ load(id) { loaded.push(id); } });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.start();
    assert.equal((await system.list())["@acme/demo"].pending, undefined);
    assert.deepEqual(loaded, ["@acme/demo"]);
    system.close();
  });

  it("M1-5.02 连接器更新", async () => {
    const loaded = [];
    const { root, pluginDir, system } = await open({
      load(_id, directory) { loaded.push(directory); },
    });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.pending.to, "1.1.0");
    assert.equal(entry.pending.restart, "restart_kernel");
    assert.equal(entry.version, "1.0.0");
    const current = JSON.parse(await readFile(join(pluginDir, "@acme__demo", "current.json"), "utf8"));
    assert.equal(current.version, "1.0.0");
    assert.deepEqual(await system.loadPaths(), [join(pluginDir, "@acme__demo", "1.0.0")]);
    assert.deepEqual(managedLoadPathsSync(pluginDir), [join(pluginDir, "@acme__demo", "1.0.0")]);
    assert.deepEqual(loaded, []);
    system.close();
  });

  it("M1-6.09b 已经运行很久的内核，热更新从这次变更重新计算稳定期", async () => {
    let now = 1_000_000;
    const loaded = [];
    const { root, pluginDir, system } = await open({
      now: () => new Date(now),
      load(_id, directory) { loaded.push(directory); },
    });
    await system.installFromDirectory(await tree(root, "@acme/app", "1.0.0", { kind: "app" }), "copy");
    await system.start();
    await system.noteStable();
    now += 120_000;
    await system.installFromDirectory(await tree(root, "@acme/app", "1.1.0", { kind: "app" }), "copy");
    const boot = JSON.parse(await readFile(join(pluginDir, "boot.json"), "utf8"));
    assert.equal(boot.ready_at_ms, now);
    assert.deepEqual(boot.recent, [{ id: "@acme/app", from: "1.0.0", to: "1.1.0" }]);
    assert.equal(loaded.at(-1), join(pluginDir, "@acme__app", "1.1.0"));
    const journal = JSON.parse(await readFile(join(pluginDir, "journal", `${encodeURIComponent("@acme/app")}.json`), "utf8"));
    assert.equal(journal.phase, "migrated");
    await system.tick(now + 61_000);
    assert.equal((await system.list())["@acme/app"].version, "1.0.0");
    now += 10_000;
    await system.noteHostedReady("@acme/app");
    await system.tick(now + 59_000);
    assert.equal((await system.list())["@acme/app"].version, "1.0.0");
    await system.tick(now + 61_000);
    assert.equal((await system.list())["@acme/app"].version, "1.1.0");
    system.close();
  });

  it("M1-5.03 同时更新两个需要重启的插件", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/a", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/b", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/a", "1.1.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/b", "1.1.0"), "copy");
    const plan = await system.restartPlan();
    assert.deepEqual(plan.plugins.sort(), ["@acme/a", "@acme/b"]);
    assert.equal(plan.actions, 1);
    system.close();
  });

  it("M1-5.04 清单声明的 restart 强于类型默认值", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/app", "1.0.0", { kind: "app" }), "copy");
    await system.installFromDirectory(await tree(root, "@acme/app", "1.1.0", { kind: "app", restart: "restart_kernel" }), "copy");
    assert.equal((await system.list())["@acme/app"].pending.restart, "restart_kernel");
    system.close();
  });

  it("M1-5.05 连接器清单去掉 onStartup", async () => {
    const { root, system } = await open();
    const source = await tree(root, "@acme/demo", "1.0.0", { activation: ["onPageOpen"] });
    await assert.rejects(system.installFromDirectory(source, "copy"), (error) => error.code === "invalid_activation");
    assert.equal((await system.list())["@acme/demo"], undefined);
    system.close();
  });

  it("M1-5.06 应用插件使用默认激活", async () => {
    let loads = 0;
    const { root, system } = await open({ load() { loads += 1; } });
    await system.installFromDirectory(await tree(root, "@acme/app", "1.0.0", { kind: "app" }), "copy");
    await system.start();
    assert.equal(loads, 0);
    await system.openPage("@acme/app");
    assert.equal(loads, 1);
    system.close();
  });

  it("M1-5.07 两项待重启", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/a", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/b", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/a", "1.1.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/b", "1.1.0"), "copy");
    const plan = await system.restartPlan();
    assert.match(plan.text, /@acme\/a/);
    assert.match(plan.text, /@acme\/b/);
    assert.equal(plan.actions, 1);
    system.close();
  });

  it("M1-6.01 一个插件加载抛错、另一个正常", async () => {
    const { root, system } = await open({
      load(_id, directory) {
        if (directory.endsWith("1.1.0")) {
          throw new Error("load failed");
        }
      },
    });
    await system.installFromDirectory(await tree(root, "@acme/bad", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/ok", "1.0.0"), "copy");
    await system.start();
    await system.noteStable();
    await system.abandon();
    await system.installFromDirectory(await tree(root, "@acme/bad", "1.1.0"), "copy");
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/bad"].version, "1.0.0");
    assert.equal(listed["@acme/bad"].status, "已退回上一版本");
    assert.equal(listed["@acme/ok"].enabled, true);
    assert.equal(system.health().status, "ok");
    system.close();
  });

  it("M1-6.02 首次安装的插件加载抛错", async () => {
    const { root, pluginDir, system } = await open({
      load() { throw new Error("load failed"); },
    });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.start();
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.enabled, false);
    assert.equal(entry.status, "加载失败");
    assert.equal(entry.version, "1.0.0");
    const names = await readFile(join(pluginDir, "@acme__demo", "current.json"), "utf8");
    assert.match(names, /1\.0\.0/);
    system.close();
  });

  it("M1-6.06 时钟走过稳定期", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    await system.start();
    await system.tick(Date.now() + 120_000);
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.version, "1.1.0");
    assert.equal(entry.pending, undefined);
    const current = JSON.parse(await readFile(join(pluginDir, "@acme__demo", "current.json"), "utf8"));
    assert.equal(current.version, "1.1.0");
    const boot = JSON.parse(await readFile(join(pluginDir, "boot.json"), "utf8"));
    assert.equal(boot.attempt_open, false);
    system.close();
  });

  it("M1-6.07 首次热注册一个连接器后，进程在稳定期内退出", async () => {
    const { root, system } = await open();
    await system.start();
    await system.installFromDirectory(await tree(root, "@acme/old", "1.0.0"), "copy");
    await system.noteStable();
    await system.installFromDirectory(await tree(root, "@acme/new", "1.0.0"), "copy");
    await system.abandon();
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/new"].status, "加载失败");
    assert.equal(listed["@acme/old"].enabled, true);
    assert.notEqual(listed["@acme/old"].status, "安全模式");
    system.close();
  });

  it("M1-6.21 migrated 之前收到停止信号", async () => {
    const { root, dataRoot, system } = await open({
      async migrate() {
        await writeFile(join(dataRoot, "@acme__demo", "value.txt"), "new");
        await system.requestStop("migrating");
      },
    });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    await system.start();
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "old");
    const boot = JSON.parse(await readFile(join(system.pluginDir, "boot.json"), "utf8"));
    assert.equal(boot.consecutive_failures, 0);
    system.close();
  });

  it("M1-6.22 启动保护执行迁移期间请求 /health", async () => {
    const { root, system } = await open({
      migrate() {
        const health = system.health();
        assert.equal(health.status, "booting");
        assert.equal(health.plugin, "@acme/demo");
        assert.throws(() => system.requireReady(), (error) => error.message === "503");
      },
    });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    await system.start();
    system.close();
  });

  it("M1-6.32 connector-async-hang 的驱动注册 60 秒内没有完成", async () => {
    const { root, system } = await open({
      loadTimeoutMs: 30,
      load(id) {
        if (id === "@acme/hang") {
          return new Promise(() => {});
        }
      },
    });
    await system.installFromDirectory(await tree(root, "@acme/hang", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/ok", "1.0.0"), "copy");
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/hang"].status, "加载失败");
    assert.equal(listed["@acme/ok"].enabled, true);
    assert.equal(system.health().status, "ok");
    system.close();
  });

  it("M1-6.34 连续失败 1 次，不能归因，没有待生效变更", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.start();
    await system.noteStable();
    await system.abandon();
    await system.start();
    await system.abandon();
    await system.start();
    assert.equal((await system.list())["@acme/demo"].enabled, true);
    system.close();
  });

  it("M1-6.35 连续失败 2 次，不能归因，没有待生效变更", async () => {
    const { root, system } = await open();
    const link = await tree(root, "@acme/link", "1.0.0");
    await system.installFromDirectory(link, "link");
    await system.installFromDirectory(await tree(root, "@acme/copy", "1.0.0"), "copy");
    await system.recordEnvPlugin(await tree(root, "@acme/env", "1.0.0"));
    await system.start();
    await system.noteStable();
    await system.abandon();
    await system.start();
    await system.abandon();
    await system.start();
    await system.abandon();
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/link"].enabled, false);
    assert.equal(listed["@acme/env"].enabled, false);
    assert.equal(listed["@acme/copy"].enabled, true);
    system.close();
  });

  it("M1-6.36 连续失败 3 次，任何情况", async () => {
    const { root, system } = await open();
    await system.recordBuiltin("@regenic/builtin");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.start();
    await system.noteStable();
    await system.abandon();
    for (let count = 0; count < 3; count += 1) {
      await system.start();
      await system.abandon();
    }
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/demo"].status, "安全模式");
    assert.equal(listed["@regenic/builtin"].enabled, true);
    system.close();
  });

  it("M1-6.41 连续失败 2 次，不能归因，这一轮有待生效变更", async () => {
    const { root, system } = await open();
    await system.recordBuiltin("@regenic/builtin");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    await system.start();
    await system.abandon();
    await system.start();
    await system.abandon();
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/demo"].status, "安全模式");
    assert.equal(listed["@regenic/builtin"].enabled, true);
    system.close();
  });

  it("M2-3.01 engines.regenic 不包含当前内核版本", async () => {
    const { root, system } = await open({ kernelVersion: "1.0" });
    const source = await tree(root, "@acme/demo", "1.0.0", {}, { package: { engines: { regenic: "2.0" } } });
    await assert.rejects(system.installFromDirectory(source, "copy"), (error) => error.code === "engine_mismatch" && /2\.0/.test(error.message) && /1\.0/.test(error.message));
    system.close();
  });

  it("M2-3.02 platforms 不含当前平台，或 node_abi 不匹配", async () => {
    const { root, system } = await open({ platform: "darwin", nodeAbi: 127 });
    const platform = await tree(root, "@acme/demo", "1.0.0", { platforms: ["win32"] });
    await assert.rejects(system.installFromDirectory(platform, "copy"), (error) => error.code === "platform_mismatch");
    const abi = await tree(root, "@acme/abi", "1.0.0", { node_abi: 115 });
    await assert.rejects(system.installFromDirectory(abi, "copy"), (error) => error.code === "abi_mismatch");
    system.close();
  });

  it("M2-3.03 app-native", async () => {
    const { root, system } = await open();
    const source = await tree(root, "@acme/native", "1.0.0", { kind: "app" }, { files: { "native.node": "nope" } });
    await assert.rejects(system.installFromDirectory(source, "copy"), (error) => error.code === "native_undeclared");
    system.close();
  });

  it("M2-3.04 前置条件的假执行器返回非 0", async () => {
    const { root, system } = await open({
      async executor() { return { code: 1, stdout: "" }; },
    });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", {
      requirements: [{ type: "command", name: "dws", version: ">=1.0.0", hint: "安装 dws" }],
    }), "copy");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.requirement_results[0].status, "unmet");
    assert.equal(entry.requirement_results[0].hint, "安装 dws");
    system.close();
  });

  it("M2-3.05 前置条件 type command 的 name 含 /，或是 sh / bash", async () => {
    let called = false;
    const results = await runRequirements(
      [{ type: "command", name: "sh" }],
      async () => {
        called = true;
        return { code: 0, stdout: "1.0.0" };
      },
      {},
    );
    assert.equal(called, false);
    assert.equal(results[0].status, "rejected");
  });

  it("M2-3.06 前置条件的执行器超过 5 秒不返回", async () => {
    const seen = [];
    const results = await runRequirements(
      [{ type: "command", name: "dws" }],
      (file, args) => {
        seen.push([file, ...args]);
        return new Promise(() => {});
      },
      {},
      { timeoutMs: 20 },
    );
    assert.deepEqual(seen, [["dws", "--version"]]);
    assert.equal(results[0].status, "unmet");
  });

  it("M2-3.07 type node", async () => {
    let called = false;
    const results = await runRequirements(
      [{ type: "node", version: ">=1.0.0" }],
      async () => {
        called = true;
        return { code: 0, stdout: "" };
      },
      {},
      { nodeVersion: "20.0.0" },
    );
    assert.equal(called, false);
    assert.equal(results[0].status, "met");
  });

  it("M2-3.18 type check 引用登记检查项", async () => {
    const seen = [];
    const results = await runRequirements(
      [{ type: "check", id: "dws.auth" }],
      async (file, args) => {
        seen.push([file, ...args]);
        return { code: 0, stdout: "" };
      },
      { "dws.auth": { command: "dws", args: ["auth", "status"] } },
    );
    assert.deepEqual(seen, [["dws", "auth", "status"]]);
    assert.equal(results[0].status, "met");
  });

  it("M2-4.02 重启前、启动还没开始", async () => {
    let migrated = false;
    const { root, pluginDir, system } = await open({
      migrate() { migrated = true; },
    });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    assert.equal(migrated, false);
    const current = JSON.parse(await readFile(join(pluginDir, "@acme__demo", "current.json"), "utf8"));
    assert.equal(current.version, "1.0.0");
    system.close();
  });

  it("M2-4.05 up 抛错或子进程超时", async () => {
    const { root, dataRoot, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "cursor.json"), "old");
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    system.close();
    const failing = new PluginSystem({
      pluginDir: system.pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
      migrate: async () => {
        await writeFile(join(dataDir, "cursor.json"), "new");
        throw new Error("up failed");
      },
    });
    await assert.rejects(failing.start(), /up failed/);
    assert.equal(await readFile(join(dataDir, "cursor.json"), "utf8"), "old");
    assert.equal((await failing.list())["@acme/demo"].version, "1.0.0");
    failing.close();
  });

  it("M2-4.06 rollback safe 且提供了 down", async () => {
    const calls = [];
    const { root, system } = await open({
      down(_id, from, to) { calls.push([from, to]); },
    });
    await system.start();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    await system.noteStable();
    await system.abandon();
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    await system.start();
    await system.tick(Date.now() + 120_000);
    await system.rollback("@acme/demo");
    assert.deepEqual(calls, [[2, 1]]);
    assert.equal((await system.list())["@acme/demo"].version, "1.0.0");
    system.close();
  });

  it("backup_required 未确认时版本不变，确认后才回滚", async () => {
    const calls = [];
    const { root, system } = await open({
      down(_id, from, to) { calls.push([from, to]); },
    });
    await system.start();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    await system.noteStable();
    await system.abandon();
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { rollback: "backup_required", data_version: 2 }), "copy");
    await system.start();
    await system.tick(Date.now() + 120_000);
    await assert.rejects(system.rollback("@acme/demo"), (error) => error.code === "rollback_confirmation_required");
    assert.equal((await system.list())["@acme/demo"].version, "2.0.0");
    assert.deepEqual(calls, []);
    await system.rollback("@acme/demo", true);
    assert.deepEqual(calls, [[2, 1]]);
    assert.equal((await system.list())["@acme/demo"].version, "1.0.0");
    system.close();
  });

  it("M2-4.08 rollback blocked", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { rollback: "blocked", data_version: 2 }), "copy");
    await assert.rejects(system.rollback("@acme/demo"), (error) => error.code === "rollback_blocked");
    assert.equal((await system.list())["@acme/demo"].version, "2.0.0");
    system.close();
  });

  it("M2-4.10 首次安装 connector-v2", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 4 }), "copy");
    assert.equal(system.dataVersion("@acme/demo"), 4);
    system.close();
  });

  it("M2-4.11 数据版本记录比代码高", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    await system.start();
    await system.noteStable();
    await system.abandon();
    const pkgPath = join(pluginDir, "@acme__demo", "2.0.0", "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    pkg.regenic.data_version = 1;
    await writeFile(pkgPath, JSON.stringify(pkg));
    await system.start();
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.enabled, false);
    assert.equal(entry.status, "数据版本高于代码");
    system.close();
  });

  it("M2-4.13 v2 没有 down 也没有对应备份", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    const older = join(pluginDir, "@acme__demo", "1.0.0");
    await mkdir(older, { recursive: true });
    await writeFile(join(older, "package.json"), JSON.stringify({
      name: "@acme/demo", version: "1.0.0", regenic: { kind: "connector", data_version: 1 },
    }));
    await writeFile(join(older, "index.js"), "module.exports = {}\n");
    await assert.rejects(system.rollback("@acme/demo"), (error) => error.code === "data_version_too_new");
    assert.equal((await system.list())["@acme/demo"].version, "2.0.0");
    system.close();
  });

  it("M2-4.14 卸载 connector-v2 保留数据，再安装 v1", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    await system.uninstall("@acme/demo", false);
    const advice = system.versionAdvice("@acme/demo", 1);
    assert.equal(advice.installable, false);
    assert.match(advice.reason, /数据版本 2/);
    await assert.rejects(
      system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy"),
      (error) => error.code === "data_version_too_new",
    );
    system.close();
  });

  it("M2-4.15 先删除保留的数据再装 v1", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    await system.uninstall("@acme/demo", true);
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    assert.equal((await system.list())["@acme/demo"].version, "1.0.0");
    system.close();
  });

  it("M2-4.21 链接目录 up 失败", async () => {
    const { root, dataRoot, system } = await open({
      migrate() { throw new Error("up failed"); },
    });
    const source = await tree(root, "@acme/demo", "1.0.0", { data_version: 1 });
    await system.installFromDirectory(source, "link");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    const pkgPath = join(source, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    pkg.version = "2.0.0";
    pkg.regenic.data_version = 2;
    await writeFile(pkgPath, JSON.stringify(pkg));
    await utimes(pkgPath, new Date(), new Date());
    await system.reload("@acme/demo");
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "old");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.enabled, false);
    assert.equal(entry.status, "加载失败（目录插件）");
    system.close();
  });

  it("链接目录新代码加载失败后，数据版本记回升级前", async () => {
    let fail = false;
    const { root, dataRoot, system } = await open({
      load() {
        if (fail) throw new Error("crash");
      },
      async migrate(_id, _from, _to, dataDir) {
        await writeFile(join(dataDir, "value.txt"), "new");
      },
    });
    const source = await tree(root, "@acme/demo", "1.0.0", { data_version: 1 });
    await system.installFromDirectory(source, "link");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    await system.start();
    fail = true;
    const pkgPath = join(source, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    pkg.version = "2.0.0";
    pkg.regenic.data_version = 2;
    await writeFile(pkgPath, JSON.stringify(pkg));
    await utimes(pkgPath, new Date(), new Date());
    await system.reload("@acme/demo");
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "old");
    assert.equal(system.dataVersion("@acme/demo"), 1);
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.data_version, 1);
    assert.equal(entry.enabled, false);
    system.close();
  });

  it("M2-4.22 链接目录的代码换成 data_version 更低的", async () => {
    let loads = 0;
    const { root, system } = await open({ load() { loads += 1; } });
    const source = await tree(root, "@acme/demo", "2.0.0", { data_version: 2 });
    await system.installFromDirectory(source, "link");
    const pkgPath = join(source, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    pkg.regenic.data_version = 1;
    await writeFile(pkgPath, JSON.stringify(pkg));
    const later = new Date(Date.now() + 2000);
    await utimes(pkgPath, later, later);
    await system.reload("@acme/demo");
    assert.equal(loads, 0);
    assert.equal((await system.list())["@acme/demo"].status, "数据版本高于代码");
    system.close();
  });

  it("M2-4.23 链接目录只改了代码、data_version 不变，新代码加载即崩溃", async () => {
    const { root, system } = await open({
      load() { throw new Error("crash"); },
    });
    const source = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(source, "link");
    await writeFile(join(source, "index.js"), "module.exports = { broken: true }\n");
    await utimes(join(source, "index.js"), new Date(), new Date());
    await system.reload("@acme/demo");
    await system.start();
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.enabled, false);
    assert.equal(entry.status, "加载失败（目录插件）");
    assert.equal(system.health().status, "ok");
    system.close();
  });

  it("M2-4.24 链接目录只改了一个源码文件，package.json 没动", async () => {
    const { root, system } = await open();
    const source = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(source, "link");
    await writeFile(join(source, "index.js"), "module.exports = { edited: true }\n");
    await utimes(join(source, "index.js"), new Date(), new Date());
    await system.reload("@acme/demo");
    assert.equal((await system.list())["@acme/demo"].pending.action, "update");
    system.close();
  });

  it("M2-4.25 只改了链接目录下 node_modules 里的文件", async () => {
    const { root, system } = await open();
    const source = await tree(root, "@acme/demo", "1.0.0");
    await system.installFromDirectory(source, "link");
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "index.js"), "module.exports = {}\n");
    await system.reload("@acme/demo");
    assert.equal((await system.list())["@acme/demo"].pending, undefined);
    system.close();
  });

  it("M2-4.29 快照目录", async () => {
    const seen = [];
    const { root, dataRoot, system } = await open({
      async migrate() {
        const backup = join(dataRoot, "@acme__demo", ".backups", "1.0.0");
        const manifest = JSON.parse(await readFile(join(backup, "manifest.json"), "utf8"));
        seen.push(manifest.data_version);
        const treeNames = await readFile(join(backup, "tree", "value.txt"), "utf8").then(() => ["value.txt"]);
        seen.push(treeNames.includes(".backups"));
      },
    });
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(join(dataDir, ".backups", "old"), { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    await system.installFromDirectory(await tree(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    await system.start();
    assert.deepEqual(seen, [1, false]);
    system.close();
  });

  it("禁用后按已加载的 connector_type 挡住发送", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/early", "1.0.0", {
      contributes: { drivers: ["feishuChatDriver"] },
    }), "copy");
    await system.installFromDirectory(await tree(root, "@acme/late", "1.0.0", {
      contributes: { drivers: ["otherDriver"] },
    }), "copy");
    await system.noteInstanceTypes({
      "@acme/early": ["feishu-chat"],
      "@acme/late": ["feishu-chat"],
    });
    const env = { REGENIC_PLUGIN_DIR: pluginDir };
    await system.setEnabled("@acme/late", false);
    assert.equal(pluginScheduleAllowed("feishu-chat", env), true);
    await system.setEnabled("@acme/early", false);
    assert.equal(pluginScheduleAllowed("feishu-chat", env), false);
    assert.equal(pluginScheduleAllowed("feishuChatDriver", env), true);
    system.close();
  });

  it("同一个实例类型只留给先启用的插件", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/early", "1.0.0", {
      contributes: { drivers: ["exportA"] },
    }), "link");
    await system.installFromDirectory(await tree(root, "@acme/late", "1.0.0", {
      contributes: { drivers: ["exportB"] },
    }), "link");
    await system.noteInstanceTypes({
      "@acme/early": ["feishu-chat"],
      "@acme/late": ["feishu-chat"],
    });
    await system.start();
    const state = await system.list();
    assert.equal(state["@acme/early"].enabled, true);
    assert.equal(state["@acme/late"].enabled, false);
    assert.match(state["@acme/late"].status, /类型 feishu-chat 已由 @acme\/early 注册/);
    system.close();
  });

  it("应用热更新先迁移数据，下次启动不再跑 up", async () => {
    const migrated = [];
    const { root, pluginDir, dataRoot, system } = await open({
      migrate(id, from, to) { migrated.push([id, from, to]); },
    });
    await system.installFromDirectory(await tree(root, "@acme/app", "1.0.0", {
      kind: "app", data_version: 1,
    }), "copy");
    await system.start();
    await system.noteStable();
    await system.installFromDirectory(await tree(root, "@acme/app", "1.1.0", {
      kind: "app", data_version: 2,
    }), "copy");
    assert.deepEqual(migrated, [["@acme/app", 1, 2]]);
    await system.noteStable();
    assert.equal((await system.list())["@acme/app"].version, "1.0.0");
    await system.noteHostedReady("@acme/app");
    await system.noteStable();
    assert.equal((await system.list())["@acme/app"].version, "1.1.0");
    assert.equal((await system.list())["@acme/app"].data_version, 2);
    await system.close();
    const again = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
      migrate(id, from, to) { migrated.push([id, from, to]); },
    });
    await again.start();
    assert.deepEqual(migrated, [["@acme/app", 1, 2]]);
    again.close();
  });

  it("应用进程没起来就退回，已迁移的数据也退回", async () => {
    const { root, dataRoot, system } = await open({
      migrate(_id, _from, _to, dataDir) {
        return writeFile(join(dataDir, "value.txt"), "new");
      },
    });
    await system.installFromDirectory(await tree(root, "@acme/app", "1.0.0", {
      kind: "app", data_version: 1,
    }), "copy");
    await system.start();
    await system.noteStable();
    const dataDir = join(dataRoot, "@acme__app");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    await system.installFromDirectory(await tree(root, "@acme/app", "1.1.0", {
      kind: "app", data_version: 2,
    }), "copy");
    assert.equal(system.dataVersion("@acme/app"), 2);
    await system.noteHostedFailed("@acme/app");
    assert.equal(system.dataVersion("@acme/app"), 1);
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "old");
    const entry = (await system.list())["@acme/app"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.data_version, 1);
    assert.equal(entry.pending, undefined);
    system.close();
  });

  it("同版本重装失败后换回上一份代码", async () => {
    const { root, pluginDir, system } = await open();
    const source = await tree(root, "@acme/app", "1.0.0", { kind: "app" }, {
      files: { "build.txt": "good" },
    });
    await system.installFromDirectory(source, "copy");
    await system.start();
    await system.noteStable();
    await writeFile(join(source, "build.txt"), "bad");
    await system.installFromDirectory(source, "copy");
    const versionDir = join(pluginDir, "@acme__app", "1.0.0");
    assert.equal(await readFile(join(versionDir, "build.txt"), "utf8"), "bad");
    assert.equal(existsSync(`${versionDir}.previous`), true);
    await system.noteHostedFailed("@acme/app");
    assert.equal(await readFile(join(versionDir, "build.txt"), "utf8"), "good");
    assert.equal(existsSync(`${versionDir}.previous`), false);
    const entry = (await system.list())["@acme/app"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.pending, undefined);
    system.close();
  });

  it("撤销已迁移的热更新时，数据版本也退回", async () => {
    const { root, pluginDir, dataRoot, system } = await open({
      migrate(_id, _from, _to, dataDir) {
        return writeFile(join(dataDir, "value.txt"), "new");
      },
    });
    await system.installFromDirectory(await tree(root, "@acme/app", "1.0.0", {
      kind: "app", data_version: 1,
    }), "copy");
    await system.start();
    await system.noteStable();
    const dataDir = join(dataRoot, "@acme__app");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    await system.installFromDirectory(await tree(root, "@acme/app", "1.1.0", {
      kind: "app", data_version: 2,
    }), "copy");
    assert.equal(system.dataVersion("@acme/app"), 2);
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "new");
    await system.cancel("@acme/app");
    assert.equal(system.dataVersion("@acme/app"), 1);
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "old");
    const entry = (await system.list())["@acme/app"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.data_version, 1);
    assert.equal(entry.pending, undefined);
    system.close();
    const again = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    await again.start();
    assert.equal((await again.list())["@acme/app"].enabled, true);
    assert.equal(again.dataVersion("@acme/app"), 1);
    again.close();
  });

  it("回滚尚未提交的复制更新时留在当前版本", async () => {
    const { root, pluginDir, system } = await open();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.1.0"), "copy");
    assert.equal((await system.list())["@acme/demo"].version, "1.0.0");
    assert.equal((await system.list())["@acme/demo"].pending.to, "1.1.0");
    await system.rollback("@acme/demo");
    const entry = (await system.list())["@acme/demo"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.pending, undefined);
    assert.match(await readFile(join(pluginDir, "@acme__demo", "1.0.0", "index.js"), "utf8"), /1\.0\.0/);
    await assert.rejects(readFile(join(pluginDir, "@acme__demo", "1.1.0", "index.js"), "utf8"));
    system.close();
  });

  it("回滚尚未提交的热更新时留在当前版本，数据也退回", async () => {
    const { root, pluginDir, dataRoot, system } = await open({
      migrate(_id, _from, _to, dataDir) {
        return writeFile(join(dataDir, "value.txt"), "new");
      },
    });
    await system.installFromDirectory(await tree(root, "@acme/app", "1.0.0", {
      kind: "app", data_version: 1,
    }), "copy");
    await system.start();
    await system.noteStable();
    const dataDir = join(dataRoot, "@acme__app");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    await system.installFromDirectory(await tree(root, "@acme/app", "1.1.0", {
      kind: "app", data_version: 2,
    }), "copy");
    assert.equal(system.dataVersion("@acme/app"), 2);
    await system.rollback("@acme/app");
    assert.equal(system.dataVersion("@acme/app"), 1);
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "old");
    const entry = (await system.list())["@acme/app"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.data_version, 1);
    assert.equal(entry.pending, undefined);
    await assert.rejects(readFile(join(pluginDir, "@acme__app", "1.1.0", "index.js"), "utf8"));
    system.close();
    const again = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    await again.start();
    assert.equal((await again.list())["@acme/app"].version, "1.0.0");
    assert.equal((await again.list())["@acme/app"].enabled, true);
    assert.equal(again.dataVersion("@acme/app"), 1);
    again.close();
  });

  it("回滚同版本热更新时，已迁移的数据也退回", async () => {
    const { root, pluginDir, dataRoot, system } = await open({
      migrate(_id, _from, _to, dataDir) {
        return writeFile(join(dataDir, "value.txt"), "new");
      },
    });
    const source = await tree(root, "@acme/app", "1.0.0", {
      kind: "app", data_version: 1,
    });
    await system.installFromDirectory(source, "copy");
    await system.start();
    await system.noteStable();
    const dataDir = join(dataRoot, "@acme__app");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    const pkgPath = join(source, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    pkg.regenic.data_version = 2;
    await writeFile(pkgPath, JSON.stringify(pkg));
    await system.installFromDirectory(source, "copy");
    assert.equal(system.dataVersion("@acme/app"), 2);
    await system.rollback("@acme/app");
    assert.equal(system.dataVersion("@acme/app"), 1);
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "old");
    const entry = (await system.list())["@acme/app"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.data_version, 1);
    assert.equal(entry.pending, undefined);
    system.close();
    const again = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    await again.start();
    assert.equal((await again.list())["@acme/app"].enabled, true);
    assert.equal(again.dataVersion("@acme/app"), 1);
    again.close();
  });

  it("回滚按正式版本排序，预发布标记不再把比较结果变成 NaN", async () => {
    const { root, system } = await open();
    await system.start();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.0"), "copy");
    await system.noteStable();
    await system.abandon();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.1-beta.1"), "copy");
    await system.start();
    await system.noteStable();
    await system.abandon();
    await system.installFromDirectory(await tree(root, "@acme/demo", "1.0.1+build.2"), "copy");
    await system.start();
    await system.noteStable();
    await system.rollback("@acme/demo");
    assert.equal((await system.list())["@acme/demo"].version, "1.0.1-beta.1");
    system.close();
  });

  it("refuses app plugins on a server kernel", async () => {
    const { root, system } = await open({ deployment: "server" });
    const dir = await tree(root, "@acme/insights", "1.0.0", { kind: "app" });
    await assert.rejects(
      () => system.installFromDirectory(dir, "copy"),
      (error) => error instanceof PluginError && error.code === "app_plugin_local_only",
    );
    assert.equal(appPluginInstallError("app", "server")?.code, "app_plugin_local_only");
    assert.equal(appPluginInstallError("app", "local"), null);
    assert.equal(appPluginInstallError("connector", "server"), null);
    await system.close();
  });

  it("rebases a renamed package onto the new id and keeps the data directory", async () => {
    const { root, pluginDir, dataRoot, system } = await open();
    const previous = await tree(root, "@regenicapi/feishu-connector", "0.1.0");
    await system.installFromDirectory(previous, "copy");
    const oldData = join(dataRoot, "@regenicapi__feishu-connector");
    await mkdir(oldData, { recursive: true });
    await writeFile(join(oldData, "cursor.json"), "{\"ok\":1}");
    const next = await tree(root, "@regenic/feishu-connector", "0.2.0", {
      legacyIds: ["@regenicapi/feishu-connector"],
    });
    const entry = await system.installFromDirectory(next, "copy", {
      type: "npm",
      registry: "https://registry.npmjs.org/",
      integrity: "sha512-from-market",
      deps_integrity: null,
    });
    const installed = await system.list();
    assert.equal(installed["@regenicapi/feishu-connector"], undefined);
    assert.equal(installed["@regenic/feishu-connector"].aliases.includes("@regenicapi/feishu-connector"), true);
    assert.equal(installed["@regenic/feishu-connector"].data_id, "@regenicapi/feishu-connector");
    assert.equal(installed["@regenic/feishu-connector"].release_integrity, "sha512-from-market");
    assert.equal(JSON.parse(await readFile(join(oldData, "cursor.json"), "utf8")).ok, 1);
    const manifest = exportPluginManifest(installed);
    assert.equal(manifest.lock["@regenic/feishu-connector"].integrity, "sha512-from-market");
    assert.equal(manifest.lock["@regenicapi/feishu-connector"], undefined);
    assert.equal(entry.pending?.to, "0.2.0");
    await system.close();
    const again = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    await again.start();
    await again.uninstall("@regenicapi/feishu-connector", true);
    assert.equal((await again.list())["@regenic/feishu-connector"], undefined);
    await again.close();
  });

  it("keeps retained data when a renamed package is installed after uninstall", async () => {
    const { root, dataRoot, system } = await open();
    await system.installFromDirectory(await tree(root, "@regenicapi/feishu-connector", "0.1.0"), "copy");
    const oldData = join(dataRoot, "@regenicapi__feishu-connector");
    await mkdir(oldData, { recursive: true });
    await writeFile(join(oldData, "keep.json"), "{\"kept\":1}");
    await system.uninstall("@regenicapi/feishu-connector", false);
    await system.installFromDirectory(await tree(root, "@regenic/feishu-connector", "0.2.0", {
      legacyIds: ["@regenicapi/feishu-connector"],
    }), "copy");
    const installed = await system.list();
    assert.equal(installed["@regenicapi/feishu-connector"], undefined);
    assert.equal(installed["@regenic/feishu-connector"].uninstalled, undefined);
    assert.equal(installed["@regenic/feishu-connector"].data_id, "@regenicapi/feishu-connector");
    assert.equal(JSON.parse(await readFile(join(oldData, "keep.json"), "utf8")).kept, 1);
    const exported = exportPluginManifest({
      "@acme/dir": {
        version: "1.0.0",
        source: { type: "directory", mode: "copy", path: "/tmp/plugin" },
        integrity: "sha512-directory-hash",
      },
      "@acme/npm": {
        version: "1.0.0",
        source: { type: "npm", mode: "copy", registry: "https://registry.npmjs.org/" },
        release_integrity: "sha512-tarball",
      },
    });
    assert.equal(exported.lock["@acme/dir"], undefined);
    assert.equal(exported.lock["@acme/npm"].integrity, "sha512-tarball");
    await system.close();
  });
});
