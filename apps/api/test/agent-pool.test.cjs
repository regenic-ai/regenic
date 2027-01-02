const assert = require("node:assert/strict");
const { test } = require("node:test");
const { join } = require("node:path");
const { createRoot, startPersonalApi, startDshWebStub } = require("./personal-api-harness.cjs");

async function poolFixture(options, second = {}) {
  const root = await createRoot();
  const a = await startDshWebStub(options);
  const b = await startDshWebStub(second);
  const { app, origin } = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
  async function request(path, body, expected = body ? 201 : 200) {
    const response = await fetch(origin + "/v1/me/" + path, body ? {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    } : {});
    const result = await response.json();
    assert.equal(response.status, expected, path + " " + JSON.stringify(result));
    return result;
  }
  async function install(server, wallet) {
    const row = await request("connectors", {
      connector_type: "dsh-session", config: { transport: "web", base_url: server.origin, ...(wallet ? { platform_wallet: "on" } : {}) },
    });
    const mounted = (await request("executors")).find(entry => entry.installation_id === row.id);
    if (mounted) return mounted.executor_type;
    const pinned = await request("executors", { kind: "local_connector", config: { installation_id: row.id } });
    return pinned.id;
  }
  return { app, origin, request, install, a, b };
}

test("DSH wallet refill and a real HTTP 429 control the next start without replay", {
  skip: !require("@regenic-ai/dsh-connector").dshSessionDriver.observeConnection && "needs the wallet-aware DSH connector",
}, async () => {
  const first = { wallet: { reads: 0, amount: "0.00" } };
  const other = { wallet: { reads: 0, amount: "0.00000001" } };
  const { app, request, install, a, b } = await poolFixture(first, other);
  try {
    const x = await install(a, true);
    const y = await install(b, true);
    const pool = "agent-pools/wallet";
    await request(pool, { members: [x, y].map(executor_id => ({ executor_id, max_active: 4 })) });
    const run = (id, expected = 201) => request("runs", { app_id: "fixture", mode: "interactive",
      agent_pool_id: "wallet", task: "hello", chain_id: id, client_request_id: id }, expected);
    const preview = await request(pool + "/preview?mode=interactive");
    assert.equal(preview.members[0].status, "exhausted");
    assert.equal(preview.members[1].observation.quotas[1].remaining_decimal, other.wallet.amount);
    assert.equal(preview.selected_executor_id, y);
    assert.equal((await run("one")).executor_id, y);
    first.wallet.amount = "2.50";
    assert.equal((await request(pool + "/preview")).members[0].status, "probe");
    first.retryAfter = "6";
    const before = Date.now();
    await run("limited", 409);
    const cooling = (await request(pool)).members[0];
    assert.equal(cooling.status, "cooldown");
    assert.ok(cooling.retry_at >= before + 6000);
    assert.deepEqual([a.prompts.length, b.prompts.length], [0, 1]);
    const reads = first.wallet.reads;
    assert.equal((await run("next")).executor_id, y);
    assert.equal(first.wallet.reads, reads);
    first.retryAfter = undefined;
    await new Promise(resolve => setTimeout(resolve, Math.max(0, cooling.retry_at - Date.now() + 20)));
    const unresolved = await request(pool + "/preview?mode=interactive");
    assert.equal(unresolved.members[0].status, "busy");
    assert.equal(unresolved.selected_executor_id, y);
    const blocked = unresolved.members[0].blocking_runs[0];
    assert.equal(blocked.start_state, "uncertain");
    assert.equal(blocked.can_resolve, true);
    // The controlled server rejected session creation and received no prompt.
    // Resolve this uncertain attempt explicitly before allowing another trial.
    const { PersonalRuntimeService } = require("../dist/personal-runtime.service");
    const runtime = app.get(PersonalRuntimeService);
    const item = await runtime.requireHost().get("authority").getWorkItem(runtime.orgId(), "app-chain:fixture:limited");
    assert.equal(item.current_run_id, blocked.run_id);
    const resolve = pool + "/members/" + x + "/starts/" + blocked.run_id + "/resolve";
    await request(resolve, { expected_run_version: blocked.run_version }, 400);
    await request(resolve, { expected_run_version: blocked.run_version, confirmed_not_started: true }, 400);
    await request(resolve, { expected_run_version: blocked.run_version + 1, confirmed_not_started: true, confirmed_account_ready: true }, 409);
    await request(pool + "/members/" + y + "/starts/" + blocked.run_id + "/resolve", { expected_run_version: blocked.run_version, confirmed_not_started: true, confirmed_account_ready: true }, 404);
    await request(resolve, { expected_run_version: blocked.run_version, confirmed_not_started: true, confirmed_account_ready: true });
    assert.equal((await run("recovered")).executor_id, x);
    assert.equal((await request(pool)).members[0].status, "ready");
    assert.deepEqual([a.prompts.length, b.prompts.length], [1, 2]);
  } finally { await app.close(); }
});

