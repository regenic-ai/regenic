import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  PluginSystem,
  kernelRestartRequired,
  managedAppDirectoriesSync,
} from "@regenic/plugin-manager";
import {
  extensionPageUrl,
  installExtensionHost,
  listExtensions,
  saveExtensionOutgoing,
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
    if (request.method === "GET" && request.url === "/v1/me/extensions") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ host: "none", apps: [] }));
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

async function outboxPackage(root: string): Promise<string> {
  const dir = join(root, "agent");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: "@regenicapi/regenic-agent",
    version: "1.0.0",
    main: "index.js",
    regenic: { plugin: true, kind: "app" },
  }));
  await writeFile(join(dir, "index.js"), "module.exports = {}\n");
  await writeFile(join(dir, "regenic-extension.json"), JSON.stringify({
    id: "regenic.agent",
    name: "个人代理",
    protocol: "1",
    start: { command: "node", args: ["server.cjs"] },
    subscribe: ["recipe"],
    pages: [{ id: "main", nav_label: "个人代理", path: "/" }],
  }));
  await writeFile(join(dir, "server.cjs"), `
    const { createServer } = require("node:http");
    const { readFileSync, writeFileSync, existsSync } = require("node:fs");
    const { join } = require("node:path");
    const file = join(process.env.REGENIC_EXTENSION_DATA_DIR, "outbox.json");
    const read = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    createServer((req, res) => {
      if ((req.url ?? "").startsWith("/health")) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ messages: read(), port: Number(process.env.PORT) }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          const messages = read();
          if (!messages.some((item) => item.client_id === parsed.client_id)) {
            messages.push({ client_id: parsed.client_id, text: parsed.text, seq: messages.length + 1 });
            writeFileSync(file, JSON.stringify(messages));
          }
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ messages }));
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("ok");
    }).listen(Number(process.env.PORT), "127.0.0.1");
  `);
  return dir;
}

