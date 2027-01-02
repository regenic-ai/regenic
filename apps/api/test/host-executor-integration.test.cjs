const assert = require("node:assert/strict");
const { test } = require("node:test");
const { isolatedHost, closedPort } = require("./support/isolated-host.cjs");

test("an execute + create connector is projected once with its application name as an Agent", { timeout: 30_000 }, async (t) => {
  const f = await isolatedHost(t);
  const driver = f.drivers.get("synthetic-direct");
  driver.capabilities = (installation) => ({
    sync: false,
    reply: false,
    create: installation.status === "enabled",
    execute: installation.status === "enabled",
  });
  driver.presentInstall = () => ({
    label: { literal: "Acme Agent" },
    detail: { literal: "Handles work" },
  });
  const installation = await f.connectors.install({
    connector_type: "synthetic-direct",
    config: {},
  });
  const views = await f.executors.listViews();
  const projected = views.filter((view) => view.connector_id === installation.id);
  assert.equal(projected.length, 1);
  assert.equal(projected[0].label, "Acme Agent");
  const catalog = await f.executors.listCatalog();
  assert.equal(catalog.find((entry) => entry.executor_type === projected[0].id).agent, true);
  assert.deepEqual(f.calls, []);
  await f.close();
});

test("agents are named after their app, keep that name in sync, and leave with their connector", { timeout: 30_000 }, async (t) => {
  const f = await isolatedHost(t);
  const driver = f.drivers.get("synthetic-direct");
  const catalog = driver.installCatalog;
  driver.installCatalog = (input) => ({ ...catalog(input), title: { literal: "Acme" } });
  driver.capabilities = (installation) => ({
    sync: false,
    reply: false,
    create: installation.status === "enabled",
    execute: installation.status === "enabled",
  });
  driver.presentInstall = () => ({ label: { literal: "Local agent" }, detail: null });
  const installation = await f.connectors.install({ connector_type: "synthetic-direct", config: {} });
  const agentsOf = async (id) =>
    (await f.executors.listViews()).filter((view) => view.connector_id === id);
  const [agent] = await agentsOf(installation.id);
  assert.equal(agent.label, "Acme");
  assert.equal(agent.runs_on, installation.id);

  const now = new Date().toISOString();
  const orgId = f.runtime.orgId();
  const row = await f.store.getExecutorInstallation(orgId, agent.id);
  await f.store.putExecutorInstallation({ ...row, name: "Pinned by hand", updated_at: now });
  await f.store.putExecutorInstallation({
    ...row,
    id: "orphan-agent",
    name: "Gone",
    config: { installation_id: "missing-installation" },
    updated_at: now,
  });
  await f.executors.ensureMounted();
  assert.equal((await agentsOf(installation.id))[0].label, "Acme");
  assert.equal(
    (await f.store.listExecutorInstallations(orgId)).some((item) => item.id === "orphan-agent"),
    false,
  );
  await f.close();
});