test("two DSH endpoints share new chains while replays and existing chains stay pinned", async () => {
  const options = {};
  const { app, request, install, a, b } = await poolFixture(options);
  try {
    const x = await install(a);
    const y = await install(b);
    const pool = "agent-pools/build";
    const members = [x, y].map(executor_id => ({ executor_id }));
    await request(pool, { members: [{ executor_id: "dsh" }] }, 400);
    await request(pool, { members: [members[0], members[0]] }, 400);
    await request(pool, { members });
    const run = { app_id: "fixture", mode: "interactive", agent_pool_id: "build",
      task: "hello", chain_id: "one", client_request_id: "one" };
    await request("runs", { ...run, executor_id: x }, 400);
    await request(pool + "/preview?mode=invalid", undefined, 400);
    const plan = await request(pool + "/preview?mode=interactive");
    assert.equal(plan.selected_executor_id, x);
    assert.deepEqual([a.prompts.length, b.prompts.length], [0, 0]);
    const first = await request("runs", run);
    assert.equal(first.executor_id, x);
    assert.equal((await request("runs", { ...run, chain_id: "two", client_request_id: "two" })).executor_id, y);
    assert.deepEqual([a.prompts.length, b.prompts.length], [1, 1]);
    // A rejected start quarantines just that installation. The failed task
    // must not be submitted to the other server.
    options.rejectCreate = true;
    await request(pool, { members: members.map(m => ({ ...m, max_active: 4 })) });
    await request("runs", { ...run, chain_id: "fault", client_request_id: "fault" }, 409);
    // The DSH connector also checks the listener on 401. A test server may
    // be classified as a wrong endpoint instead of an expired credential.
    assert.ok(["configuration", "credentials"].includes((await request(pool)).members[0].status));
    assert.equal(b.prompts.length, 1);
    const next = await request("runs", { ...run, chain_id: "next", client_request_id: "next" });
    assert.equal(next.executor_id, y);
    const { pools, agents } = await request("agent-pools");
    assert.equal(pools[0].id, "build");
    assert.equal(pools[0].source_target, "agent-source:dsh");
    assert.ok(agents.some(agent => agent.executor_id === y));
    const flow = await request("flows", { name: "pool test", config: {
      source: { installations: "all" },
      scope: { kind: "new_messages", match: { thread_id: "dsh:sess-a" } },
      handler: { kind: "agent", executor_type: "agent-source:dsh", task: "verify pool" },
      trigger: { kind: "push", coalesce: true }, enabled: false, include_context: false, hide_on_success: false,
    } });
    assert.equal(flow.config.handler.executor_type, "agent-source:dsh");
    const trial = await request("flows/" + flow.id + "/try", { thread_id: "dsh:sess-a" });
    assert.equal(trial.run.executor_type, y);
    assert.equal(trial.run.executor_config.agent_pool_id, "build");
    assert.equal(trial.run.executor_config.agent_pool_installation_id, pools[0].members[1].installation_id);
    options.rejectCreate = false;
    await request(pool + "/members/" + x + "/reset", {});
    const unresolved = (await request(pool)).members[0];
    assert.equal(unresolved.status, "busy");
    const blocking = unresolved.blocking_runs[0];
    assert.equal(blocking.can_resolve, true);
    await request(pool + "/members/" + x + "/starts/" + blocking.run_id + "/resolve",
      { expected_run_version: blocking.run_version, confirmed_not_started: true, confirmed_account_ready: true });
    assert.equal((await request(pool)).members[0].status, "ready");
    await request(pool, { members: members.map(m => ({ ...m, draining: true })) });
    assert.deepEqual((await request(pool)).members.map(m => m.status), ["draining", "draining"]);
    assert.equal((await request("runs", run)).run_id, first.run_id);
    await request("runs", { ...run, chain_id: "three", client_request_id: "three" }, 409);
    assert.deepEqual([a.prompts.length, b.prompts.length], [1, 3]);
  } finally {
    await app.close();
  }
});

test("a shared uncertain run fences a different router when the health write fails", async () => {
  const first = { retryAfter: "6" };
  const { app, request, install, a, b } = await poolFixture(first);
  try {
    const x = await install(a);
    const y = await install(b);
    const pool = "agent-pools/failed-write";
    await request(pool, { members: [x, y].map(executor_id => ({ executor_id, max_active: 4 })) });
    const installation = (await request(pool)).members.find(m => m.executor_id === x).installation_id;
    const { PersonalRuntimeService } = require("../dist/personal-runtime.service");
    const { PersonalExecutorService } = require("../dist/personal-executor.service");
    const { PersonalAgentPools } = require("../dist/personal-agent-pools");
    const runtime = app.get(PersonalRuntimeService);
    const store = runtime.requireHost().get("authority");
    const compare = store.compareAndSetUiPref.bind(store);
    let injected = false;
    store.compareAndSetUiPref = async (...args) => {
      if (args[1] === "agent_health_v1:" + installation && JSON.parse(args[3]).failures > 0) {
        injected = true;
        throw new Error("simulated health write failure");
      }
      return compare(...args);
    };
    try {
      await request("runs", { app_id: "fixture", chain_id: "failed", client_request_id: "failed",
        mode: "interactive", agent_pool_id: "failed-write", task: "hello" }, 409);
    } finally { store.compareAndSetUiPref = compare; }
    assert.equal(injected, true);
    const fresh = new PersonalAgentPools(runtime, app.get(PersonalExecutorService));
    const view = await fresh.preview("failed-write", "interactive");
    const blocked = view.members.find(m => m.executor_id === x);
    assert.equal(blocked.status, "busy");
    assert.equal(blocked.blocking_runs[0].start_state, "uncertain");
    assert.equal(view.selected_executor_id, y);
    assert.deepEqual([a.prompts.length, b.prompts.length], [0, 0]);
  } finally { await app.close(); }
});

