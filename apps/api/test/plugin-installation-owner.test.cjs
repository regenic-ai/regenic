const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const {
  backfillInstallationPlugins,
  installationSyncAllowed,
  ownersFromInventory,
  pluginIdForNewInstallation,
  publishConnectorOwners,
} = require("../dist/plugin-installation-owner.js");

const ORG = "local-owner";

function installation(id, connectorType, extra = {}) {
  return {
    id,
    org_id: ORG,
    connector_type: connectorType,
    status: "enabled",
    config: { room: id },
    created_at: "2026-12-11T00:00:00.000Z",
    ...extra,
  };
}

async function openStore() {
  const root = await mkdtemp(join(tmpdir(), "regenic-plugin-id-"));
  const store = new SqliteAuthorityStore(join(root, "authority.db"));
  return {
    store,
    async close() {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("installation plugin owner", () => {
  it("M1-1.05 新建连接实例", async () => {
    publishConnectorOwners([{ id: "@acme/feishu", types: ["feishu-chat"] }]);
    const plugin_id = pluginIdForNewInstallation("feishu-chat");
    const opened = await openStore();
    try {
      const created = await opened.store.createInstallation(installation("new-1", "feishu-chat", { plugin_id }));
      const stored = await opened.store.findInstallation(created.id);
      assert.equal(stored.plugin_id, "@acme/feishu");
      assert.equal(stored.status, "enabled");
      assert.deepEqual(stored.config, { room: "new-1" });
    } finally {
      await opened.close();
    }
  });

  it("M1-1.06 存量实例没有 plugin_id，升级后首次启动", async () => {
    const opened = await openStore();
    try {
      await opened.store.createInstallation(installation("known", "feishu-chat"));
      await opened.store.createInstallation(installation("orphan", "gone-chat"));
      await backfillInstallationPlugins(
        opened.store,
        ORG,
        [{ id: "@acme/feishu", types: ["feishu-chat"] }],
        "2026-12-11T01:00:00.000Z",
      );
      const known = await opened.store.findInstallation("known");
      const orphan = await opened.store.findInstallation("orphan");
      assert.equal(known.plugin_id, "@acme/feishu");
      assert.equal(known.plugin_mark, undefined);
      assert.equal(known.status, "enabled");
      assert.deepEqual(known.config, { room: "known" });
      assert.equal(installationSyncAllowed(known), true);
      assert.equal(orphan.plugin_id, undefined);
      assert.equal(orphan.plugin_mark, "插件缺失");
      assert.equal(orphan.status, "enabled");
      assert.deepEqual(orphan.config, { room: "orphan" });
      assert.equal(installationSyncAllowed(orphan), false);
    } finally {
      await opened.close();
    }
  });

  it("内置连接器没有 package_name 时仍属于那个插件", async () => {
    const owners = ownersFromInventory([{
      package_name: null,
      spec: "@regenicapi/feishu-connector",
      origin: "first_party",
      status: "loaded",
      drivers: ["feishu-chat"],
    }]);
    assert.deepEqual(owners, [{ id: "@regenicapi/feishu-connector", types: ["feishu-chat"] }]);
    const opened = await openStore();
    try {
      await opened.store.createInstallation(installation("feishu", "feishu-chat"));
      await backfillInstallationPlugins(opened.store, ORG, [], "2026-12-11T01:00:00.000Z");
      assert.equal((await opened.store.findInstallation("feishu")).plugin_mark, "插件缺失");
      await backfillInstallationPlugins(opened.store, ORG, owners, "2026-12-11T02:00:00.000Z");
      const repaired = await opened.store.findInstallation("feishu");
      assert.equal(repaired.plugin_id, "@regenicapi/feishu-connector");
      assert.equal(repaired.plugin_mark, undefined);
      assert.equal(installationSyncAllowed(repaired), true);
      assert.deepEqual(repaired.config, { room: "feishu" });
    } finally {
      await opened.close();
    }
  });

  it("rewrites plugin_id when the package is published under a new name", async () => {
    const opened = await openStore();
    try {
      await opened.store.createInstallation(installation("feishu", "feishu-chat", {
        plugin_id: "@regenicapi/feishu-connector",
      }));
      await backfillInstallationPlugins(
        opened.store,
        ORG,
        [{
          id: "@regenic/feishu-connector",
          types: ["feishu-chat"],
          aliases: ["@regenicapi/feishu-connector"],
        }],
        "2026-12-11T03:00:00.000Z",
      );
      const stored = await opened.store.findInstallation("feishu");
      assert.equal(stored.plugin_id, "@regenic/feishu-connector");
      assert.equal(stored.plugin_mark, undefined);
    } finally {
      await opened.close();
    }
  });

  it("stops when a store clear rejects the write", async () => {
    const calls = [];
    const store = {
      async listInstallations() {
        return [
          installation("first", "feishu-chat"),
          installation("second", "feishu-chat"),
        ];
      },
      async assignInstallationPlugin(input) {
        calls.push(input.id);
        throw new Error("Store clear is in progress");
      },
    };
    await backfillInstallationPlugins(
      store,
      ORG,
      [{ id: "@acme/feishu", types: ["feishu-chat"] }],
      "2026-12-11T04:00:00.000Z",
    );
    assert.deepEqual(calls, ["first"]);
  });
});
