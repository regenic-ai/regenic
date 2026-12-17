const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { PluginMarketService, scheduledRecheckDue, officialRecheckSettled } = require("../dist/plugin-market.service.js");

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

test("installed app state keeps the package name and extension id for market updates", async () => {
  const root = await mkdtemp(join(tmpdir(), "regenic-installed-identity-"));
  const linked = join(root, "linked");
  await mkdir(linked);
  const entry = {
    kind: "app",
    version: "0.1.0",
    enabled: true,
    source: { type: "directory", mode: "link", path: linked },
  };
  const plugins = {
    managedState: async () => ({ plugins: { "regenic.agent": entry } }),
    managedPluginDirectory: () => root,
    runtime: () => null,
  };
  const market = new PluginMarketService(plugins, {});
  try {
    await writeFile(join(linked, "package.json"), JSON.stringify({
      name: "@regenic-ai/regenic-agent",
      description: "A personal agent app for Regenic, powered by installed executors.",
      regenic: {
        plugin: true,
        purpose: "tasks",
        legacyIds: ["regenic.agent"],
        summaries: { zh: "交代任务，并在个人工作区查看进展。" },
      },
    }));
    await writeFile(join(linked, "regenic-extension.json"), JSON.stringify({ id: "regenic.agent" }));
    const shown = (await market.state()).plugins["regenic.agent"];
    assert.equal(shown.purpose, "tasks");
    assert.deepEqual(shown.aliases, ["@regenic-ai/regenic-agent"]);
    assert.equal(shown.description, "A personal agent app for Regenic, powered by installed executors.");
    assert.equal(shown.summaries.zh, "交代任务，并在个人工作区查看进展。");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the startup registry round stays due until the registry answers", () => {
  const at = 1_700_000_000_000;
  assert.equal(scheduledRecheckDue({ recheckAt: at, done: false, now: at - 1 }), false);
  assert.equal(scheduledRecheckDue({ recheckAt: at, done: false, now: at }), true);
  assert.equal(scheduledRecheckDue({ recheckAt: at, done: true, now: at + 10 }), false);
  assert.equal(scheduledRecheckDue({ recheckAt: null, done: false, now: at }), false);
  assert.equal(officialRecheckSettled("live"), true);
  assert.equal(officialRecheckSettled("mixed"), true);
  assert.equal(officialRecheckSettled("cached"), false);
  assert.equal(officialRecheckSettled("seed"), false);
  assert.equal(officialRecheckSettled(undefined), false);
});
