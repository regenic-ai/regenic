const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { PluginMarketService } = require("../dist/plugin-market.service.js");

test("installed app state exposes only a recognized purpose from its active package", async () => {
  const root = await mkdtemp(join(tmpdir(), "regenic-installed-purpose-"));
  const linked = join(root, "linked");
  await mkdir(linked);
  const entry = { kind: "app", version: "1.0.0", enabled: true, source: { type: "directory", mode: "link", path: linked } };
  const plugins = {
    managedState: async () => ({ plugins: { agent: entry } }),
    managedPluginDirectory: () => root,
    runtime: () => null,
  };
  const market = new PluginMarketService(plugins, {});
  try {
    const manifest = (purpose) => writeFile(join(linked, "package.json"), JSON.stringify({
      name: "agent", regenic: { plugin: true, purpose },
    }));
    await manifest("tasks");
    assert.equal((await market.state()).plugins.agent.purpose, "tasks");
    await manifest("unknown");
    assert.equal((await market.state()).plugins.agent.purpose, undefined);
    entry.uninstalled = true;
    await manifest("tasks");
    assert.equal((await market.state()).plugins.agent.purpose, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
