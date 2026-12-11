const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const { mkdir, mkdtemp, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const {
  AppProcessHost,
  PluginSystem,
  appLoopbackUrl,
  kernelRestartRequired,
} = require("../dist");

async function appPackage(root) {
  const dir = join(root, "insights");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: "@regenicapi/regenic-insights",
    version: "1.0.0",
    main: "index.js",
    regenic: { plugin: true, kind: "app", legacyIds: ["bioby.insights"] },
  }));
  await writeFile(join(dir, "index.js"), "module.exports = {}\n");
  await writeFile(join(dir, "regenic-extension.json"), JSON.stringify({
    id: "bioby.insights",
    name: "观测统计",
    protocol: "1",
    start: { command: "node", args: ["server.cjs"] },
    subscribe: ["recipe"],
    pages: [{ id: "main", nav_label: "统计", path: "/" }],
  }));
  await writeFile(join(dir, "server.cjs"), `
    const http = require("node:http");
    http.createServer((req, res) => {
      if ((req.url ?? "/").startsWith("/health")) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>Insights</body></html>");
    }).listen(Number(process.env.PORT), "127.0.0.1");
  `);
  return dir;
}

async function waitUntilReady(host, id) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const item = host.get(id);
    if (item?.status === "ready") return item;
    if (item?.status === "unavailable") {
      throw new Error(item.reason ?? "unavailable");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`app did not become ready: ${JSON.stringify(host.list())}`);
}

describe("AppProcessHost", () => {
  it("starts a managed app plugin on loopback without a desktop host", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-host-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const system = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    const registered = [];
    const readyPlugins = [];
    const host = new AppProcessHost({
      pluginDir,
      dataRoot,
      origin: "http://127.0.0.1:9",
      nodeBinary: process.execPath,
      onRegister: (app) => registered.push(app.id),
      onReady: (pluginId) => readyPlugins.push(pluginId),
    });
    try {
      const entry = await system.installFromDirectory(await appPackage(root), "copy");
      assert.equal(entry.kind, "app");
      assert.equal(kernelRestartRequired(entry), false);
      await host.sync();
      const ready = await waitUntilReady(host, "bioby.insights");
      assert.equal(ready.managed, true);
      assert.deepEqual(registered, ["bioby.insights"]);
      assert.deepEqual(readyPlugins, ["@regenicapi/regenic-insights"]);
      assert.equal(existsSync(join(dataRoot, "@regenicapi__regenic-insights")), true);
      assert.equal(existsSync(join(dataRoot, "extensions", "bioby.insights")), false);
      const pageUrl = appLoopbackUrl(ready.port, "/");
      assert.ok(pageUrl);
      const page = await fetch(pageUrl);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Insights/);

      await system.uninstall("@regenicapi/regenic-insights", false);
      await host.sync();
      assert.equal(host.get("bioby.insights"), null);
    } finally {
      await host.stop();
      await system.close();
    }
  });

  it("uses an existing legacy data directory and restarts a link update in place", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-host-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(join(dataRoot, "bioby.insights"), { recursive: true });
    await writeFile(join(dataRoot, "bioby.insights", "marker.txt"), "kept");
    const system = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    const readyPlugins = [];
    const host = new AppProcessHost({
      pluginDir,
      dataRoot,
      origin: "http://127.0.0.1:9",
      nodeBinary: process.execPath,
      onReady: (pluginId) => readyPlugins.push(pluginId),
    });
    try {
      const source = await appPackage(root);
      await system.start();
      await system.installFromDirectory(source, "link");
      assert.equal((await system.list())["@regenicapi/regenic-insights"].data_id, "bioby.insights");
      await host.sync();
      await waitUntilReady(host, "bioby.insights");
      assert.equal(readFileSync(join(dataRoot, "bioby.insights", "marker.txt"), "utf8"), "kept");
      assert.equal(existsSync(join(dataRoot, "extensions", "bioby.insights")), false);
      const pkgPath = join(source, "package.json");
      const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
      pkg.version = "1.1.0";
      await writeFile(pkgPath, JSON.stringify(pkg));
      await system.installFromDirectory(source, "link");
      await host.sync();
      await waitUntilReady(host, "bioby.insights");
      assert.deepEqual(readyPlugins, ["@regenicapi/regenic-insights", "@regenicapi/regenic-insights"]);
      const journal = JSON.parse(await readFile(
        join(pluginDir, "journal", `${encodeURIComponent("@regenicapi/regenic-insights")}.json`),
        "utf8",
      ));
      assert.equal(journal.phase, "migrated");
    } finally {
      await host.stop();
      await system.close();
    }
  });

  it("puts the previous copy back and starts it when a same-version update never stays up", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-host-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const system = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    let failed = Promise.resolve();
    const host = new AppProcessHost({
      pluginDir,
      dataRoot,
      origin: "http://127.0.0.1:9",
      nodeBinary: process.execPath,
      onFailed: (pluginId) => {
        failed = (async () => {
          await system.noteHostedFailed(pluginId);
          await host.sync();
        })();
      },
    });
    try {
      const source = await appPackage(root);
      await writeFile(join(source, "build.txt"), "good");
      await system.start();
      await system.installFromDirectory(source, "copy");
      await system.noteStable();
      await host.sync();
      await waitUntilReady(host, "bioby.insights");

      const broken = await appPackage(join(root, "broken"));
      const extension = JSON.parse(await readFile(join(broken, "regenic-extension.json"), "utf8"));
      extension.subscribe = [];
      await writeFile(join(broken, "regenic-extension.json"), JSON.stringify(extension));
      await writeFile(join(broken, "build.txt"), "bad");
      await system.installFromDirectory(broken, "copy");
      const versionDir = join(pluginDir, "@regenicapi__regenic-insights", "1.0.0");
      assert.equal(await readFile(join(versionDir, "build.txt"), "utf8"), "bad");
      await host.sync();
      await failed;
      await waitUntilReady(host, "bioby.insights");
      assert.equal(await readFile(join(versionDir, "build.txt"), "utf8"), "good");
      assert.equal(existsSync(`${versionDir}.previous`), false);
      assert.equal((await system.list())["@regenicapi/regenic-insights"].version, "1.0.0");
    } finally {
      await host.stop();
      await system.close();
    }
  });
});