test("pool API recovers an abandoned pending start without replaying work", async () => {
  const { app, request, install, a, b } = await poolFixture({});
  try {
    const x = await install(a);
    const y = await install(b);
    const pool = "agent-pools/recovery";
    await request(pool, { members: [x, y].map(executor_id => ({ executor_id, max_active: 4 })) });
    const { PersonalRuntimeService } = require("../dist/personal-runtime.service");
    const { PersonalExecutorService } = require("../dist/personal-executor.service");
    const { PersonalWorkService } = require("../dist/personal-work.service");
    const runtime = app.get(PersonalRuntimeService);
    const service = app.get(PersonalWorkService);
    const authority = runtime.requireHost().get("authority");
    const org = runtime.orgId();
    const lease = await service.agentPools.acquire("recovery", await app.get(PersonalExecutorService).listCatalog(), { mode: "interactive" });
    const now = new Date().toISOString();
    const recipe = { id: "recovery-recipe", org_id: org, name: "recovery", match: { record_class: "task" },
      trigger: { kind: "manual" }, executor_type: lease.member.executor_id, executor_config: {}, include_context: false,
      can_write_back: false, enabled: true, created_at: now, updated_at: now };
    const item = { id: "recovery-work", org_id: org, recipe_id: recipe.id, thread_id: "fixture:recovery",
      unit_key: "recovery", record_class: "task", thread_facet: "ticket", status: "open", created_at: now, updated_at: now };
    const created = await authority.createWorkItem({ item, recipe, expected_recipe: null });
    assert.equal(created.outcome, "applied");
    const run = { id: "recovery-run", org_id: org, work_item_id: item.id, recipe_id: recipe.id,
      executor_type: lease.member.executor_id, executor_config: { agent_pool_id: "recovery", agent_pool_installation_id: lease.member.installation_id },
      status: "running", start_state: "pending", created_at: now, updated_at: now };
    assert.equal(await authority.claimWorkRunStart({ run, expected_item: created.item, expected_agent_pool: lease.expectedPool }), true);
    const path = pool + "/members/" + lease.member.executor_id + "/starts/" + run.id + "/recover";
    await request(path, { expected_run_version: 0 }, 400);
    await request(path, { expected_run_version: 0, confirmed_owners_stopped: true }, 409);
    await lease.release();
    await request(path, { expected_run_version: 1, confirmed_owners_stopped: true }, 409);
    await request(path, { expected_run_version: 0, confirmed_owners_stopped: true });
    const member = (await request(pool)).members.find(m => m.executor_id === lease.member.executor_id);
    assert.equal(member.blocking_runs[0].start_state, "uncertain");
    assert.equal(member.status, "busy");
    await request(pool + "/members/" + lease.member.executor_id + "/starts/" + run.id + "/resolve", {
      expected_run_version: member.blocking_runs[0].run_version, confirmed_not_started: true, confirmed_account_ready: true,
    });
    assert.equal((await request(pool)).members.find(m => m.executor_id === lease.member.executor_id).status, "ready");
    const guard = require("node:crypto").randomUUID();
    await authority.putUiPref(org, "agent_health_v1:" + lease.member.installation_id,
      JSON.stringify({ failures: 0, retryAt: 0, checking: guard }), new Date().toISOString());
    const guarded = (await request(pool)).members.find(m => m.executor_id === lease.member.executor_id);
    assert.equal(guarded.observation_guard, guard);
    const observationPath = pool + "/members/" + lease.member.executor_id + "/observation/resolve";
    await request(observationPath, { expected_guard: guard }, 400);
    await request(observationPath, { expected_guard: require("node:crypto").randomUUID(), confirmed_observers_stopped: true, confirmed_account_ready: true }, 409);
    await request(observationPath, { expected_guard: guard, confirmed_observers_stopped: true, confirmed_account_ready: true });
    assert.equal((await request(pool)).members.find(m => m.executor_id === lease.member.executor_id).status, "ready");
    assert.deepEqual([a.prompts.length, b.prompts.length], [0, 0]);
  } finally { await app.close(); }
});

