const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { mkdtemp, mkdir, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { acquireLock, lockKey } = require("@regenic/plugin-manager");
const { planPluginSync, pluginsCommand } = require("../dist/commands/plugins.js");

function outputOf(lines) {
  return { write(line) { lines.push(line); } };
}

async function packageDir(root, name, version) {
  const dir = join(root, `${name.replace("/", "__")}-${version}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name,
    version,
    regenic: { plugin: true, kind: "connector", data_version: 1 },
  }));
  return dir;
}

describe("plugin manifest sync", () => {
  it("M3-2.02 对齐一份带 lock 的清单", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-m3202-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    const source = await packageDir(root, "@acme/demo", "1.0.0");
    await pluginsCommand(["install", "--dir", source, "--offline"], { REGENIC_PLUGIN_DIR: pluginDir }, { write() {} });
    const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8"));
    const integrity = state.plugins["@acme/demo"].integrity;
    const plan = planPluginSync({
      plugins: { "@acme/demo": "1.9.0" },
      lock: {
        "@acme/demo": {
          version: "1.0.0",
          registry: "https://registry.npmjs.org/",
          integrity,
          deps_integrity: null,
        },
      },
    }, state.plugins);
    assert.deepEqual(plan.update, []);
    assert.deepEqual(plan.install, []);
    assert.match(integrity, /^sha512-/);
  });

  it("M3-2.03 预览一份多了、少了、版本不同的清单", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-m3203-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    const demo = await packageDir(root, "@acme/demo", "1.0.0");
    const keep = await packageDir(root, "@acme/keep", "2.0.0");
    const next = await packageDir(root, "@acme/demo", "1.1.0");
    const added = await packageDir(root, "@acme/new", "1.0.0");
    const env = { REGENIC_PLUGIN_DIR: pluginDir, HOME: root };
    await pluginsCommand(["install", "--dir", demo, "--offline"], env, { write() {} });
    await pluginsCommand(["install", "--dir", keep, "--offline"], env, { write() {} });
    const manifest = join(root, "regenic-plugins.json");
    await writeFile(manifest, JSON.stringify({
      plugins: {
        "@acme/new": { dir: added, mode: "copy" },
        "@acme/demo": { dir: next, mode: "copy", version: "1.1.0" },
      },
    }));
    const lines = [];
    const code = await pluginsCommand(["sync", manifest, "--offline"], env, outputOf(lines));
    const text = lines.join("");
    assert.equal(code, 0);
    assert.match(text, /将要安装：/);
    assert.match(text, /@acme\/new/);
    assert.match(text, /将要更新：/);
    assert.match(text, /@acme\/demo/);
    assert.match(text, /将要移除：\s*无/);
    const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8"));
    assert.equal(state.plugins["@acme/keep"].version, "2.0.0");
    assert.equal(state.plugins["@acme/new"], undefined);
  });

  it("M3-2.04 「以清单为准」下触发自动更新", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-m3204-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    await writeFile(join(pluginDir, ".cli-token"), "secret-token\n");
    await writeFile(join(pluginDir, "regenic-plugins.json"), JSON.stringify({
      mode: "authoritative",
      source: { type: "file", path: join(root, "source.json") },
    }));
    const { seen, close } = await catalogServer({ id: "@acme/demo", version: "1.2.0" });
    const held = await acquireLock(lockKey(pluginDir, "kernel"), "kernel");
    const lines = [];
    try {
      await pluginsCommand(["update", "--all"], {
        REGENIC_PLUGIN_DIR: pluginDir,
        REGENIC_API_URL: `http://127.0.0.1:${seen.port}`,
      }, outputOf(lines));
    } finally {
      await held.release();
      await close();
    }
    assert.match(lines.join(""), /@acme\/demo 1\.2\.0 仅提示/);
    assert.equal(seen.methods.includes("POST"), false);
  });

  it("M3-2.05 导入时选择以清单为准，然后重启服务", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-m3205-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    const sourceDir = await packageDir(root, "@acme/demo", "1.0.0");
    const sourcePath = join(root, "source.json");
    await writeFile(sourcePath, JSON.stringify({
      plugins: { "@acme/demo": { dir: sourceDir, mode: "copy" } },
    }));
    const localPath = join(root, "regenic-plugins.json");
    await writeFile(localPath, JSON.stringify({
      mode: "authoritative",
      source: { type: "file", path: sourcePath },
      plugins: { "@acme/other": { dir: join(root, "missing"), mode: "copy" } },
    }));
    const env = { REGENIC_PLUGIN_DIR: pluginDir, HOME: root };
    await pluginsCommand(["sync", localPath, "--offline", "--yes"], env, { write() {} });
    const saved = JSON.parse(await readFile(localPath, "utf8"));
    assert.equal(saved.mode, "authoritative");
    assert.equal(saved.source.path, sourcePath);
    const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8"));
    assert.equal(state.plugins["@acme/demo"].version, "1.0.0");
    assert.equal(state.plugins["@acme/other"], undefined);
    const reread = JSON.parse(await readFile(localPath, "utf8"));
    assert.equal(reread.mode, "authoritative");
    assert.equal(reread.source.path, sourcePath);
  });

  it("M3-2.06 清单里的 dir 在这台机器上不存在", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-m3206-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    const good = await packageDir(root, "@acme/good", "1.0.0");
    const manifest = join(root, "regenic-plugins.json");
    await writeFile(manifest, JSON.stringify({
      plugins: {
        "@acme/missing": { dir: join(root, "no-such-dir"), mode: "copy" },
        "@acme/good": { dir: good, mode: "copy" },
      },
    }));
    const lines = [];
    const code = await pluginsCommand(["sync", manifest, "--offline", "--yes"], {
      REGENIC_PLUGIN_DIR: pluginDir,
      HOME: root,
    }, outputOf(lines));
    assert.notEqual(code, 0);
    assert.match(lines.join(""), /@acme\/missing 目录不存在/);
    const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8"));
    assert.equal(state.plugins["@acme/good"].version, "1.0.0");
    assert.equal(state.plugins["@acme/missing"], undefined);
  });

  it("M3-2.10 依赖锁与安装结果不一致", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-m3210-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    const source = await packageDir(root, "@acme/demo", "1.0.0");
    const manifest = join(root, "regenic-plugins.json");
    await writeFile(manifest, JSON.stringify({
      plugins: { "@acme/demo": { dir: source, mode: "copy" } },
      lock: {
        "@acme/demo": {
          version: "1.0.0",
          registry: null,
          integrity: null,
          deps_integrity: "sha512-tampered",
        },
      },
    }));
    const lines = [];
    const code = await pluginsCommand(["sync", manifest, "--offline", "--yes"], {
      REGENIC_PLUGIN_DIR: pluginDir,
      HOME: root,
    }, outputOf(lines));
    assert.notEqual(code, 0);
    assert.match(lines.join(""), /依赖锁与安装结果不一致/);
    const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8").catch(() => "{\"plugins\":{}}"));
    assert.equal(state.plugins["@acme/demo"], undefined);
  });

  it("M3-2.12 更新时新版本只存在于另一个仓库", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-m3212-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    const current = await packageDir(root, "@acme/demo", "1.0.0");
    const other = await packageDir(root, "@acme/other", "1.0.0");
    const env = { REGENIC_PLUGIN_DIR: pluginDir, HOME: root };
    await pluginsCommand(["install", "--dir", current, "--offline"], env, { write() {} });
    const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8"));
    state.plugins["@acme/demo"].source.registry = "https://registry.npmjs.org/";
    await writeFile(join(pluginDir, "state.json"), JSON.stringify(state));
    const manifest = join(root, "regenic-plugins.json");
    await writeFile(manifest, JSON.stringify({
      plugins: {
        "@acme/demo": { dir: current, mode: "copy" },
        "@acme/other": { dir: other, mode: "copy" },
      },
      lock: {
        "@acme/demo": {
          version: "1.0.0",
          registry: "https://private.example",
          integrity: null,
          deps_integrity: null,
        },
      },
    }));
    const lines = [];
    const code = await pluginsCommand(["sync", manifest, "--offline", "--yes"], env, outputOf(lines));
    assert.equal(code, 1);
    assert.match(lines.join(""), /来源将从 https:\/\/registry\.npmjs\.org\/ 变为 https:\/\/private\.example/);
    const after = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8"));
    assert.equal(after.plugins["@acme/demo"].version, "1.0.0");
    assert.equal(after.plugins["@acme/other"].version, "1.0.0");
  });

  it("M3-2.13 自动更新候选比当前版本多了 secrets 权限", async () => {
    await assertNotInstalled({ id: "@acme/demo", version: "2.0.0", permissions: ["secrets"] }, /新增权限：读取账号凭据/);
  });

  it("M3-2.14 自动更新候选新增了一个未安装的插件依赖", async () => {
    await assertNotInstalled({
      id: "@acme/demo",
      version: "2.0.0",
      plugin_dependencies: ["@acme/other"],
    }, /新增了未安装的插件依赖/);
  });

  it("M3-2.15 「仅无需重启的插件」策略下，候选版本要求重启内核", async () => {
    await assertNotInstalled({ id: "@acme/demo", version: "2.0.0", restart: "restart_kernel" }, /需要重启内核/);
  });

  it("M3-2.16 自动更新候选的 kind 与当前不同", async () => {
    await assertNotInstalled({ id: "@acme/demo", version: "2.0.0", kind: "app" }, /插件类型变了/);
  });
});

