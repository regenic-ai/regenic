import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { c as createTar } from "tar";
import {
  PluginSystem,
  managedAppDirectoriesSync,
} from "@regenic/plugin-manager";
import {
  closeLocalAppPlugins,
  extractAppPackage,
  installLocalAppPlugin,
  installLocalAppPlugins,
  listLocalAppPlugins,
  localAppDataVersionsPath,
  openLocalAppPlugins,
  pickRelease,
  purgeUninstalledAppData,
  readLimited,
  uninstallLocalAppPlugin,
} from "../src/main/local-app-plugins.ts";
import { hostedAppDataDir, legacyDesktopAppDataDir } from "../src/main/app-data-dir.ts";

async function writeConnectorPackage(root: string, version: string): Promise<string> {
  const dir = join(root, `connector-${version}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: "@acme/demo",
    version,
    main: "index.js",
    regenic: {
      manifest_version: 2,
      kind: "connector",
      data_version: 1,
      rollback: "safe",
      contributes: { drivers: ["demo"] },
    },
  }));
  await writeFile(join(dir, "index.js"), "module.exports = {}\n");
  return dir;
}

async function writeAppPackage(root: string, version: string): Promise<string> {
  const dir = join(root, `insights-${version}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: "@regenicapi/regenic-insights",
    version,
    main: "index.js",
    regenic: {
      plugin: true,
      kind: "app",
      legacyIds: ["bioby.insights"],
    },
  }));
  await writeFile(join(dir, "index.js"), `module.exports = { version: ${JSON.stringify(version)} };\n`);
  await writeFile(join(dir, "regenic-extension.json"), JSON.stringify({
    id: "bioby.insights",
    name: "观测统计",
    protocol: "1",
    start: { command: "node", args: ["server.cjs"] },
    subscribe: ["recipe"],
    pages: [{ id: "main", nav_label: "统计", path: "/" }],
  }));
  await writeFile(join(dir, "server.cjs"), "module.exports = {}\n");
  return dir;
}