test("Agent source routes new chains through its pool while retaining existing bindings", async () => {
  const { app, request, install, a, b } = await poolFixture({});
  try {
    const x = await install(a);
    const y = await install(b);
    await request("agent-pools/build", { members: [x, y].map(executor_id => ({ executor_id, max_active: 4 })) });
    const requestRun = { app_id: "fixture", agent_source: "dsh", mode: "interactive", task: "hello" };
    const first = await request("runs", { ...requestRun, chain_id: "first", client_request_id: "one" });
    const second = await request("runs", { ...requestRun, chain_id: "second", client_request_id: "two" });
    assert.equal(first.executor_id, x);
    assert.equal(second.executor_id, y);
    assert.equal(first.agent_source, "dsh");
    const directory = await request("agent-pools");
    assert.equal(first.installation_id, directory.pools[0].members[0].installation_id);
    assert.equal(second.installation_id, directory.pools[0].members[1].installation_id);
    await request("runs/" + first.run_id + "/stop", {});
    let stopped;
    for (let i = 0; i < 100; i++) {
      stopped = await request("runs/" + first.run_id);
      if (stopped.status === "cancelled") break;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.equal(stopped.status, "cancelled");
    const follow = await request("runs", { ...requestRun, chain_id: "first", client_request_id: "follow", continue: true });
    assert.equal(follow.executor_id, x);
    assert.equal(follow.agent_source, "dsh");
    assert.equal(follow.installation_id, first.installation_id);
    await request("runs", { ...requestRun, agent_source: "wrong", chain_id: "first", client_request_id: "one" }, 409);
    await request("runs", { ...requestRun, agent_pool_id: "build", chain_id: "third" }, 400);
    await request("agent-pools/another", { members: [{ executor_id: y }] });
    await request("runs", { ...requestRun, chain_id: "third" }, 409);
    assert.deepEqual([a.prompts.length, b.prompts.length], [2, 1]);
  } finally { await app.close(); }
});

test("source-selected receipt remains replayable when its executor disappears", async () => {
  const { app, origin, request, install, a } = await poolFixture({});
  try {
    const executor = await install(a);
    await request("agent-pools/build", { members: [{ executor_id: executor }] });
    const body = { app_id: "fixture", agent_source: "dsh", mode: "interactive", task: "once",
      chain_id: "receipt", client_request_id: "stable" };
    const first = await request("runs", body);
    const removed = await fetch(origin + "/v1/me/executors/" + encodeURIComponent(executor), { method: "DELETE" });
    assert.equal(removed.status, 200, await removed.text());
    const replay = await request("runs", body);
    assert.equal(replay.run_id, first.run_id);
    assert.equal(replay.installation_id, first.installation_id);
    await request("runs", { ...body, agent_source: "different" }, 409);
    await request("runs", { ...body, task: "changed" }, 409);
    assert.equal(a.prompts.length, 1);
  } finally { await app.close(); }
});

test("pool management excludes ordinary connectors and node-wide aliases", async () => {
  const { PersonalAgentPools, startFailureSignal } = require("../dist/personal-agent-pools");
  const { AgentStartError } = require("@regenic/domain");
  const entries = [
    { executor_type: "chat", source: "chat", kind: "local_connector", installation_id: "i1" },
    { executor_type: "default", source: "agent", kind: "local_connector", agent: true },
    { executor_type: "first", source: "agent", kind: "local_connector", agent: true, installation_id: "i2" },
    { executor_type: "second", source: "other", kind: "local_connector", agent: true, installation_id: "i3" },
  ];
  const pools = new PersonalAgentPools({ orgId: () => "org", requireHost: () => ({ get: () => ({ getUiPref: async () => null }) }) }, { listCatalog: async () => entries });
  for (const ids of [["chat"], ["default"], ["first", "second"]]) {
    await assert.rejects(pools.save("sample", { members: ids.map(executor_id => ({ executor_id })) }),
      { code: "invalid_config" });
  }
  assert.equal(startFailureSignal(new Error("unauthorized")), undefined);
  assert.deepEqual(startFailureSignal(new AgentStartError("busy", { kind: "throttled", retry_after_ms: 9000 })),
    { kind: "throttled", retry_after_ms: 9000 });
  assert.equal(startFailureSignal({ code: "unauthorized" }).kind, "credentials");
  assert.equal(startFailureSignal({ cause: { code: "ECONNREFUSED" } }).kind, "transient");
});

test("pool membership, quarantine, cooldown and reset survive SQLite reopen without phantom starts", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const path = join(await createRoot(), "pool.db");
  const catalog = ["a", "b"].map(id => ({
    executor_type: id, kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-" + id, fields: [], label: id,
  }));
  const registry = { get: id => ({
    catalog: () => catalog.find(e => e.executor_type === id), capabilities: () => ({ start: true }),
  }) };
  const executors = { listCatalog: async () => catalog, unpinnedAgents: async () => [] };
  let store;
  function open(org = "org") {
    store?.close();
    store = new SqliteAuthorityStore(path);
    const host = { get: key => key === "authority" ? store : registry };
    return new PersonalAgentPools({ requireHost: () => host, orgId: () => org }, executors);
  }
  try {
    let pools = open();
    await pools.save("dev", { members: catalog.map(e => ({ executor_id: e.executor_type })) });
    await pools.save("backup", { members: [{ executor_id: "a" }] });
    for (const code of ["unauthorized", "throttled"]) {
      const lease = await pools.acquire("dev", catalog, {});
      lease.observe({ accepted: false, error: { code, retryAfterMs: 60000 } });
      await lease.release();
    }
    pools = open();
    const directory = await pools.list();
    assert.deepEqual(directory.pools.map(p => p.id), ["backup", "dev"]);
    const [one, two] = directory.pools[1].members;
    assert.equal(one.status, "credentials");
    assert.equal(two.status, "cooldown");
    assert.equal(two.starting, 0);
    assert.ok(two.retry_at > Date.now());
    await assert.rejects(pools.acquire("backup", catalog, {}), { code: "agent_pool_unavailable" });
    await pools.reset("backup", "a");
    pools = open();
    assert.equal((await pools.inspect("dev")).members[0].status, "ready");
    const prior = { recipe_id: "r", executor_type: "b", executor_config: {
      agent_pool_id: "dev", agent_pool_installation_id: "install-b",
    } };
    store.listWorkRuns = async () => [prior];
    await assert.rejects(pools.acquireRule("dev", { org_id: "org", id: "work" }, { id: "r", executor_config: {} }),
      { code: "agent_pool_unavailable" });
    assert.deepEqual((await open("other").list()).pools, []);
  } finally { store.close(); }
});

test("pool reads only eligible Agents and recovers after a fresh quota observation", async () => {
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const { connectionObservationView } = require("../dist/connection-observation");
  const catalog = ["a", "b", "chat"].map(id => ({
    executor_type: id, kind: "local_connector", agent: id !== "chat", source: "fixture",
    installation_id: id, fields: [], capabilities: { interactive: id === "a" },
  }));
  const prefs = new Map();
  const store = {
    getUiPref: async (_, key) => prefs.get(key) ?? null,
    putUiPref: async (_, key, value) => prefs.set(key, value),
    compareAndSetUiPref: async (_, key, expected, value) => {
      if ((prefs.get(key) ?? null) !== expected) return false;
      prefs.set(key, value);
      return true;
    },
    listWorkItems: async () => [], listWorkRunsByIds: async () => [], listDismissedActiveWorkRuns: async () => [],
  };
  const registry = { get: id => ({
    catalog: () => catalog.find(e => e.executor_type === id), capabilities: () => ({ start: true }),
  }) };
  const host = { get: key => key === "authority" ? store : registry };
  let remaining = 0;
  const reads = [];
  const open = () => new PersonalAgentPools({ requireHost: () => host, orgId: () => "org" },
    { listCatalog: async () => catalog }, async id => {
      reads.push(id);
      if (remaining === null) throw Error("private");
      return connectionObservationView({ authorization: "authenticated", token: "private",
        ...(id === "b" ? { agent_retry_at: new Date(Date.now() + 60000).toISOString() } : {}),
        quotas: [{ kind: "runs", scope: "agent_start", remaining, unlimited: false, secret: "private" }] });
    });
  const pools = open();
  await pools.save("test", { members: ["a", "b"].map(executor_id => ({ executor_id })) });
  const preview = await pools.preview("test", "interactive");
  assert.deepEqual(reads, ["a"]);
  assert.equal(preview.selected_executor_id, null);
  assert.equal(JSON.stringify(preview).includes("private"), false);
  assert.equal(prefs.size, 1);
  assert.deepEqual((await pools.preview("test")).members.map(m => m.status), ["exhausted", "rate_limited"]);
  await assert.rejects(pools.acquire("test", catalog, {}), { code: "agent_pool_unavailable" });
  remaining = null;
  const reopened = open();
  await assert.rejects(reopened.acquire("test", catalog, {}), { code: "agent_pool_unavailable" });
  remaining = 12;
  assert.equal((await reopened.preview("test")).selected_executor_id, "a");
  const lease = await reopened.acquire("test", catalog, {});
  assert.equal(lease.member.executor_id, "a");
  lease.observe({ accepted: true });
  await lease.release();
  assert.equal(reads.includes("chat"), false);
});

