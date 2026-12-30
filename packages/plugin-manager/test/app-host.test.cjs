const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { mkdir, mkdtemp, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const {
  AppProcessHost,
  PluginSystem,
  appLoopbackUrl,
  kernelRestartRequired,
  waitForAppHealth,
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
    const host = new AppProcessHost({
      pluginDir,
      dataRoot,
      origin: "http://127.0.0.1:9",
      nodeBinary: process.execPath,
      onRegister: (app) => registered.push(app.id),
    });
    try {
      const entry = await system.installFromDirectory(await appPackage(root), "copy");
      assert.equal(entry.kind, "app");
      assert.equal(kernelRestartRequired(entry), false);
      await host.sync();
      const ready = await waitUntilReady(host, "bioby.insights");
      assert.equal(ready.managed, true);
      assert.equal(Object.hasOwn(ready, "data_dir"), false);
      assert.deepEqual(registered, ["bioby.insights"]);
      assert.equal(host.rememberOutgoing("missing", [{ client_id: "c1", text: "没有" }]), false);
      assert.equal(host.rememberOutgoing("bioby.insights", [
        { client_id: "c1", text: "还在" },
      ]), true);
      const journal = readFileSync(
        join(dataRoot, "extensions", "bioby.insights", "outgoing.jsonl"),
        "utf8",
      );
      assert.equal(journal.trim(), JSON.stringify({ client_id: "c1", text: "还在" }));
      const pageUrl = appLoopbackUrl(ready.port, "/");
      assert.ok(pageUrl);
      const page = await fetch(pageUrl);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Insights/);
    } finally {
      await host.stop();
      await system.close();
    }
  });

  it("keeps a live app that starts listening after the old five-second window", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-host-slow-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const dir = join(pluginDir, "slow");
    await mkdir(dir);
    await writeFile(join(dir, "regenic-extension.json"), JSON.stringify({
      id: "regenic.slow",
      name: "慢启动",
      protocol: "1",
      start: { command: "node", args: ["server.cjs"] },
      subscribe: ["message"],
      pages: [{ id: "chat", nav_label: "助手", path: "/" }],
    }));
    await writeFile(join(dir, "server.cjs"), `
      const http = require("node:http");
      setTimeout(() => {
        http.createServer((req, res) => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("ok");
        }).listen(Number(process.env.PORT), "127.0.0.1");
      }, 6000);
    `);
    const host = new AppProcessHost({
      pluginDir,
      dataRoot,
      origin: "http://127.0.0.1:9",
      nodeBinary: process.execPath,
      extraDirectories: [pluginDir],
    });
    try {
      await host.sync();
      const deadline = Date.now() + 12_000;
      let item = host.get("regenic.slow");
      while (Date.now() < deadline && item?.status === "starting") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        item = host.get("regenic.slow");
      }
      assert.equal(item?.status, "ready");
    } finally {
      await host.stop();
    }
  });
});

describe("waitForAppHealth", () => {
  it("returns ready as soon as the probe succeeds", async () => {
    let calls = 0;
    const result = await waitForAppHealth({
      alive: () => true,
      probe: async () => {
        calls += 1;
        return calls >= 3;
      },
      intervalMs: 1,
      deadlineMs: 1_000,
    });
    assert.equal(result, "ready");
    assert.equal(calls, 3);
  });

  it("times out only after the start window, and reports an exit without waiting it out", async () => {
    const started = Date.now();
    const timedOut = await waitForAppHealth({
      alive: () => true,
      probe: async () => false,
      intervalMs: 5,
      deadlineMs: 40,
    });
    assert.equal(timedOut, "timeout");
    assert.equal(Date.now() - started >= 40, true);

    let alive = true;
    const exited = await waitForAppHealth({
      alive: () => alive,
      probe: async () => {
        alive = false;
        return false;
      },
      intervalMs: 5,
      deadlineMs: 5_000,
    });
    assert.equal(exited, "exited");
  });
});
