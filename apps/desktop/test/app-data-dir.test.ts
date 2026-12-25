import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  adoptLegacyDesktopAppData,
  hostedAppDataDir,
  legacyDesktopAppDataDir,
  purgeHostedAppData,
} from "../src/main/app-data-dir.ts";

describe("hosted app data dirs", () => {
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

  it("uses the kernel App Host path under the store", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-data-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    assert.equal(
      hostedAppDataDir(pluginDir, dataRoot, "bioby.insights"),
      join(dataRoot, "extensions", "extensions", "bioby.insights"),
    );
    assert.equal(
      legacyDesktopAppDataDir(dataRoot, "bioby.insights"),
      join(dataRoot, "extensions", "bioby.insights"),
    );
  });

  it("moves leftover desktop data onto the kernel path", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-data-migrate-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    const legacy = legacyDesktopAppDataDir(dataRoot, "bioby.insights");
    await mkdir(pluginDir);
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "boards.json"), "{\"kept\":true}");
    const dataDir = adoptLegacyDesktopAppData(pluginDir, dataRoot, "bioby.insights");
    assert.equal(dataDir, hostedAppDataDir(pluginDir, dataRoot, "bioby.insights"));
    assert.equal(await readFile(join(dataDir, "boards.json"), "utf8"), "{\"kept\":true}");
    assert.equal(existsSync(legacy), false);
  });

  it("still migrates leftover app data after the plugin records the extension alias", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-data-alias-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    const legacy = legacyDesktopAppDataDir(dataRoot, "bioby.insights");
    await mkdir(pluginDir);
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "boards.json"), "{\"kept\":true}");
    await writeFile(join(pluginDir, "state.json"), JSON.stringify({
      plugins: {
        "@regenicapi/regenic-insights": {
          kind: "app",
          aliases: ["bioby.insights"],
          data_id: "bioby.insights",
        },
      },
    }));
    const dataDir = adoptLegacyDesktopAppData(pluginDir, dataRoot, "bioby.insights");
    assert.equal(dataDir, hostedAppDataDir(pluginDir, dataRoot, "bioby.insights"));
    assert.equal(await readFile(join(dataDir, "boards.json"), "utf8"), "{\"kept\":true}");
    assert.equal(existsSync(legacy), false);
  });

  it("does not migrate a connector data directory that shares the leftover name", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-data-connector-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    const legacy = legacyDesktopAppDataDir(dataRoot, "bioby.insights");
    await mkdir(pluginDir);
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "cursor.json"), "{\"kept\":true}");
    await writeFile(join(pluginDir, "state.json"), JSON.stringify({
      plugins: {
        "@acme/demo": {
          kind: "connector",
          data_id: "bioby.insights",
        },
      },
    }));
    const dataDir = adoptLegacyDesktopAppData(pluginDir, dataRoot, "bioby.insights");
    assert.equal(dataDir, hostedAppDataDir(pluginDir, dataRoot, "bioby.insights"));
    assert.equal(existsSync(join(dataDir, "cursor.json")), false);
    assert.equal(await readFile(join(legacy, "cursor.json"), "utf8"), "{\"kept\":true}");
  });

  it("purges both the kernel path and leftover desktop data", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-data-purge-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    const canonical = hostedAppDataDir(pluginDir, dataRoot, "bioby.insights");
    const legacy = legacyDesktopAppDataDir(dataRoot, "bioby.insights");
    await mkdir(pluginDir);
    await mkdir(canonical, { recursive: true });
    await mkdir(legacy, { recursive: true });
    await writeFile(join(canonical, "insights.sqlite"), "db");
    await writeFile(join(legacy, "boards.json"), "{}");
    purgeHostedAppData(pluginDir, dataRoot, ["bioby.insights"]);
    assert.equal(existsSync(canonical), false);
    assert.equal(existsSync(legacy), false);
  });

  it("purges leftover app data even when the installed app lists the extension alias", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-app-data-purge-alias-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    const canonical = hostedAppDataDir(pluginDir, dataRoot, "bioby.insights");
    const legacy = legacyDesktopAppDataDir(dataRoot, "bioby.insights");
    await mkdir(pluginDir);
    await mkdir(canonical, { recursive: true });
    await mkdir(legacy, { recursive: true });
    await writeFile(join(canonical, "insights.sqlite"), "db");
    await writeFile(join(legacy, "boards.json"), "{}");
    await writeFile(join(pluginDir, "state.json"), JSON.stringify({
      plugins: {
        "@regenicapi/regenic-insights": {
          kind: "app",
          aliases: ["bioby.insights"],
        },
      },
    }));
    purgeHostedAppData(pluginDir, dataRoot, ["bioby.insights"]);
    assert.equal(existsSync(canonical), false);
    assert.equal(existsSync(legacy), false);
  });
});