async function packAppArchive(root: string, files: Record<string, string>, links: Record<string, string> = {}): Promise<string> {
  const source = join(root, "archive-src");
  await mkdir(join(source, "package"), { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    const path = join(source, "package", name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, contents);
  }
  for (const [name, target] of Object.entries(links)) {
    await symlink(target, join(source, "package", name));
  }
  const archivePath = join(root, "package.tgz");
  await createTar({ gzip: true, file: archivePath, cwd: source }, ["package"]);
  return archivePath;
}

describe("local app plugins", () => {
  const previousDatabase = process.env.REGENIC_DATABASE;
  const previousPluginData = process.env.REGENIC_PLUGIN_DATA_ROOT;
  before(() => {
    delete process.env.REGENIC_DATABASE;
    delete process.env.REGENIC_PLUGIN_DATA_ROOT;
  });
  after(async () => {
    await closeLocalAppPlugins();
    if (previousDatabase === undefined) delete process.env.REGENIC_DATABASE;
    else process.env.REGENIC_DATABASE = previousDatabase;
    if (previousPluginData === undefined) delete process.env.REGENIC_PLUGIN_DATA_ROOT;
    else process.env.REGENIC_PLUGIN_DATA_ROOT = previousPluginData;
  });

  it("holds the plugin lock after the local app host starts", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-lock-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    await openLocalAppPlugins();
    const blocked = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "other.sqlite"),
      deployment: "local",
    });
    try {
      await assert.rejects(() => blocked.start("offline"));
    } finally {
      await blocked.close();
      await closeLocalAppPlugins();
    }
  });

  it("keeps going when another kernel already holds the plugin lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-lock-held-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const kernel = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "kernel.sqlite"),
      deployment: "local",
    });
    await kernel.start("kernel");
    const before = existsSync(join(pluginDir, "state.json"))
      ? await readFile(join(pluginDir, "state.json"), "utf8")
      : null;
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    let kernelOpen = true;
    try {
      assert.equal(await openLocalAppPlugins(), false);
      if (before != null) {
        assert.equal(await readFile(join(pluginDir, "state.json"), "utf8"), before);
      }
      await kernel.close();
      kernelOpen = false;
      assert.equal(await openLocalAppPlugins(), true);
    } finally {
      await closeLocalAppPlugins();
      if (kernelOpen) await kernel.close();
    }
  });

  it("still lists installed apps while another kernel holds the plugin lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-lock-list-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const installer = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(dataRoot, "plugin-data-versions.sqlite"),
      deployment: "local",
    });
    try {
      await installer.start("offline");
      await installer.installFromDirectory(await writeAppPackage(root, "1.0.0"), "copy");
    } finally {
      await installer.close();
    }
    const kernel = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "kernel.sqlite"),
      deployment: "local",
    });
    await kernel.start("kernel");
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    try {
      assert.equal(await openLocalAppPlugins(), false);
      const listed = await listLocalAppPlugins();
      assert.equal(listed["@regenicapi/regenic-insights"]?.kind, "app");
      assert.equal(listed["@regenicapi/regenic-insights"]?.version, "1.0.0");
    } finally {
      await closeLocalAppPlugins();
      await kernel.close();
    }
  });

  it("does not copy a live version database while another kernel holds the plugin lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-lock-versions-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    const database = join(root, "store", "regenic.db");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    await mkdir(join(root, "store"));
    const legacy = join(dataRoot, "plugin-data-versions.sqlite");
    const seed = new DatabaseSync(legacy);
    seed.exec("create table adopted_marker (id integer primary key)");
    seed.close();
    const kernel = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "kernel.sqlite"),
      deployment: "local",
    });
    await kernel.start("kernel");
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      database: () => database,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    try {
      assert.equal(await openLocalAppPlugins(), false);
      assert.equal(existsSync(join(root, "store", "plugin-data-versions.sqlite")), false);
    } finally {
      await closeLocalAppPlugins();
      await kernel.close();
    }
  });

  it("keeps the plugin data-version database beside the kernel database", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-versions-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    const database = join(root, "store", "regenic.db");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    await mkdir(join(root, "store"));
    const legacy = join(dataRoot, "plugin-data-versions.sqlite");
    const seed = new DatabaseSync(legacy);
    seed.exec("create table adopted_marker (id integer primary key)");
    seed.close();
    assert.equal(
      localAppDataVersionsPath(database, pluginDir),
      join(root, "store", "plugin-data-versions.sqlite"),
    );
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      database: () => database,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    try {
      assert.equal(await openLocalAppPlugins(), true);
      const canonical = join(root, "store", "plugin-data-versions.sqlite");
      assert.equal(existsSync(canonical), true);
      const copied = new DatabaseSync(canonical);
      try {
        assert.equal(
          copied.prepare("select name from sqlite_master where name = 'adopted_marker'").get() != null,
          true,
        );
      } finally {
        copied.close();
      }
    } finally {
      await closeLocalAppPlugins();
    }
  });

  it("activates an app update after the host starts", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-update-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const host = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(dataRoot, "plugin-data-versions.sqlite"),
      deployment: "local",
    });
    try {
      await host.start("offline");
      const first = await writeAppPackage(root, "1.0.0");
      await host.installFromDirectory(first, "copy");
      const second = await writeAppPackage(root, "1.0.1");
      await host.installFromDirectory(second, "copy");
      await host.noteStable();
      const listed = await host.list();
      assert.equal(listed["@regenicapi/regenic-insights"]?.version, "1.0.1");
      assert.equal(listed["@regenicapi/regenic-insights"]?.pending, undefined);
      assert.match(
        managedAppDirectoriesSync(pluginDir)[0]?.directory ?? "",
        /1\.0\.1$/,
      );
      assert.match(await readFile(join(pluginDir, "@regenicapi__regenic-insights", "1.0.1", "index.js"), "utf8"), /1\.0\.1/);
    } finally {
      await host.close();
    }
  });

  it("extracts a normal app archive and rejects links", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-extract-"));
    const safeArchive = await packAppArchive(root, {
      "package.json": JSON.stringify({ name: "@regenicapi/regenic-insights", version: "1.0.0" }),
      "index.js": "module.exports = {}\n",
    });
    const safeDir = join(root, "safe");
    await mkdir(safeDir);
    await extractAppPackage(safeArchive, safeDir);
    assert.equal(
      JSON.parse(await readFile(join(safeDir, "package.json"), "utf8")).name,
      "@regenicapi/regenic-insights",
    );

    const linkRoot = await mkdtemp(join(tmpdir(), "regenic-local-app-link-"));
    const linkArchive = await packAppArchive(linkRoot, {
      "package.json": JSON.stringify({ name: "@regenicapi/regenic-insights", version: "1.0.0" }),
    }, { "escape.js": "/tmp/outside.js" });
    const linkDir = join(linkRoot, "out");
    await mkdir(linkDir);
    await assert.rejects(() => extractAppPackage(linkArchive, linkDir), /越界路径、链接或过大的内容/);
  });

  it("serializes concurrent opens onto one plugin host", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-concurrent-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    await Promise.all([openLocalAppPlugins(), openLocalAppPlugins(), openLocalAppPlugins()]);
    const blocked = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "other.sqlite"),
      deployment: "local",
    });
    try {
      await assert.rejects(() => blocked.start("offline"));
    } finally {
      await blocked.close();
      await closeLocalAppPlugins();
    }
    const afterClose = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "after.sqlite"),
      deployment: "local",
    });
    try {
      await afterClose.start("offline");
    } finally {
      await afterClose.close();
    }
  });

  it("does not reopen the plugin host after it has been closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-closed-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        plugins: [{
          id: "@regenicapi/regenic-insights",
          kind: "app",
          version: "1.0.0",
          releases: [{ version: "1.0.0", integrity: "sha512-YQ==" }],
        }],
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      origin: () => `http://127.0.0.1:${address.port}`,
      personalKey: () => "test-key",
    });
    try {
      await openLocalAppPlugins();
      await closeLocalAppPlugins();
      await assert.rejects(
        () => installLocalAppPlugin("@regenicapi/regenic-insights", "1.0.0"),
        /local app host unavailable/,
      );
      const afterClose = new PluginSystem({
        pluginDir,
        dataRoot,
        databasePath: join(root, "after.sqlite"),
        deployment: "local",
      });
      try {
        await afterClose.start("offline");
      } finally {
        await afterClose.close();
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("rejects a requested version that is missing from the catalog", () => {
    assert.throws(
      () => pickRelease({
        id: "@regenicapi/regenic-insights",
        kind: "app",
        version: "1.0.0",
        releases: [{ version: "1.0.0", integrity: "sha512-YQ==" }],
      }, "9.9.9"),
      /没有和当前 Regenic 兼容的版本/,
    );
    assert.deepEqual(
      pickRelease({
        id: "@regenicapi/regenic-insights",
        kind: "app",
        version: "1.0.0",
        releases: [{ version: "1.0.0", integrity: "sha512-YQ==" }],
      }),
      { version: "1.0.0", integrity: "sha512-YQ==" },
    );
  });

  it("purges hosted app data when uninstall asks to clear it", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-purge-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const installer = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(dataRoot, "plugin-data-versions.sqlite"),
      deployment: "local",
    });
    try {
      await installer.start("offline");
      await installer.installFromDirectory(await writeAppPackage(root, "1.0.0"), "copy");
    } finally {
      await installer.close();
    }
    const canonical = hostedAppDataDir(pluginDir, dataRoot, "bioby.insights");
    const legacy = legacyDesktopAppDataDir(dataRoot, "bioby.insights");
    await mkdir(canonical, { recursive: true });
    await mkdir(legacy, { recursive: true });
    await writeFile(join(canonical, "insights.sqlite"), "db");
    await writeFile(join(legacy, "boards.json"), "{}");
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    try {
      await openLocalAppPlugins();
      const extensionIds = await uninstallLocalAppPlugin("@regenicapi/regenic-insights", true);
      assert.ok(extensionIds?.includes("bioby.insights"));
      purgeUninstalledAppData(extensionIds ?? []);
      assert.equal(existsSync(canonical), false);
      assert.equal(existsSync(legacy), false);
    } finally {
      await closeLocalAppPlugins();
    }
  });

  it("records a clean plugin stop when the local app host closes", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-stop-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    const kernel = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(dataRoot, "plugin-data-versions.sqlite"),
      deployment: "local",
    });
    await kernel.start("kernel");
    await kernel.requestStop("ready");
    await kernel.close();
    const before = await readFile(join(pluginDir, "boot.json"), "utf8");
    await openLocalAppPlugins();
    await closeLocalAppPlugins();
    assert.equal(await readFile(join(pluginDir, "boot.json"), "utf8"), before);
    const next = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(dataRoot, "plugin-data-versions.sqlite"),
      deployment: "local",
    });
    try {
      await next.start("kernel");
      const after = JSON.parse(await readFile(join(pluginDir, "boot.json"), "utf8")) as {
        consecutive_failures?: number;
      };
      assert.equal(after.consecutive_failures, 0);
    } finally {
      await next.requestStop("ready");
      await next.close();
    }
  });

  it("does not commit a pending connector update while hosting apps", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-local-app-connector-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const kernel = new PluginSystem({
      pluginDir,
      dataRoot: join(dataRoot, "extensions"),
      databasePath: join(dataRoot, "plugin-data-versions.sqlite"),
      deployment: "local",
      load: async () => undefined,
    });
    try {
      await kernel.start("kernel");
      await kernel.installFromDirectory(await writeConnectorPackage(root, "1.0.0"), "copy");
      await kernel.installFromDirectory(await writeConnectorPackage(root, "1.0.1"), "copy");
      assert.equal((await kernel.list())["@acme/demo"]?.pending?.to, "1.0.1");
    } finally {
      await kernel.requestStop("ready");
      await kernel.close();
    }
    installLocalAppPlugins({
      pluginDir: () => pluginDir,
      dataRoot: () => dataRoot,
      origin: () => "http://127.0.0.1:9",
      personalKey: () => "test-key",
    });
    try {
      await openLocalAppPlugins();
      const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8")) as {
        plugins: Record<string, { version?: string; pending?: { to?: string } }>;
      };
      assert.equal(state.plugins["@acme/demo"]?.version, "1.0.0");
      assert.equal(state.plugins["@acme/demo"]?.pending?.to, "1.0.1");
    } finally {
      await closeLocalAppPlugins();
    }
  });

  it("stops reading a response once it exceeds the size limit", async () => {
    const oversized = new Response("abcdef", { headers: { "content-length": "6" } });
    await assert.rejects(() => readLimited(oversized, 4), /响应超过大小限制/);
    const streamed = new Response("abcdef");
    await assert.rejects(() => readLimited(streamed, 4), /响应超过大小限制/);
    const ok = new Response("abcd");
    assert.equal((await readLimited(ok, 4)).toString("utf8"), "abcd");
  });
});