test("an observation write failure fences its member without blocking healthy siblings", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "member-write-failure.db"));
  const catalog = ["a", "b"].map(id => ({ executor_type: id, kind: "local_connector", agent: true,
    source: "fixture", installation_id: "install-" + id, fields: [], label: id }));
  const registry = { get: id => ({ catalog: () => catalog.find(e => e.executor_type === id), capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const pools = new PersonalAgentPools(runtime, { listCatalog: async () => catalog }, async id => ({
    authorization: id === "install-a" ? "unauthenticated" : "authenticated",
  }));
  try {
    await pools.save("test", { members: catalog.map(e => ({ executor_id: e.executor_type })) });
    const compare = store.compareAndSetUiPref.bind(store);
    store.compareAndSetUiPref = async (...args) => {
      if (args[1] === "agent_health_v1:install-a") throw new Error("member write unavailable");
      return compare(...args);
    };
    const selected = await pools.acquire("test", catalog, {});
    assert.equal(selected.member.executor_id, "b");
    await selected.release();
    assert.equal((await pools.inspect("test")).members.find(m => m.executor_id === "a").status, "unavailable");
    store.compareAndSetUiPref = compare;
    const next = await pools.acquire("test", catalog, {});
    assert.equal(next.member.executor_id, "b");
    await next.release();
    assert.equal(JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a")).blocked, "credentials");
  } finally { store.close(); }
});

test("failed persistence after a negative observation keeps the shared guard", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "negative-observation.db"));
  const entry = { executor_type: "a", kind: "local_connector", agent: true, source: "fixture", installation_id: "install-a", fields: [] };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const executors = { listCatalog: async () => [entry] };
  const pools = new PersonalAgentPools(runtime, executors, async () => ({ authorization: "unauthenticated" }));
  try {
    await pools.save("test", { members: [{ executor_id: "a" }] });
    const compare = store.compareAndSetUiPref.bind(store);
    store.compareAndSetUiPref = async (...args) => {
      if (args[1] === "agent_health_v1:install-a" && JSON.parse(args[2] ?? "null")?.checking) {
        throw new Error("observation result could not be saved");
      }
      return compare(...args);
    };
    await assert.rejects(pools.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    store.compareAndSetUiPref = compare;
    const raw = await store.getUiPref("org", "agent_health_v1:install-a");
    assert.ok(JSON.parse(raw).checking);
    const fresh = new PersonalAgentPools(runtime, executors, async () => ({ authorization: "authenticated" }));
    assert.equal((await fresh.preview("test")).members[0].status, "busy");
    await assert.rejects(fresh.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
  } finally { store.close(); }
});

test("a timed-out observer keeps its guard until explicitly recovered", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "timed-out-observation.db"));
  const entry = { executor_type: "a", kind: "local_connector", agent: true, source: "fixture", installation_id: "install-a", fields: [] };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  let complete;
  const pools = new PersonalAgentPools(runtime, { listCatalog: async () => [entry] }, () => new Promise(resolve => { complete = resolve; }));
  const schedule = global.setTimeout;
  try {
    await pools.save("test", { members: [{ executor_id: "a" }] });
    global.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 3000 ? 1 : ms, ...args);
    await assert.rejects(pools.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    const guard = JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a")).checking;
    assert.ok(guard);
    await assert.rejects(pools.resolveObservation("test", "a", guard, true, true), { code: "executor_busy" });
    complete({ authorization: "unauthenticated" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await pools.inspect("test")).members[0].observation_pending, true);
  } finally { global.setTimeout = schedule; store.close(); }
});

