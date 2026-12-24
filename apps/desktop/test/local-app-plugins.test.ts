import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { c as createTar } from "tar";
import {
  PluginSystem,
  managedAppDirectoriesSync,
} from "@regenic/plugin-manager";
import {
  closeLocalAppPlugins,
  extractAppPackage,
  installLocalAppPlugins,
  openLocalAppPlugins,
} from "../src/main/local-app-plugins.ts";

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
  after(async () => {
    await closeLocalAppPlugins();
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
});