test("SQLite + real host pins execution through approval/status/cancel and fences generations without metadata activation", { timeout: 30_000 }, async (t) => {
  const f = await isolatedHost(t);
  const a = await f.connectors.install({ connector_type: "synthetic-direct", config: { revision: 1 } });
  const b = await f.connectors.install({ connector_type: "synthetic-direct", config: { revision: 1 } });
  assert.notEqual(a.id, b.id);
  const installed = await f.executors.install({
    kind: "local_connector", config: { installation_id: a.id }, name: "Pinned offline executor",
  });
  const other = await f.executors.install({ kind: "local_connector", config: { installation_id: b.id } });
  await f.executors.listCatalog();
  await f.executors.listViews();
  await f.request("/v1/me/engine");
  assert.deepEqual(f.calls, []);
  const executor = f.registry.get(installed.id);
  const ctx = f.context(executor);
  const recipe = { id: "synthetic-recipe", executor_config: { installation_id: b.id, prompt: "opaque" } };
  const run = await executor.start({ run_id: "synthetic-run", recipe }, ctx);
  assert.equal(run.status, "waiting");
  assert.equal(ctx.installation_id, a.id);
  assert.equal(f.children.length, 1);
  assert.equal((await executor.status(run, ctx)).status, "waiting");
  assert.equal((await executor.resume({ run, recipe }, ctx)).status, "running");
  assert.equal((await executor.cancel(run, ctx)).status, "cancelled");
  await assert.rejects(executor.status(run, { ...ctx, org_id: "foreign-org" }), /ownership mismatch/);
  const foreign = f.registry.get(other.id);
  await foreign.start({ run_id: "other-run", recipe }, f.context(foreign));
  await assert.rejects(foreign.status(run, f.context(foreign)), /ownership mismatch/);
  const foreignInstallation = {
    ...await f.store.findInstallation(a.id), id: "foreign-installation", org_id: "foreign-org",
  };
  await f.store.createInstallation(foreignInstallation);
  await assert.rejects(f.executors.install({
    kind: "local_connector", config: { installation_id: foreignInstallation.id },
  }), { code: "invalid_config" });
  assert.deepEqual(recipe.executor_config, { installation_id: b.id, prompt: "opaque" });

  const firstPort = f.children[0].port;
  await f.connectors.setStatus(a.id, "disabled");
  assert.throws(() => executor.start({ recipe }, ctx), /stopped/);
  await closedPort(firstPort);
  await f.connectors.setStatus(a.id, "enabled");
  await f.executors.ensureMounted();
  const next = f.registry.get(installed.id);
  await next.start({ recipe }, f.context(next));
  assert.throws(() => executor.status(run, ctx), /stale/);
  await f.connectors.updateConfig(a.id, { revision: 2 });
  assert.throws(() => next.start({ recipe }, ctx), /stopped|stale/);
  assert.equal((await f.store.findInstallation(a.id)).config.revision, 2);
  await f.executors.ensureMounted();
  await f.registry.get(installed.id).start({ recipe }, f.context(f.registry.get(installed.id)));
  await f.connectors.uninstall(a.id);
  await f.executors.ensureMounted();
  assert.equal(f.registry.get(installed.id), undefined);
  assert.equal(await f.store.findInstallation(a.id), null);
  await f.close();
  for (const resource of f.children) {
    assert.equal(resource.child.exitCode, 0);
    await closedPort(resource.port);
  }
});

test("disable drains admitted execution before closing owned RPC; no sleep-based ordering", { timeout: 30_000 }, async (t) => {
  const f = await isolatedHost(t);
  const installation = await f.connectors.install({ connector_type: "synthetic-direct", config: {} });
  const view = await f.executors.install({ kind: "local_connector", config: { installation_id: installation.id } });
  const executor = f.registry.get(view.id);
  const barrier = f.holdStart();
  const running = executor.start({ recipe: { id: "recipe", executor_config: {} } }, f.context(executor));
  await barrier.entered;
  const disabling = f.connectors.setStatus(installation.id, "disabled");
  barrier.release();
  await running;
  await disabling;
  assert.ok(f.calls.indexOf(`start:${installation.id}`) < f.calls.indexOf(`stop:disable:${installation.id}`));
  assert.equal((await f.store.findInstallation(installation.id)).status, "disabled");
  assert.equal(f.children[0].child.exitCode, 0);
  await closedPort(f.children[0].port);
});

test("a fresh host reopens persisted installations without activating an owned process", { timeout: 30_000 }, async (t) => {
  const { temporaryRoot, removeRoot } = await import("../../../scripts/testing/lib.mjs");
  const root = temporaryRoot("restart");
  t.after(() => removeRoot(root));
  const first = await isolatedHost(t, root);
  const installation = await first.connectors.install({ connector_type: "synthetic-direct", config: {} });
  const view = await first.executors.install({ kind: "local_connector", config: { installation_id: installation.id } });
  const old = first.registry.get(view.id);
  const oldCtx = first.context(old);
  await old.start({ recipe: { id: "recipe", executor_config: {} } }, oldCtx);
  await first.close();
  assert.throws(() => old.start({}, oldCtx), /stopped/);
  const second = await isolatedHost(t, root);
  await second.executors.ensureMounted();
  await second.executors.listViews();
  assert.deepEqual(second.calls, []);
  assert.equal((await second.store.findInstallation(installation.id)).id, installation.id);
  const mounted = second.registry.get(view.id);
  await mounted.start({ recipe: { id: "recipe", executor_config: {} } }, second.context(mounted));
  assert.equal(second.children.length, 1);
  await second.close();
});