test("an unreadable member is fenced while siblings continue and reads can recover", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "member-read-failure.db"));
  const catalog = ["a", "b"].map(id => ({ executor_type: id, kind: "local_connector", agent: true,
    source: "fixture", installation_id: "install-" + id, fields: [], label: id }));
  const registry = { get: id => ({ catalog: () => catalog.find(e => e.executor_type === id), capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const pools = new PersonalAgentPools(runtime, { listCatalog: async () => catalog });
  try {
    await pools.save("test", { members: catalog.map(e => ({ executor_id: e.executor_type })) });
    const read = store.getUiPref.bind(store);
    let failed = true;
    store.getUiPref = async (...args) => {
      if (failed && args[1] === "agent_health_v1:install-a") throw new Error("member read unavailable");
      return read(...args);
    };
    const selected = await pools.acquire("test", catalog, {});
    assert.equal(selected.member.executor_id, "b");
    await selected.release();
    assert.equal((await pools.preview("test")).members.find(m => m.executor_id === "a").status, "unavailable");
    failed = false;
    const recovered = await pools.acquire("test", catalog, {});
    assert.equal(recovered.member.executor_id, "a");
    await recovered.release();
    failed = true;
    const cachedReadFailure = await pools.acquire("test", catalog, {});
    assert.equal(cachedReadFailure.member.executor_id, "b");
    await cachedReadFailure.release();
    failed = false;
    await store.putUiPref("org", "agent_health_v1:install-a", "invalid", new Date().toISOString());
    const corrupt = await pools.acquire("test", catalog, {});
    assert.equal(corrupt.member.executor_id, "b");
    await corrupt.release();
    assert.equal(await read("org", "agent_health_v1:install-a"), "invalid");
    const compare = store.compareAndSetUiPref.bind(store);
    store.compareAndSetUiPref = async (...args) => {
      if (args[1] === "agent_health_v1:install-a") {
        await store.putUiPref("org", args[1], JSON.stringify({ failures: 0, retryAt: 0, blocked: "configuration" }), new Date().toISOString());
        return false;
      }
      return compare(...args);
    };
    await assert.rejects(pools.reset("test", "a"), { code: "agent_health_conflict" });
    store.compareAndSetUiPref = compare;
    assert.equal((await pools.inspect("test")).members.find(m => m.executor_id === "a").status, "configuration");
    await store.putUiPref("org", "agent_health_v1:install-a", "invalid", new Date().toISOString());
    await pools.reset("test", "a");
    assert.equal((await pools.inspect("test")).members.find(m => m.executor_id === "a").status, "ready");
    const pending = await pools.acquire("test", catalog, {});
    assert.equal(pending.member.executor_id, "a");
    await store.putUiPref("org", "agent_health_v1:install-a", "invalid", new Date().toISOString());
    await assert.rejects(pools.reset("test", "a"), { code: "executor_busy" });
    await pending.release();
    await pools.reset("test", "a");
    await pools.save("only-a", { members: [{ executor_id: "a" }] });
    const unsaved = await pools.acquire("only-a", catalog, {});
    store.compareAndSetUiPref = async () => { throw new Error("write unavailable"); };
    unsaved.observe({ accepted: false, error: { code: "unauthorized" } });
    await unsaved.release();
    store.compareAndSetUiPref = compare;
    await store.putUiPref("org", "agent_health_v1:install-a", "invalid", new Date().toISOString());
    await assert.rejects(pools.reset("only-a", "a"), { code: "agent_health_conflict" });
    assert.equal(await read("org", "agent_health_v1:install-a"), "invalid");
  } finally { store.close(); }
});

test("preview and selection keep a pending recovery trial exclusive after reset", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "pending-probe-preview.db"));
  const catalog = ["a", "b"].map(id => ({ executor_type: id, kind: "local_connector", agent: true,
    source: "fixture", installation_id: "install-" + id, fields: [], label: id }));
  const registry = { get: id => ({ catalog: () => catalog.find(e => e.executor_type === id), capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const pools = new PersonalAgentPools(runtime, { listCatalog: async () => catalog });
  let state = "pending";
  let probe = true, pooled = true, bound = false, dismissed = false, overlap = false;
  const activeRun = () => ({ id: "probe", work_item_id: "app-chain:fixture:one", executor_type: "a", start_state: state,
    status: state === "uncertain" ? "waiting_human" : "running",
    ...(bound ? { external_run_id: "remote" } : {}),
    executor_config: { ...(pooled ? { agent_pool_id: "test" } : {}), agent_pool_installation_id: "install-a", agent_pool_probe: probe } });
  store.listWorkItems = async () => dismissed ? [] : [{ current_run_id: "probe" }];
  store.listWorkRunsByIds = async () => dismissed ? [] : [activeRun()];
  store.listDismissedActiveWorkRuns = async () => dismissed || overlap ? [activeRun()] : [];
  try {
    await pools.save("test", { members: catalog.map(e => ({ executor_id: e.executor_type, max_active: 4 })) });
    const preview = await pools.preview("test");
    assert.equal(preview.members.find(m => m.executor_id === "a").status, "busy");
    assert.deepEqual(preview.members.find(m => m.executor_id === "a").blocking_runs,
      [{ run_id: "probe", work_item_id: "app-chain:fixture:one", run_version: 0, start_state: "pending", can_resolve: false, can_recover: true }]);
    overlap = true;
    const raced = (await pools.preview("test")).members.find(m => m.executor_id === "a");
    assert.equal(raced.active, 1);
    assert.equal(raced.blocking_runs.length, 1);
    overlap = false;
    assert.equal(preview.selected_executor_id, "b");
    const lease = await pools.acquire("test", catalog, {});
    assert.equal(lease.member.executor_id, "b");
    await lease.release();
    probe = false;
    assert.equal((await pools.preview("test")).members.find(m => m.executor_id === "a").status, "busy");
    state = "uncertain";
    const uncertain = (await pools.preview("test")).members.find(m => m.executor_id === "a");
    assert.equal(uncertain.status, "busy");
    assert.equal(uncertain.blocking_runs[0].start_state, "uncertain");
    assert.equal(uncertain.blocking_runs[0].can_resolve, true);
    probe = false;
    bound = true;
    const boundRun = (await pools.preview("test")).members.find(m => m.executor_id === "a");
    assert.equal(boundRun.status, "busy");
    assert.equal(boundRun.blocking_runs[0].can_resolve, false);
    pooled = false;
    assert.equal((await pools.preview("test")).members.find(m => m.executor_id === "a").status, "ready");
    pooled = true;
    state = "submitted";
    assert.equal((await pools.preview("test")).members.find(m => m.executor_id === "a").status, "ready");
    dismissed = true;
    const cancelling = (await pools.preview("test")).members.find(m => m.executor_id === "a");
    assert.equal(cancelling.status, "busy");
    assert.equal(cancelling.blocking_runs[0].start_state, "submitted");
    assert.equal(cancelling.blocking_runs[0].can_resolve, false);
  } finally { store.close(); }
});

test("a delayed account read cannot dispatch after a concurrent health reset", async () => {
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const entry = { executor_type: "a", kind: "local_connector", agent: true, source: "fixture", installation_id: "i", fields: [] };
  const prefs = new Map();
  const store = {
    getUiPref: async (_, key) => prefs.get(key) ?? null,
    putUiPref: async (_, key, value) => prefs.set(key, value),
    compareAndSetUiPref: async (_, key, expected, value) => {
      if ((prefs.get(key) ?? null) !== expected) return false;
      prefs.set(key, value);
      return true;
    },
    listWorkItems: async () => [], listWorkRunsByIds: async () => [], listDismissedActiveWorkRuns: async () => [],
  };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const host = { get: key => key === "authority" ? store : registry };
  let complete, started;
  const requested = new Promise(resolve => { started = resolve; });
  const pools = new PersonalAgentPools({ requireHost: () => host, orgId: () => "org" },
    { listCatalog: async () => [entry] }, () => new Promise(resolve => { complete = resolve; started(); }));
  await pools.save("test", { members: [{ executor_id: "a" }] });
  prefs.set("agent_health_v1:i", JSON.stringify({ failures: 0, retryAt: 1, blocked: "credentials" }));
  const pending = pools.acquire("test", [entry], {});
  await requested;
  const guard = JSON.parse(prefs.get("agent_health_v1:i")).checking;
  await assert.rejects(pools.resolveObservation("test", "a", guard, true, true), { code: "executor_busy" });
  const peer = new PersonalAgentPools({ requireHost: () => host, orgId: () => "org" }, { listCatalog: async () => [entry] });
  await assert.rejects(peer.resolveObservation("test", "a", guard, true, true), { code: "executor_busy" });
  await assert.rejects(pools.reset("test", "a"), { code: "agent_health_conflict" });
  complete({ authorization: "authenticated" });
  await assert.rejects(pending, { code: "agent_pool_unavailable" });
});

test("independent pool routers refresh shared isolation and reset from storage", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "shared-health.db"));
  const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-a", fields: [], label: "Agent" };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const host = { get: key => key === "authority" ? store : registry };
  const runtime = { requireHost: () => host, orgId: () => "org" };
  const executors = { listCatalog: async () => [entry] };
  const first = new PersonalAgentPools(runtime, executors);
  const second = new PersonalAgentPools(runtime, executors);
  try {
    await first.save("test", { members: [{ executor_id: entry.executor_type }] });
    assert.equal((await second.inspect("test")).members[0].status, "ready");
    const lease = await first.acquire("test", [entry], {});
    lease.observe({ accepted: false, error: { code: "unauthorized" } });
    await lease.release();
    assert.equal((await second.inspect("test")).members[0].status, "credentials");
    await assert.rejects(second.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    await first.reset("test", entry.executor_type);
    assert.equal((await second.inspect("test")).members[0].status, "ready");
    const compare = store.compareAndSetUiPref.bind(store);
    let enteredWrite, unblockWrite;
    const entered = new Promise(resolve => { enteredWrite = resolve; });
    const gate = new Promise(resolve => { unblockWrite = resolve; });
    store.compareAndSetUiPref = async (...args) => {
      if (args[1] === "agent_health_v1:install-a") {
        enteredWrite();
        await gate;
        throw new Error("store unavailable");
      }
      return compare(...args);
    };
    const failedWrite = await first.acquire("test", [entry], {});
    failedWrite.observe({ accepted: false, error: { code: "unauthorized" } });
    await entered;
    const resetDuringWrite = first.reset("test", entry.executor_type);
    unblockWrite();
    await failedWrite.release();
    await assert.rejects(resetDuringWrite, /store unavailable/);
    assert.equal((await first.inspect("test")).members[0].status, "unavailable");
    await assert.rejects(first.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    await assert.rejects(first.reset("test", entry.executor_type), /store unavailable/);
    assert.equal((await first.inspect("test")).members[0].status, "unavailable");
    store.compareAndSetUiPref = compare;
    await first.reset("test", entry.executor_type);
    assert.equal((await second.inspect("test")).members[0].status, "ready");
  } finally { store.close(); }
});