async function assertNotInstalled(plugin, pattern) {
  const root = await mkdtemp(join(tmpdir(), "regenic-update-"));
  const pluginDir = join(root, "plugins");
  await mkdir(pluginDir);
  await writeFile(join(pluginDir, ".cli-token"), "secret-token\n");
  const { seen, close } = await catalogServer(plugin);
  const held = await acquireLock(lockKey(pluginDir, "kernel"), "kernel");
  const lines = [];
  try {
    await pluginsCommand(["update", "--all"], {
      REGENIC_PLUGIN_DIR: pluginDir,
      REGENIC_API_URL: `http://127.0.0.1:${seen.port}`,
    }, outputOf(lines));
  } finally {
    await held.release();
    await close();
  }
  assert.match(lines.join(""), pattern);
  assert.equal(seen.methods.includes("POST"), false);
}

function catalogEntry(plugin) {
  return {
    id: plugin.id,
    version: plugin.version,
    kind: plugin.kind,
    releases: [{
      version: plugin.version,
      restart: plugin.restart,
      data_version: plugin.data_version,
      rollback: plugin.rollback,
      permissions: plugin.permissions,
      registry: plugin.registry,
      plugin_dependencies: plugin.plugin_dependencies,
    }],
  };
}

function catalogServer(plugin) {
  const seen = { methods: [], port: 0 };
  const server = createServer((request, response) => {
    seen.methods.push(request.method);
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/me/plugins/catalog") {
      response.end(JSON.stringify({ plugins: [catalogEntry(plugin)] }));
      return;
    }
    response.end(JSON.stringify({
      plugins: { "@acme/demo": { version: "1.0.0", enabled: true, data_version: 1 } },
    }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      seen.port = server.address().port;
      resolve({
        seen,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}
