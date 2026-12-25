const assert = require("node:assert/strict");
const { mkdtemp, mkdir, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const {
  LockHeldError,
  PluginSystem,
  acquireLock,
  deploymentMode,
  localRequestRejection,
  lockKey,
  runRequirements,
} = require("../dist/index.js");

async function fixture(root, name, version, extra = {}) {
  const dir = join(root, `${name}-${version}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name,
    version,
    main: "index.js",
    regenic: {
      manifest_version: 2,
      kind: "connector",
      data_version: extra.data_version ?? 1,
      rollback: extra.rollback ?? "safe",
      requirements: extra.requirements,
      contributes: { drivers: extra.drivers ?? ["demo"] },
    },
  }));
  await writeFile(join(dir, "index.js"), "module.exports = {}\n");
  return dir;
}

async function open(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "regenic-plugins-"));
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
  });
  return { root, pluginDir, dataRoot, system };
}

describe("plugin manager", () => {
  it("复制安装写入版本、来源和 current", async () => {
    const { root, pluginDir, system } = await open();
    const source = await fixture(root, "@acme/demo", "1.0.0");
    const entry = await system.installFromDirectory(source, "copy");
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.source.mode, "copy");
    assert.equal(entry.source.type, "directory");
    const current = JSON.parse(await readFile(join(pluginDir, "@acme__demo", "current.json"), "utf8"));
    assert.equal(current.version, "1.0.0");
    const copied = await readFile(join(pluginDir, "@acme__demo", "1.0.0", "index.js"), "utf8");
    assert.match(copied, /module\.exports/);
    system.close();
  });

  it("M1-2.01 链接安装", async () => {
    const { root, pluginDir, system } = await open();
    const source = await fixture(root, "@acme/demo", "1.0.0");
    const entry = await system.installFromDirectory(source, "link");
    assert.equal(entry.source.path, source);
    await assert.rejects(readFile(join(pluginDir, "@acme__demo", "1.0.0", "index.js"), "utf8"));
    system.close();
  });

  it("撤销待生效更新不改当前版本", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0"), "copy");
    await system.installFromDirectory(await fixture(root, "@acme/demo", "1.1.0"), "copy");
    const before = await system.list();
    assert.equal(before["@acme/demo"].version, "1.0.0");
    assert.equal(before["@acme/demo"].pending.to, "1.1.0");
    await system.cancel("@acme/demo");
    const after = await system.list();
    assert.equal(after["@acme/demo"].version, "1.0.0");
    assert.equal(after["@acme/demo"].pending, undefined);
    system.close();
  });

  it("卸载默认保留数据", async () => {
    const { root, dataRoot, system } = await open();
    await system.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0"), "copy");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "kept.txt"), "keep");
    await system.uninstall("@acme/demo", false);
    assert.equal(await readFile(join(dataDir, "kept.txt"), "utf8"), "keep");
    const listed = await system.list();
    assert.equal(listed["@acme/demo"].uninstalled, true);
    system.close();
  });

  it("迁移失败恢复快照和数据版本", async () => {
    const { root, dataRoot, system } = await open({
      migrate() {
        return writeFile(join(dataRoot, "@acme__demo", "value.txt"), "new");
      },
    });
    await system.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    const dataDir = join(dataRoot, "@acme__demo");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "value.txt"), "old");
    await system.installFromDirectory(await fixture(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    system.close();
    const failing = new PluginSystem({
      pluginDir: system.pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
      migrate: async () => {
        await writeFile(join(dataDir, "value.txt"), "new");
        throw new Error("migrate failed");
      },
    });
    await assert.rejects(failing.start(), /migrate failed/);
    assert.equal(await readFile(join(dataDir, "value.txt"), "utf8"), "old");
    const listed = await failing.list();
    assert.equal(listed["@acme/demo"].version, "1.0.0");
    assert.equal(listed["@acme/demo"].status, "迁移失败");
    failing.close();
  });

  it("加载阶段正常停止不计失败", async () => {
    const { root, system } = await open({
      async load() {
        await system.requestStop("loading");
      },
    });
    await system.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0"), "copy");
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/demo"].enabled, true);
    assert.equal(listed["@acme/demo"].status, undefined);
    system.close();
  });

  it("看门狗记下卡住后只停用那个插件", async () => {
    let now = 1_000;
    let loads = 0;
    const { root, system } = await open({
      now: () => new Date(now),
      async load(id) {
        if (id !== "@acme/hang") {
          return;
        }
        loads += 1;
        if (loads < 2) {
          return;
        }
        await system.watchdog(now + 31_000);
        await system.requestStop("loading");
      },
    });
    await system.installFromDirectory(await fixture(root, "@acme/hang", "1.0.0", { drivers: ["hang"] }), "copy");
    await system.installFromDirectory(await fixture(root, "@acme/ok", "1.0.0", { drivers: ["ok"] }), "copy");
    await system.start();
    await system.noteStable();
    await system.abandon();
    await system.start();
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/hang"].enabled, false);
    assert.equal(listed["@acme/ok"].enabled, true);
    system.close();
  });

  it("M1-6.20 首次热注册连接器后干净退出，再启动", async () => {
    const { root, system } = await open();
    await system.start();
    await system.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0"), "copy");
    await system.requestStop("ready");
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/demo"].enabled, true);
    assert.equal(listed["@acme/demo"].status, undefined);
    system.close();
  });

  it("稳定期内崩溃把首次热安装标为加载失败", async () => {
    const { root, system } = await open();
    await system.start();
    await system.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0"), "copy");
    await system.abandon();
    await system.start();
    const listed = await system.list();
    assert.equal(listed["@acme/demo"].enabled, false);
    assert.equal(listed["@acme/demo"].status, "加载失败");
    system.close();
  });

  it("M2-3.16 type command 带了 check 参数数组", async () => {
    let called = false;
    const results = await runRequirements(
      [{ type: "command", name: "dws", check: ["dws", "auth", "status"] }],
      async () => {
        called = true;
        return { code: 0, stdout: "1.0.0" };
      },
      {},
    );
    assert.equal(called, false);
    assert.equal(results[0].status, "rejected");
  });

  it("M2-3.19 type check 引用未登记的 id", async () => {
    let called = false;
    const results = await runRequirements(
      [{ type: "check", id: "dws.auth", hint: "请登录" }],
      async () => {
        called = true;
        return { code: 0, stdout: "" };
      },
      {},
    );
    assert.equal(called, false);
    assert.equal(results[0].status, "uncheckable");
    assert.equal(results[0].hint, "请登录");
  });

  it("M2-3.17 type command 合法只执行 --version", async () => {
    const seen = [];
    const results = await runRequirements(
      [{ type: "command", name: "dws", version: ">=1.0.71" }],
      async (file, args) => {
        seen.push([file, ...args]);
        return { code: 0, stdout: "dws 1.2.0" };
      },
      {},
    );
    assert.deepEqual(seen, [["dws", "--version"]]);
    assert.equal(results[0].status, "met");
  });

  it("保留数据后拒绝安装更旧的数据版本", async () => {
    const { root, system } = await open();
    await system.installFromDirectory(await fixture(root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    await system.uninstall("@acme/demo", false);
    await assert.rejects(
      system.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy"),
      (error) => error.code === "data_version_too_new" && /数据版本 2/.test(error.message),
    );
    system.close();
  });

  it("本地形态拒绝带转发头的请求", () => {
    assert.equal(deploymentMode({}, "127.0.0.1"), "local");
    assert.equal(
      localRequestRejection("local", { "x-forwarded-for": "1.2.3.4" }, "127.0.0.1:4370"),
      "这台内核经过了代理，请设置 REGENIC_KERNEL_MODE=server",
    );
    assert.equal(localRequestRejection("local", {}, "127.0.0.1:4370"), null);
    assert.throws(() => deploymentMode({ REGENIC_KERNEL_MODE: "local" }, "0.0.0.0"), /non-loopback/);
  });

  it("managedKinds leaves connector updates pending", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-managed-kinds-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const kernel = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
      load: async () => undefined,
    });
    await kernel.start("kernel");
    await kernel.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0"), "copy");
    await kernel.installFromDirectory(await fixture(root, "@acme/demo", "1.0.1"), "copy");
    await kernel.requestStop("ready");
    await kernel.close();
    const apps = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
      managedKinds: ["app"],
    });
    try {
      await apps.start("offline");
      await apps.noteStable();
      const listed = await apps.list();
      assert.equal(listed["@acme/demo"]?.version, "1.0.0");
      assert.equal(listed["@acme/demo"]?.pending?.to, "1.0.1");
    } finally {
      await apps.requestStop("ready");
      await apps.close();
    }
  });

  it("managedKinds does not apply kernel boot failure policy to connectors", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-managed-boot-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const kernel = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
      load: async () => undefined,
    });
    await kernel.start("kernel");
    await kernel.installFromDirectory(await fixture(root, "@acme/demo", "1.0.0"), "copy");
    await kernel.installFromDirectory(await fixture(root, "@acme/demo", "1.0.1"), "copy");
    await kernel.requestStop("ready");
    await kernel.close();
    const boot = JSON.parse(await readFile(join(pluginDir, "boot.json"), "utf8"));
    boot.attempt_open = true;
    boot.stop = null;
    boot.round_had_pending = true;
    boot.consecutive_failures = 2;
    await writeFile(join(pluginDir, "boot.json"), JSON.stringify(boot));
    const before = await readFile(join(pluginDir, "boot.json"), "utf8");
    const apps = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
      managedKinds: ["app"],
    });
    try {
      await apps.start("offline");
      await apps.abandon();
      const listed = await apps.list();
      assert.equal(listed["@acme/demo"]?.version, "1.0.0");
      assert.equal(listed["@acme/demo"]?.pending?.to, "1.0.1");
      assert.equal(listed["@acme/demo"]?.enabled, true);
      assert.equal(await readFile(join(pluginDir, "boot.json"), "utf8"), before);
    } finally {
      await apps.close();
    }
    const again = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
      managedKinds: ["app"],
    });
    try {
      await again.start("offline");
      const listed = await again.list();
      assert.equal(listed["@acme/demo"]?.pending?.to, "1.0.1");
      assert.equal(listed["@acme/demo"]?.enabled, true);
      assert.equal(await readFile(join(pluginDir, "boot.json"), "utf8"), before);
    } finally {
      await again.requestStop("ready");
      await again.close();
    }
  });

  it("第二个内核拿不到运行锁", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    const key = lockKey(root, "kernel");
    const held = await acquireLock(key, "kernel");
    await assert.rejects(acquireLock(key, "offline"), (error) => error instanceof LockHeldError && error.holder === "kernel");
    await held.release();
  });
});