describe("plugin main flows", () => {
  const previousDatabase = process.env.REGENIC_DATABASE;
  const previousPluginData = process.env.REGENIC_PLUGIN_DATA_ROOT;
  before(() => {
    delete process.env.REGENIC_DATABASE;
    delete process.env.REGENIC_PLUGIN_DATA_ROOT;
  });
  after(() => {
    if (previousDatabase === undefined) delete process.env.REGENIC_DATABASE;
    else process.env.REGENIC_DATABASE = previousDatabase;
    if (previousPluginData === undefined) delete process.env.REGENIC_PLUGIN_DATA_ROOT;
    else process.env.REGENIC_PLUGIN_DATA_ROOT = previousPluginData;
  });

  it("asks the kernel to store outgoing messages without a data directory", async () => {
    let body = "";
    let personalKey: string | undefined;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        body = Buffer.concat(chunks).toString();
        personalKey = typeof request.headers["x-regenic-personal-key"] === "string"
          ? request.headers["x-regenic-personal-key"]
          : undefined;
        assert.equal(request.method, "POST");
        assert.equal(request.url, "/v1/me/extensions/regenic.agent/outgoing");
        response.writeHead(204);
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await saveExtensionOutgoing("", {
        id: "regenic.agent",
        origin: `http://127.0.0.1:${port}`,
        key: "test-key",
      }, [{ client_id: "c1", text: "交给内核" }]);
      assert.deepEqual(JSON.parse(body), {
        messages: [{ client_id: "c1", text: "交给内核" }],
      });
      assert.equal(personalKey, "test-key");
      assert.equal(body.includes("data_dir"), false);
      await saveExtensionOutgoing("", {
        id: "regenic.agent",
        origin: `http://127.0.0.1:${port}`,
        key: null,
      }, [{ client_id: "c2", text: "回环可以不带钥匙" }]);
      assert.equal(personalKey, undefined);
      assert.deepEqual(JSON.parse(body), {
        messages: [{ client_id: "c2", text: "回环可以不带钥匙" }],
      });
      await assert.rejects(
        () => saveExtensionOutgoing("", {
          id: "regenic.agent",
          origin: "https://kernel.example.com",
          key: null,
        }, [{ client_id: "c3", text: "远程必须带钥匙" }]),
        /没有可以保存消息的应用目录/,
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("does not hang when the kernel accepts outgoing messages and never answers", async () => {
    const server = createServer(() => {
      // Leave the request open so a missing timeout would stall the app page.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const started = Date.now();
      await assert.rejects(
        () => saveExtensionOutgoing("", {
          id: "regenic.agent",
          origin: `http://127.0.0.1:${port}`,
          key: "test-key",
        }, [{ client_id: "c4", text: "核心不回" }]),
        /没有可以保存消息的应用目录/,
      );
      assert.ok(Date.now() - started >= 10_000);
      assert.ok(Date.now() - started < 20_000);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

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

  it("starts a hosted app on the kernel data directory and keeps saved boards", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-kernel-data-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    const kernelData = join(dataRoot, "extensions", "extensions", "bioby.insights");
    await mkdir(pluginDir);
    await mkdir(kernelData, { recursive: true });
    await writeFile(join(kernelData, "boards.json"), "{\"kept\":true}");
    const system = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    const kernel = await listenKernel();
    try {
      const source = await insightsPackage(root);
      await writeFile(join(source, "server.cjs"), `
        const http = require("node:http");
        const { readFileSync } = require("node:fs");
        const { join } = require("node:path");
        http.createServer((req, res) => {
          const url = req.url ?? "/";
          if (url.startsWith("/health")) {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(readFileSync(join(process.env.REGENIC_EXTENSION_DATA_DIR, "boards.json"), "utf8"));
        }).listen(Number(process.env.PORT), "127.0.0.1");
      `);
      await system.installFromDirectory(source, "copy");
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
      await waitUntilReady("bioby.insights");
      const pageUrl = extensionPageUrl("bioby.insights", "main");
      assert.ok(pageUrl);
      const page = await fetch(pageUrl);
      assert.equal(page.status, 200);
      assert.equal(await page.text(), "{\"kept\":true}");
      assert.equal(existsSync(join(dataRoot, "extensions", "bioby.insights", "boards.json")), false);
    } finally {
      await stopExtensionHost();
      await kernel.close();
      system.close();
    }
  });

  it("hosts a local dashboard against a remote SQLite kernel origin", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-remote-insights-"));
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
      await system.installFromDirectory(source, "copy");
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
      assert.equal(listed.pages[0]?.id, "main");
      const pageUrl = extensionPageUrl("bioby.insights", "main");
      assert.ok(pageUrl);
      assert.match(pageUrl, /^http:\/\/127\.0\.0\.1:/);
    } finally {
      await stopExtensionHost();
      await kernel.close();
      system.close();
    }
  });

  it("keeps an extension outbox when the desktop host restarts on a new port", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-outbox-"));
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
      const source = await outboxPackage(root);
      await system.installFromDirectory(source, "copy");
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
      await waitUntilReady("regenic.agent");
      const firstUrl = extensionPageUrl("regenic.agent", "main");
      assert.ok(firstUrl);
      const origin = new URL(firstUrl).origin;
      const saved = await fetch(`${origin}/api/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "还在", client_id: "c1" }),
      });
      assert.equal(saved.status, 201);

      await stopExtensionHost();
      await noteKernelReady();
      await waitUntilReady("regenic.agent");
      const secondUrl = extensionPageUrl("regenic.agent", "main");
      assert.ok(secondUrl);
      assert.notEqual(new URL(firstUrl).port, new URL(secondUrl).port);
      const state = await fetch(`${new URL(secondUrl).origin}/api/state`);
      assert.equal(state.status, 200);
      const body = await state.json();
      assert.equal(body.messages[0].client_id, "c1");
      assert.equal(body.messages[0].text, "还在");
      assert.equal(body.messages[0].seq, 1);
      assert.notEqual(body.port, Number(new URL(firstUrl).port));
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

      failNext = true;
      await noteKernelReady();
      const kept = listExtensions().find((item) => item.id === "bioby.insights");
      assert.equal(kept?.status, "ready");
      assert.equal(kept?.pages[0]?.id, "main");
    } finally {
      await stopExtensionHost();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("does not unregister kernel-hosted apps when the desktop host stops", async () => {
    const deleted: string[] = [];
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/me/extensions") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          host: "kernel",
          apps: [{
            id: "bioby.insights",
            name: "观测统计",
            status: "ready",
            protocol: "1",
            port: 54321,
            page_secret: "secret",
            directory: "/tmp/insights",
            managed: true,
            subscribe: ["recipe"],
          }],
        }));
        return;
      }
      if (request.method === "DELETE" && request.url?.startsWith("/v1/me/extensions/")) {
        deleted.push(request.url);
        response.writeHead(204);
        response.end();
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
      assert.equal(listExtensions().some((item) => item.id === "bioby.insights"), true);
      await stopExtensionHost();
      assert.deepEqual(deleted, []);
    } finally {
      await stopExtensionHost();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("does not hang noteKernelReady when the kernel accepts the extensions request and never answers", async () => {
    const server = createServer((_request, _response) => {
      // Leave the request open so a missing timeout would stall kernel startup.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const started = Date.now();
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
      assert.ok(Date.now() - started < 20_000);
      assert.equal(listExtensions().length, 0);
    } finally {
      await stopExtensionHost();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("does not start a second local app copy when the first loopback host probe fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-probe-fail-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const system = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(root, "versions.sqlite"),
    });
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/me/extensions") {
        response.writeHead(500);
        response.end();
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
        getDataRoot: () => dataRoot,
        getPluginDir: () => pluginDir,
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      assert.equal(listExtensions().some((item) => item.id === "bioby.insights"), false);
    } finally {
      await stopExtensionHost();
      system.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("retries a failed loopback host probe and still starts the local app", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-probe-retry-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const system = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(root, "versions.sqlite"),
    });
    let gets = 0;
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/me/extensions") {
        gets += 1;
        if (gets === 1) {
          response.writeHead(500);
          response.end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ host: "none", apps: [] }));
        return;
      }
      if (
        (request.method === "PUT" || request.method === "DELETE")
        && request.url?.startsWith("/v1/me/extensions/")
      ) {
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
    try {
      await system.installFromDirectory(await insightsPackage(root), "copy");
      installExtensionHost({
        getWindow: () => null,
        getOrigin: () => `http://127.0.0.1:${port}`,
        getPersonalKey: () => "test-key",
        getDataRoot: () => dataRoot,
        getPluginDir: () => pluginDir,
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      await waitUntilReady("bioby.insights");
      assert.equal(gets >= 2, true);
    } finally {
      await stopExtensionHost();
      system.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("does not hang noteKernelReady when extension registration never answers", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-register-hang-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const system = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(root, "versions.sqlite"),
    });
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/me/extensions") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ host: "none", apps: [] }));
        return;
      }
      if (request.method === "DELETE" && request.url?.startsWith("/v1/me/extensions/")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      // Leave PUT open so a missing timeout would stall kernel startup.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const started = Date.now();
    try {
      await system.installFromDirectory(await insightsPackage(root), "copy");
      installExtensionHost({
        getWindow: () => null,
        getOrigin: () => `http://127.0.0.1:${port}`,
        getPersonalKey: () => "test-key",
        getDataRoot: () => dataRoot,
        getPluginDir: () => pluginDir,
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      assert.ok(Date.now() - started < 20_000);
      assert.equal(listExtensions().find((item) => item.id === "bioby.insights")?.status, "unavailable");
    } finally {
      await stopExtensionHost();
      system.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("does not hang stopExtensionHost when extension unregister never answers", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-unregister-hang-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const system = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(root, "versions.sqlite"),
    });
    let deleteStarted = false;
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/me/extensions") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ host: "none", apps: [] }));
        return;
      }
      if (request.method === "PUT" && request.url?.startsWith("/v1/me/extensions/")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      if (request.method === "DELETE" && request.url?.startsWith("/v1/me/extensions/")) {
        deleteStarted = true;
      }
      // Leave DELETE open so a missing timeout would stall kernel switches.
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
        getDataRoot: () => dataRoot,
        getPluginDir: () => pluginDir,
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      await waitUntilReady("bioby.insights");
      const started = Date.now();
      await stopExtensionHost();
      assert.equal(deleteStarted, true);
      assert.ok(Date.now() - started >= 10_000);
      assert.ok(Date.now() - started < 20_000);
      assert.equal(listExtensions().length, 0);
    } finally {
      await stopExtensionHost();
      system.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("registers a local app with a loopback kernel that allows requests without a personal key", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-loopback-nokey-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const system = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(root, "versions.sqlite"),
    });
    let registered = false;
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/me/extensions") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ host: "none", apps: [] }));
        return;
      }
      if (request.method === "PUT" && request.url === "/v1/me/extensions/bioby.insights") {
        registered = request.headers["x-regenic-personal-key"] == null;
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
    try {
      await system.installFromDirectory(await insightsPackage(root), "copy");
      installExtensionHost({
        getWindow: () => null,
        getOrigin: () => `http://127.0.0.1:${port}`,
        getPersonalKey: () => null,
        getDataRoot: () => dataRoot,
        getPluginDir: () => pluginDir,
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      await waitUntilReady("bioby.insights");
      assert.equal(registered, true);
    } finally {
      await stopExtensionHost();
      system.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

  it("does not adopt kernel-hosted app ports from a non-loopback kernel origin", async () => {
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/me/extensions") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          host: "kernel",
          apps: [{
            id: "bioby.insights",
            name: "观测统计",
            status: "ready",
            protocol: "1",
            port: 54321,
            page_secret: "secret",
            directory: "/tmp/insights",
            managed: true,
            subscribe: ["recipe"],
          }],
        }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      installExtensionHost({
        getWindow: () => null,
        getOrigin: () => "https://kernel.example.com",
        getPersonalKey: () => "test-key",
        getDataRoot: () => "/tmp",
        getPluginDir: () => "/tmp",
        getLocale: () => "zh",
        nodeBinary: () => process.execPath,
        localKernel: () => true,
      });
      await noteKernelReady();
      assert.equal(listExtensions().some((item) => item.id === "bioby.insights"), false);
    } finally {
      await stopExtensionHost();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
    }
  });

});
