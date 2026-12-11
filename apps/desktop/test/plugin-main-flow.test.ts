import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  PluginSystem,
  kernelRestartRequired,
  managedAppDirectoriesSync,
} from "@regenic/plugin-manager";
import {
  extensionPageUrl,
  installExtensionHost,
  listExtensions,
  noteKernelReady,
  stopExtensionHost,
  syncManagedExtensions,
} from "../src/main/extension-host.ts";
import { extensionNavLabel } from "../src/shared/extension-nav.ts";

async function insightsPackage(root: string): Promise<string> {
  const dir = join(root, "insights");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: "@regenicapi/regenic-insights",
    version: "1.0.0",
    main: "index.js",
    regenic: {
      plugin: true,
      kind: "app",
      legacyIds: ["bioby.insights"],
    },
  }));
  await writeFile(join(dir, "index.js"), "module.exports = {}\n");
  await writeFile(join(dir, "regenic-extension.json"), JSON.stringify({
    id: "bioby.insights",
    name: "观测统计",
    protocol: "1",
    start: { command: "node", args: ["server.cjs"] },
    subscribe: ["recipe"],
    pages: [{
      id: "main",
      nav_label: "统计",
      nav_labels: { en: "Insights" },
      path: "/",
    }],
  }));
  await writeFile(join(dir, "server.cjs"), `
    const http = require("node:http");
    http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/health")) {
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

async function listenKernel(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    if (request.method === "PUT" && request.url?.startsWith("/v1/me/extensions/")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    if (request.method === "DELETE" && request.url?.startsWith("/v1/me/extensions/")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function waitUntilReady(id: string) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const item = listExtensions().find((extension) => extension.id === id);
    if (item?.status === "ready") return item;
    if (item?.status === "unavailable") {
      throw new Error(item.reason ?? "unavailable");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`extension did not become ready: ${JSON.stringify(listExtensions())}`);
}

describe("plugin main flows", () => {
  after(async () => {
    await stopExtensionHost();
  });

  it("M2-8 安装 Insights 不重启内核，侧栏出现且页面能打开", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-insights-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const system = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    const kernel = await listenKernel();
    try {
      const source = await insightsPackage(root);
      const entry = await system.installFromDirectory(source, "copy");
      assert.equal(entry.kind, "app");
      assert.equal(kernelRestartRequired(entry), false);
      assert.deepEqual(
        managedAppDirectoriesSync(pluginDir).map((item) => item.id),
        ["@regenicapi/regenic-insights"],
      );

      installExtensionHost({
        getWindow: () => null,
        getOrigin: () => kernel.origin,
        getPersonalKey: () => "test-key",
        getDataRoot: () => dataRoot,
        getPluginDir: () => pluginDir,
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      const listed = await waitUntilReady("bioby.insights");
      assert.equal(listed.managed, true);
      assert.equal(listed.pages.length, 1);
      assert.equal(extensionNavLabel(listed.pages[0]?.label, listed.pages[0]?.labels, "zh"), "统计");
      assert.equal(extensionNavLabel(listed.pages[0]?.label, listed.pages[0]?.labels, "en"), "Insights");

      const pageUrl = extensionPageUrl("bioby.insights", "main");
      assert.ok(pageUrl);
      const page = await fetch(pageUrl);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Insights/);
    } finally {
      await stopExtensionHost();
      await kernel.close();
      system.close();
    }
  });

  it("内核已托管后，再装上的应用插件同步进侧栏", async () => {
    let apps: unknown[] = [];
    let failNext = false;
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/me/extensions") {
        if (failNext) {
          failNext = false;
          response.writeHead(500);
          response.end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ host: "kernel", apps }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      installExtensionHost({
        getWindow: () => null,
        getOrigin: () => `http://127.0.0.1:${port}`,
        getPersonalKey: () => "test-key",
        getDataRoot: () => "/tmp",
        getPluginDir: () => "/tmp",
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      assert.equal(listExtensions().length, 0);

      apps = [{
        id: "bioby.insights",
        name: "观测统计",
        status: "ready",
        protocol: "1",
        port: 54321,
        page_secret: "secret",
        directory: "/tmp/insights",
        managed: true,
        subscribe: ["recipe"],
        pages: [{
          id: "main",
          nav_label: "统计",
          nav_labels: { en: "Insights", zh: "统计" },
          path: "/",
        }],
      }];
      await syncManagedExtensions();
      const listed = listExtensions().find((item) => item.id === "bioby.insights");
      assert.equal(listed?.status, "ready");
      assert.equal(listed?.pages[0]?.id, "main");
      assert.equal(
        extensionNavLabel(listed?.pages[0]?.label, listed?.pages[0]?.labels, "zh"),
        "统计",
      );

      failNext = true;
      await syncManagedExtensions();
      assert.equal(listExtensions().some((item) => item.id === "bioby.insights"), true);
    } finally {
      await stopExtensionHost();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("兜底宿主使用和内核相同的数据目录，就绪后通知内核", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-data-"));
    const store = join(root, "store");
    const pluginDir = join(store, "plugins");
    const dataRoot = join(store, "extensions");
    await mkdir(pluginDir, { recursive: true });
    await mkdir(dataRoot, { recursive: true });
    const system = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    const hosted: Array<{ id?: string; status?: string }> = [];
    const server = createServer((request, response) => {
      if (request.method === "PUT" && request.url?.startsWith("/v1/me/extensions/")) {
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === "POST" && request.url === "/v1/me/extensions/hosted") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          hosted.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: string; status?: string });
          response.writeHead(204);
          response.end();
        });
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await system.installFromDirectory(await insightsPackage(root), "copy");
      installExtensionHost({
        getWindow: () => null,
        getOrigin: () => `http://127.0.0.1:${port}`,
        getPersonalKey: () => "test-key",
        getDataRoot: () => store,
        getPluginDir: () => pluginDir,
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      await waitUntilReady("bioby.insights");
      const encoded = join(store, "extensions", "@regenicapi__regenic-insights");
      assert.equal(existsSync(encoded), true);
      assert.equal(existsSync(join(store, "extensions", "bioby.insights")), false);
      const deadline = Date.now() + 2_000;
      while (!hosted.some((item) => item.status === "ready") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(hosted, [{ id: "@regenicapi/regenic-insights", status: "ready" }]);
    } finally {
      await stopExtensionHost();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
      system.close();
    }
  });
});