test("late success cannot discard isolation after a health write fails", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "failed-health-late-success.db"));
  const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-a", fields: [], label: "Agent" };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const executors = { listCatalog: async () => [entry] };
  const pools = new PersonalAgentPools(runtime, executors);
  try {
    await pools.save("test", { members: [{ executor_id: entry.executor_type, max_active: 2 }] });
    const failure = await pools.acquire("test", [entry], {});
    const success = await pools.acquire("test", [entry], {});
    const compare = store.compareAndSetUiPref.bind(store);
    store.compareAndSetUiPref = async () => { throw new Error("store unavailable"); };
    failure.observe({ accepted: false, error: { code: "unauthorized" } });
    await failure.release();
    store.compareAndSetUiPref = compare;
    success.observe({ accepted: true });
    await success.release();
    assert.equal((await pools.inspect("test")).members[0].status, "unavailable");
    await assert.rejects(pools.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    assert.equal(JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a")).blocked, "credentials");
    const restarted = new PersonalAgentPools(runtime, executors);
    assert.equal((await restarted.inspect("test")).members[0].status, "credentials");
  } finally { store.close(); }
});

test("failed health persistence fences dispatch until conservative reconciliation succeeds", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "health-reconciliation.db"));
  const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-a", fields: [], label: "Agent" };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const pools = new PersonalAgentPools(runtime, { listCatalog: async () => [entry] });
  try {
    await pools.save("test", { members: [{ executor_id: entry.executor_type }] });
    const lease = await pools.acquire("test", [entry], {});
    const compare = store.compareAndSetUiPref.bind(store);
    store.compareAndSetUiPref = async () => { throw new Error("store unavailable"); };
    lease.observe({ accepted: false, error: { code: "ETIMEDOUT" } });
    await lease.release();
    assert.equal((await pools.preview("test")).members[0].status, "unavailable");
    await assert.rejects(pools.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    store.compareAndSetUiPref = compare;
    const next = await pools.acquire("test", [entry], {});
    assert.equal(JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a")).failures, 1);
    next.observe({ accepted: false, error: { code: "ETIMEDOUT" } });
    await next.release();
    assert.equal((await pools.inspect("test")).members[0].status, "cooldown");
    await pools.reset("test", entry.executor_type);
    const stale = await pools.acquire("test", [entry], {});
    store.compareAndSetUiPref = async () => { throw new Error("store unavailable"); };
    stale.observe({ accepted: false, error: { code: "unauthorized" } });
    await stale.release();
    await store.putUiPref("org", "agent_health_v1:install-a", JSON.stringify({ failures: 0, retryAt: 0, blocked: "configuration" }), new Date().toISOString());
    store.compareAndSetUiPref = compare;
    await assert.rejects(pools.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    assert.equal((await pools.inspect("test")).members[0].status, "configuration");
  } finally { store.close(); }
});

test("uncertain transient write and another router's fault require a recovery trial", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const path = join(await createRoot(), "uncertain-health.db");
  const firstStore = new SqliteAuthorityStore(path);
  const secondStore = new SqliteAuthorityStore(path);
  const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-a", fields: [], label: "Agent" };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const executors = { listCatalog: async () => [entry] };
  const runtime = store => ({ requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" });
  const first = new PersonalAgentPools(runtime(firstStore), executors);
  const second = new PersonalAgentPools(runtime(secondStore), executors);
  try {
    await first.save("test", { members: [{ executor_id: entry.executor_type, max_active: 2 }] });
    const a = await first.acquire("test", [entry], {});
    const b = await second.acquire("test", [entry], {});
    const compare = firstStore.compareAndSetUiPref.bind(firstStore);
    firstStore.compareAndSetUiPref = async () => { throw new Error("write outcome unknown"); };
    a.observe({ accepted: false, error: { code: "ETIMEDOUT" } });
    await a.release();
    b.observe({ accepted: false, error: { code: "ETIMEDOUT" } });
    await b.release();
    firstStore.compareAndSetUiPref = compare;
    await assert.rejects(first.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    const health = JSON.parse(await firstStore.getUiPref("org", "agent_health_v1:install-a"));
    assert.equal(health.failures, 1);
    assert.ok(health.retryAt > Date.now());
    assert.equal((await second.inspect("test")).members[0].status, "cooldown");
    const restarted = new PersonalAgentPools(runtime(secondStore), executors);
    assert.equal((await restarted.inspect("test")).members[0].status, "cooldown");
    await first.reset("test", entry.executor_type);
    const committed = await first.acquire("test", [entry], {});
    firstStore.compareAndSetUiPref = async (...args) => {
      await compare(...args);
      throw new Error("acknowledgement lost");
    };
    committed.observe({ accepted: false, error: { code: "ETIMEDOUT" } });
    await committed.release();
    firstStore.compareAndSetUiPref = compare;
    await assert.rejects(first.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    const ambiguous = JSON.parse(await firstStore.getUiPref("org", "agent_health_v1:install-a"));
    assert.equal(ambiguous.failures, 1);
    assert.ok(ambiguous.retryAt > Date.now());
  } finally { firstStore.close(); secondStore.close(); }
});

test("concurrent health failures merge without clearing newer isolation", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "health-cas.db"));
  const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-a", fields: [], label: "Agent" };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const host = { get: key => key === "authority" ? store : registry };
  const runtime = { requireHost: () => host, orgId: () => "org" };
  const executors = { listCatalog: async () => [entry] };
  const first = new PersonalAgentPools(runtime, executors);
  const second = new PersonalAgentPools(runtime, executors);
  try {
    await first.save("test", { members: [{ executor_id: entry.executor_type, max_active: 4 }] });
    const a = await first.acquire("test", [entry], {});
    const b = await second.acquire("test", [entry], {});
    const compare = store.compareAndSetUiPref.bind(store);
    let count = 0, release;
    const barrier = new Promise(resolve => { release = resolve; });
    store.compareAndSetUiPref = async (...args) => {
      if (++count <= 2) { if (count === 2) release(); await barrier; }
      return compare(...args);
    };
    a.observe({ accepted: false, error: { code: "unauthorized" } });
    b.observe({ accepted: false, error: { code: "wrong_target" } });
    await Promise.all([a.release(), b.release()]);
    assert.equal((await first.inspect("test")).members[0].status, "configuration");
    assert.equal((await second.inspect("test")).members[0].status, "configuration");
    assert.equal(JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a")).blocked, "configuration");
    await first.reset("test", entry.executor_type);
    const slowSuccess = await first.acquire("test", [entry], {});
    const freshFailure = await second.acquire("test", [entry], {});
    freshFailure.observe({ accepted: false, error: { code: "unauthorized" } });
    await freshFailure.release();
    slowSuccess.observe({ accepted: true });
    await slowSuccess.release();
    assert.equal((await first.inspect("test")).members[0].status, "credentials");
    await store.putUiPref("org", "agent_health_v1:install-a", JSON.stringify({ failures: 0, retryAt: 0, blocked: "configuration" }), new Date().toISOString());
    await assert.rejects(first.reset("test", entry.executor_type), { code: "agent_health_conflict" });
    assert.equal((await first.inspect("test")).members[0].status, "configuration");
    assert.equal(JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a")).blocked, "configuration");
  } finally { store.close(); }
});

test("concurrent transient failures count separately and isolate the member", async () => {
  const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
  const { PersonalAgentPools } = require("../dist/personal-agent-pools");
  const store = new SqliteAuthorityStore(join(await createRoot(), "health-transient-cas.db"));
  const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-a", fields: [], label: "Agent" };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const executors = { listCatalog: async () => [entry] };
  const first = new PersonalAgentPools(runtime, executors);
  const second = new PersonalAgentPools(runtime, executors);
  try {
    await first.save("test", { members: [{ executor_id: entry.executor_type, max_active: 4 }] });
    const a = await first.acquire("test", [entry], {});
    const b = await second.acquire("test", [entry], {});
    const compare = store.compareAndSetUiPref.bind(store);
    let count = 0, release;
    const barrier = new Promise(resolve => { release = resolve; });
    store.compareAndSetUiPref = async (...args) => {
      if (++count <= 2) { if (count === 2) release(); await barrier; }
      return compare(...args);
    };
    a.observe({ accepted: false, error: { code: "ETIMEDOUT" } });
    b.observe({ accepted: false, error: { code: "ETIMEDOUT" } });
    await Promise.all([a.release(), b.release()]);
    const health = JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a"));
    assert.equal(health.failures, 2);
    assert.ok(health.retryAt > Date.now());
    assert.equal((await first.inspect("test")).members[0].status, "cooldown");
    assert.equal((await second.inspect("test")).members[0].status, "cooldown");
    await assert.rejects(first.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
  } finally { store.close(); }
});
