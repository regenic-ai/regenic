const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { mkdtemp, mkdir, readdir, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { acquireLock, lockKey } = require("@regenic/plugin-manager");
const { planPluginSync, pluginsCommand, renderPluginManifest, searchPlugins } = require("../dist/commands/plugins.js");

async function listen() {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({
      url: request.url,
      method: request.method,
      token: request.headers["x-regenic-cli-token"],
    });
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/me/plugins/state") {
      response.end(JSON.stringify({
        plugins: { "@acme/demo": { version: "1.0.0", enabled: true } },
      }));
      return;
    }
    response.end(JSON.stringify({ version: "1.2.0" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, seen, port: server.address().port };
}

describe("plugins command talks to the running kernel", () => {
  it("sends the cli token from the plugin directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-online-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    await writeFile(join(pluginDir, ".cli-token"), "secret-token\n");
    const { server, seen, port } = await listen();
    const held = await acquireLock(lockKey(pluginDir, "kernel"), "kernel");
    const lines = [];
    try {
      const env = {
        REGENIC_PLUGIN_DIR: pluginDir,
        REGENIC_API_URL: `http://127.0.0.1:${port}`,
      };
      await pluginsCommand(["list"], env, { write(line) { lines.push(line); } });
      await pluginsCommand(["install", "--dir", join(root, "pkg")], env, { write(line) { lines.push(line); } });
    } finally {
      await held.release();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.equal(seen[0].token, "secret-token");
    assert.equal(seen[0].url, "/v1/me/plugins/state");
    assert.equal(seen[1].method, "POST");
    assert.equal(seen[1].url, "/v1/admin/plugins/install-directory");
    assert.equal(seen[1].token, "secret-token");
    assert.equal(lines[0], "@acme/demo\t1.0.0\tenabled\n");
    assert.equal(lines[1], "installed 1.2.0 (copy)\n");
  });

  it("does not call the kernel when it is not running", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-down-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    const { server, seen, port } = await listen();
    try {
      await assert.rejects(
        pluginsCommand(["list"], {
          REGENIC_PLUGIN_DIR: pluginDir,
          REGENIC_API_URL: `http://127.0.0.1:${port}`,
        }, { write() {} }),
        /--offline/,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    assert.equal(seen.length, 0);
  });

  it("searches, exports and plans a manifest sync", async () => {
    const found = searchPlugins([
      { id: "@regenic/feishu-connector", name: "飞书", description: "同步飞书会话", keywords: ["feishu"], version: "0.1.0", legacy_ids: ["@regenicapi/feishu-connector"] },
      { id: "@regenicapi/dsh-connector", name: "DSH", description: "命令行", keywords: [], version: "0.1.0" },
    ], "@regenicapi/feishu-connector");
    assert.deepEqual(found.map((plugin) => plugin.id), ["@regenic/feishu-connector"]);

    const manifest = renderPluginManifest({
      "@acme/demo": {
        version: "1.0.0",
        enabled: true,
        source: { type: "npm", mode: "copy", registry: "https://registry.npmjs.org/" },
        release_integrity: "sha512-from-market",
      },
      "@acme/local": { version: "1.2.0", enabled: false, source: { mode: "link", path: "/opt/acme" } },
    });
    assert.equal(manifest.mode, "record");
    assert.deepEqual(manifest.plugins["@acme/local"], { dir: "/opt/acme", mode: "link", enabled: false });
    assert.equal(manifest.lock["@acme/demo"].integrity, "sha512-from-market");
    assert.equal(manifest.lock["@acme/local"], undefined);

    const plan = planPluginSync({
      plugins: {
        "@acme/demo": "1.1.0",
        "@acme/new": "0.3.0",
        "@acme/same": "1.0.0",
      },
    }, {
      "@acme/demo": { version: "1.0.0" },
      "@acme/same": { version: "1.0.0" },
      "@acme/extra": { version: "2.0.0" },
    }, true);
    assert.deepEqual(plan.install, ["@acme/new 0.3.0"]);
    assert.deepEqual(plan.update, ["@acme/demo 1.0.0 → 1.1.0"]);
    assert.deepEqual(plan.remove, ["@acme/extra"]);

    const renamed = planPluginSync({
      plugins: { "@regenicapi/feishu-connector": "0.1.0" },
    }, {
      "@regenic/feishu-connector": {
        version: "0.1.0",
        aliases: ["@regenicapi/feishu-connector"],
      },
    }, true);
    assert.deepEqual(renamed.install, []);
    assert.deepEqual(renamed.update, []);
    assert.deepEqual(renamed.remove, []);
  });

  it("search, export, stats, update and sync call the running kernel", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-sync-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    await writeFile(join(pluginDir, ".cli-token"), "secret-token\n");
    const manifestPath = join(root, "regenic-plugins.json");
    await writeFile(manifestPath, JSON.stringify({
      plugins: { "@acme/demo": "1.1.0", "@acme/fresh": "0.2.0" },
    }));
    const seen = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({
          url: request.url,
          method: request.method,
          body: Buffer.concat(chunks).toString(),
        });
        response.setHeader("content-type", "application/json");
        if (request.url === "/v1/me/plugins/catalog") {
          response.end(JSON.stringify({
            plugins: [
              { id: "@acme/demo", name: "Demo", description: "fixture market", keywords: ["demo"], version: "1.1.0" },
              { id: "@acme/other", name: "Other", description: "", keywords: [], version: "2.0.0" },
            ],
          }));
          return;
        }
        if (request.url === "/v1/me/plugins/state") {
          response.end(JSON.stringify({
            plugins: {
              "@acme/demo": { version: "1.0.0", enabled: true, source: { mode: "copy", registry: "https://registry.npmjs.org/" } },
              "@acme/kept": { version: "0.9.0", enabled: false, uninstalled: true },
            },
          }));
          return;
        }
        if (request.url === "/v1/me/plugins/manifest") {
          response.end(JSON.stringify({
            format: 1,
            mode: "record",
            source: null,
            plugins: { "@acme/demo": { version: "1.0.0", enabled: true } },
            lock: {
              "@acme/demo": {
                version: "1.0.0",
                registry: "https://registry.npmjs.org/",
                integrity: "sha512-from-market",
                deps_integrity: null,
              },
            },
          }));
          return;
        }
        response.end(JSON.stringify({ version: "1.1.0" }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const held = await acquireLock(lockKey(pluginDir, "kernel"), "kernel");
    const lines = [];
    const stdout = { write(line) { lines.push(line); } };
    const env = { REGENIC_PLUGIN_DIR: pluginDir, REGENIC_API_URL: `http://127.0.0.1:${server.address().port}` };
    try {
      await pluginsCommand(["search", "Demo"], env, stdout);
      await pluginsCommand(["export"], env, stdout);
      await pluginsCommand(["stats"], env, stdout);
      await pluginsCommand(["update", "--all"], env, stdout);
      const beforeSync = seen.length;
      await pluginsCommand(["sync", manifestPath], env, stdout);
      const previewPosts = seen.slice(beforeSync).filter((item) => item.method === "POST");
      await pluginsCommand(["sync", manifestPath, "--yes"], env, stdout);
      assert.equal(previewPosts.length, 0);
    } finally {
      await held.release();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.equal(lines[0], "@acme/demo\t1.1.0\tDemo\n");
    assert.match(lines[1], /"mode": "record"/);
    assert.match(lines[1], /"@acme\/demo"/);
    assert.equal(lines[2], "enabled 1\ndisabled 0\nretained 1\n");
    assert.equal(lines[3], "updated @acme/demo 1.1.0\n");
    const update = seen.find((item) => item.url === "/v1/admin/plugins/install" && item.body.includes("1.1.0"));
    assert.equal(update.method, "POST");
    assert.match(lines.join(""), /将要安装：\s+@acme\/fresh 0\.2\.0/);
    assert.match(lines.join(""), /将要更新：\s+@acme\/demo 1\.0\.0 → 1\.1\.0/);
    const installs = seen.filter((item) => item.method === "POST" && item.url === "/v1/admin/plugins/install");
    assert.equal(installs.length, 3);
    assert.equal(installs.filter((item) => item.body.includes("@acme/fresh")).length, 1);
  });

  it("M3-3.09 内核运行时执行 sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-m309-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    await writeFile(join(pluginDir, ".cli-token"), "secret-token\n");
    const manifestPath = join(root, "regenic-plugins.json");
    await writeFile(manifestPath, JSON.stringify({ plugins: { "@acme/demo": "1.1.0" } }));
    const seen = [];
    const server = createServer((request, response) => {
      request.on("data", () => {});
      request.on("end", () => {
        seen.push({ url: request.url, method: request.method });
        response.setHeader("content-type", "application/json");
        if (request.url === "/v1/me/plugins/state") {
          response.end(JSON.stringify({
            plugins: { "@acme/demo": { version: "1.0.0", enabled: true } },
          }));
          return;
        }
        response.end(JSON.stringify({ version: "1.1.0" }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const held = await acquireLock(lockKey(pluginDir, "kernel"), "kernel");
    const lines = [];
    try {
      await pluginsCommand(["sync", manifestPath, "--yes"], {
        REGENIC_PLUGIN_DIR: pluginDir,
        REGENIC_API_URL: `http://127.0.0.1:${server.address().port}`,
      }, { write(line) { lines.push(line); } });
    } finally {
      await held.release();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.equal(seen.some((item) => item.method === "POST" && item.url === "/v1/admin/plugins/install"), true);
    assert.equal(lines.join("").includes("离线"), false);
  });

  it("M3-3.13 search 一个只存在于夹具市场的名称", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-m313-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    await writeFile(join(pluginDir, ".cli-token"), "secret-token\n");
    const server = createServer((request, response) => {
      request.on("data", () => {});
      request.on("end", () => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          plugins: [
            { id: "@acme/crm-sync", name: "Acme CRM 同步", description: "同步 CRM 订单。", keywords: ["crm"], version: "1.0.0" },
          ],
        }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const held = await acquireLock(lockKey(pluginDir, "kernel"), "kernel");
    const lines = [];
    try {
      await pluginsCommand(["search", "Acme CRM"], {
        REGENIC_PLUGIN_DIR: pluginDir,
        REGENIC_API_URL: `http://127.0.0.1:${server.address().port}`,
      }, { write(line) { lines.push(line); } });
    } finally {
      await held.release();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.match(lines.join(""), /@acme\/crm-sync/);
  });

  it("M3-3.14 内核未运行、不加 --offline 执行 sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-m314-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    await writeFile(join(pluginDir, "keep.txt"), "unchanged\n");
    const manifestPath = join(root, "regenic-plugins.json");
    await writeFile(manifestPath, JSON.stringify({ plugins: { "@acme/demo": "1.0.0" } }));
    await assert.rejects(
      pluginsCommand(["sync", manifestPath], { REGENIC_PLUGIN_DIR: pluginDir }, { write() {} }),
      /--offline/,
    );
    assert.deepEqual(await readdir(pluginDir), ["keep.txt"]);
  });

  it("M3-3.02 非交互 sync，清单里有一个 data_version 变化的更新", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-m302-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    await writeFile(join(pluginDir, ".cli-token"), "secret-token\n");
    const manifestPath = join(root, "regenic-plugins.json");
    await writeFile(manifestPath, JSON.stringify({
      plugins: { "@acme/demo": { version: "1.1.0", data_version: 2 } },
    }));
    const seen = [];
    const server = createServer((request, response) => {
      request.on("data", () => {});
      request.on("end", () => {
        seen.push(request.method);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          plugins: { "@acme/demo": { version: "1.0.0", enabled: true, data_version: 1 } },
        }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const held = await acquireLock(lockKey(pluginDir, "kernel"), "kernel");
    const lines = [];
    let code = 0;
    try {
      code = await pluginsCommand(["sync", manifestPath, "--non-interactive"], {
        REGENIC_PLUGIN_DIR: pluginDir,
        REGENIC_API_URL: `http://127.0.0.1:${server.address().port}`,
      }, { write(line) { lines.push(line); } });
    } finally {
      await held.release();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.equal(code, 2);
    assert.match(lines.join(""), /@acme\/demo 会转换数据 1 → 2/);
    assert.equal(seen.includes("POST"), false);
  });

  it("M3-3.05 内核未运行时执行 sync --offline", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-m305-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    const current = join(root, "v1");
    const next = join(root, "v2");
    await mkdir(current);
    await mkdir(next);
    await writeFile(join(current, "package.json"), JSON.stringify({
      name: "@acme/demo", version: "1.0.0", regenic: { plugin: true, kind: "connector", data_version: 1 },
    }));
    await writeFile(join(next, "package.json"), JSON.stringify({
      name: "@acme/demo", version: "1.1.0", regenic: { plugin: true, kind: "connector", data_version: 1 },
    }));
    const manifestPath = join(root, "regenic-plugins.json");
    await writeFile(manifestPath, JSON.stringify({
      plugins: { "@acme/demo": { dir: next, mode: "copy" } },
    }));
    const lines = [];
    const env = { REGENIC_PLUGIN_DIR: pluginDir, HOME: root };
    await pluginsCommand(["install", "--dir", current, "--offline"], env, { write() {} });
    await pluginsCommand(["sync", manifestPath, "--offline", "--yes"], env, { write(line) { lines.push(line); } });
    assert.match(lines[0], /^离线模式/);
    const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8"));
    const entry = state.plugins["@acme/demo"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.pending.to, "1.1.0");
  });

  it("M3-3.08 离线模式执行回滚或 --purge-data", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-plugins-m308-"));
    const pluginDir = join(root, "plugins");
    await mkdir(pluginDir);
    await assert.rejects(
      pluginsCommand(["uninstall", "@acme/demo", "--purge-data", "--offline"], {
        REGENIC_PLUGIN_DIR: pluginDir,
      }, { write() {} }),
      /需要运行中的内核/,
    );
    await assert.rejects(
      pluginsCommand(["rollback", "@acme/demo", "--offline"], {
        REGENIC_PLUGIN_DIR: pluginDir,
      }, { write() {} }),
      /需要运行中的内核/,
    );
  });
});