test("inference preview reads only selected resources and never dispatches or rewrites a pin", { timeout: 30_000 }, async t => {
  const f = await isolatedHost(t);
  const driver = f.drivers.get("synthetic-direct");
  const probes = [];
  driver.inferenceBilling = "included";
  driver.inferenceCapacity = async (install, model) => {
    probes.push([install.id, model]);
    return { access: "allowed", requests: 1 };
  };
  const provider = f.runtime.requireHost().get("model");
  provider.inferenceBilling = "paid";
  provider.inferenceModel = "test";
  provider.inferenceCapacity = () => ({ access: "allowed", requests: 5, tokens: 300 });
  const installation = await f.connectors.install({ connector_type: "synthetic-direct", config: {} });
  const executor = await f.executors.install({
    kind: "local_connector", config: { installation_id: installation.id }, name: "Preview",
  });
  const id = "agent:" + executor.id;
  const list = () => f.request("/v1/me/executors/inference-options");
  // Background mounting may finish at any time. Explicitly model a missing
  // runtime binding instead of relying on its timing after installation.
  const registry = f.runtime.requireHost().get("executors");
  const getExecutor = registry.get.bind(registry);
  let hidden = true;
  t.mock.method(registry, "get", id => hidden && id === executor.id ? undefined : getExecutor(id));
  assert.ok(!(await list()).some(item => item.id === id));
  hidden = false;
  const stored = await f.store.findInstallation(installation.id);
  await f.store.assignInstallationPlugin({
    id: stored.id, org_id: stored.org_id, plugin_id: "synthetic-plugin",
    plugin_mark: null, updated_at: stored.updated_at,
  });
  await f.executors.ensureMounted();
  const options = await list();
  assert.ok(options.some(item => item.id === id));
  assert.ok(options.some(item => item.id === "api"));
  assert.deepEqual(f.calls, []);
  const input = { ids: [id, "api"], model: "test", requests: 2, tokens: 150, allow_paid: true, budget: 4, cost: 4 };
  const url = "/v1/me/executors/inference-preview";
  assert.deepEqual((await f.request(url, input)).decision, { account_id: "api", reason: "ranked" });
  assert.deepEqual((await f.request(url, { ...input, pin: "api" })).decision, { account_id: "api", reason: "pinned" });
  assert.deepEqual(probes, [[installation.id, "test"]]);
  assert.deepEqual(f.calls, ["activate:" + installation.id]);
  const saved = await f.store.getExecutorInstallation(f.runtime.orgId(), executor.id);
  assert.equal(saved.config.installation_id, installation.id);
  await f.close();
});

test("loopback model usage reaches preview without resending the prompt or changing message ownership", async t => {
  const { createServer } = require("node:http");
  const { OpenAICompatibleModelProvider } = require("@regenic/model-provider");
  const f = await isolatedHost(t);
  let calls = 0;
  const gateway = createServer((req, res) => {
    calls++;
    req.resume();
    res.writeHead(200, {
      "content-type": "application/json", "x-ratelimit-remaining-requests": "3",
      "x-ratelimit-remaining-tokens": "1000", "x-litellm-key-max-budget": "1",
      "x-litellm-key-spend": "0.75", "x-litellm-response-cost": "0.05",
    });
    res.end(JSON.stringify({ choices: [{ message: { content: "private-response" } }], usage: { total_tokens: 100 } }));
  });
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => gateway.close());
  const model = new OpenAICompatibleModelProvider({
    model: "test", base_url: "http://127.0.0.1:" + gateway.address().port + "/v1",
  });
  Object.assign(f.runtime.requireHost().get("model"), {
    inferenceBilling: model.inferenceBilling, inferenceModel: model.inferenceModel,
    inferenceCapacity: () => model.inferenceCapacity(),
  });
  const driver = f.drivers.get("synthetic-direct");
  driver.matchesThread = (_, thread) => thread.source === "synthetic-direct";
  driver.ownsThread = install => install.id === "original";
  const rows = ["other", "original"].map(id => ({ id, connector_type: "synthetic-direct", status: "enabled" }));
  const owner = () => f.drivers.findForThread(rows, { source: "synthetic-direct", target: "existing" }).installation.id;
  assert.equal(owner(), "original");
  const input = { ids: ["api"], model: "test", requests: 1, tokens: 500, allow_paid: true };
  const url = "/v1/me/executors/inference-preview";
  assert.equal((await f.request(url, input)).decision.reason, "no_eligible_account");
  await model.complete({ format: "text", messages: [{ role: "user", content: "private-prompt" }] });
  const preview = await f.request(url, input);
  assert.equal(preview.decision.account_id, "api");
  assert.equal(preview.rows[0].estimate.cost, 0.25);
  assert.equal(preview.rows[0].estimate.remaining, 0.25);
  assert.equal(JSON.stringify(preview).includes("private"), false);
  assert.equal((await f.request(url, { ...input, tokens: 501 })).rows[0].budget, "blocked");
  assert.equal(owner(), "original");
  assert.equal(calls, 1);
  await f.close();
});
