import assert from "node:assert/strict";
import { createServer } from "node:http";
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
});
