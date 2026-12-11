const assert = require("node:assert/strict");
const { mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const {
  PluginSystem,
  installRestartRequired,
  kernelRestartRequired,
  managedLoadPathsSync,
} = require("@regenic/plugin-manager");
const {
  createChannelDriverRegistry,
  createExecutorPluginRegistry,
  listPluginInventory,
  loadNewExtraPlugins,
} = require("../dist/channel-plugins.js");
const {
  backfillInstallationPlugins,
  installationSyncAllowed,
  ownersFromInventory,
  pluginIdForNewInstallation,
} = require("../dist/plugin-installation-owner.js");

const ORG = "flow-org";
const CONNECTOR_TYPE = "flow-main-chat";
const PACKAGE_ID = "@acme/flow-connector";

async function connectorPackage(root) {
  const dir = join(root, "flow-connector");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: PACKAGE_ID,
    version: "1.0.0",
    main: "index.js",
    regenic: {
      plugin: true,
      kind: "connector",
      data_version: 1,
      contributes: { drivers: ["flowChat"] },
    },
  }));
  await writeFile(join(dir, "index.js"), `
    exports.flowChat = {
      connector_type: ${JSON.stringify(CONNECTOR_TYPE)},
      source: ${JSON.stringify(CONNECTOR_TYPE)},
      install() {
        return {
          id: "flow-1",
          org_id: ${JSON.stringify(ORG)},
          connector_type: ${JSON.stringify(CONNECTOR_TYPE)},
          status: "enabled",
          config: {},
          created_at: "2026-12-11T00:00:00.000Z",
        };
      },
    };
  `);
  return dir;
}

describe("plugin main flows", () => {
  it("M1-5.01 连接器首次安装热加载后即可配置并同步", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-flow-connector-"));
    const pluginDir = join(root, "plugins");
    const dataRoot = join(root, "data");
    await mkdir(pluginDir);
    await mkdir(dataRoot);
    const env = { REGENIC_PLUGIN_DIR: pluginDir, REGENIC_LEGACY_PLUGINS: "off" };
    const drivers = createChannelDriverRegistry(env);
    const executors = createExecutorPluginRegistry(env);
    assert.equal(drivers.has(CONNECTOR_TYPE), false);
    const system = new PluginSystem({
      pluginDir,
      dataRoot,
      databasePath: join(root, "versions.sqlite"),
    });
    try {
      const entry = await system.installFromDirectory(await connectorPackage(root), "copy");
      assert.equal(entry.kind, "connector");
      assert.equal(entry.pending, undefined);
      assert.equal(kernelRestartRequired(entry), true);
      assert.ok(managedLoadPathsSync(pluginDir).some((path) => path.includes("@acme__flow-connector")));
      const loaded = loadNewExtraPlugins(drivers, executors, env);
      assert.deepEqual(loaded.drivers, [CONNECTOR_TYPE]);
      assert.equal(drivers.has(CONNECTOR_TYPE), true);
      assert.equal(installRestartRequired(entry, {
        status: "loaded",
        connector_types: [CONNECTOR_TYPE],
      }), false);
      system.close();

      const owners = ownersFromInventory(listPluginInventory());
      assert.equal(pluginIdForNewInstallation(CONNECTOR_TYPE, owners), PACKAGE_ID);

      const store = new SqliteAuthorityStore(join(root, "authority.db"));
      try {
        const created = await store.createInstallation({
          id: "flow-install",
          org_id: ORG,
          connector_type: CONNECTOR_TYPE,
          status: "enabled",
          config: { room: "general" },
          plugin_id: pluginIdForNewInstallation(CONNECTOR_TYPE, owners),
          created_at: "2026-12-11T00:00:00.000Z",
        });
        await backfillInstallationPlugins(store, ORG, owners, "2026-12-11T01:00:00.000Z");
        const stored = await store.findInstallation(created.id);
        assert.equal(stored.plugin_id, PACKAGE_ID);
        assert.equal(stored.plugin_mark, undefined);
        assert.equal(installationSyncAllowed(stored), true);
      } finally {
        store.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
