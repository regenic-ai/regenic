const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { join } = require("node:path");
const { test } = require("node:test");
const { createRoot } = require("./personal-api-harness.cjs");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const { PersonalAgentPools } = require("../dist/personal-agent-pools");

test("separate processes merge concurrent failures and restore isolation after restart", { timeout: 20000 }, async () => {
  const path = join(await createRoot(), "process-health.db");
  const store = new SqliteAuthorityStore(path);
  const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-a", fields: [], label: "Agent" };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const pools = new PersonalAgentPools(runtime, { listCatalog: async () => [entry] });
  const children = [];
  async function receive(child, expected) {
    const [message] = await once(child, "message", { signal: AbortSignal.timeout(10000) });
    assert.equal(message.kind, expected, message.error);
    return message;
  }
  async function open() {
    const child = fork(join(__dirname, "fixtures/agent-pool-health-worker.cjs"), [path], {
      execArgv: ["--experimental-sqlite"], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    children.push(child);
    await receive(child, "ready");
    return child;
  }
  async function command(child, message, expected) {
    const response = receive(child, expected);
    child.send(message);
    return response;
  }
  try {
    await pools.save("test", { members: [{ executor_id: entry.executor_type, max_active: 4 }] });
    const [a, b] = await Promise.all([open(), open()]);
    await Promise.all([command(a, "start", "started"), command(b, "start", "started")]);
    await Promise.all([command(a, "fault", "prepared"), command(b, "fault", "prepared")]);
    await Promise.all([command(a, "resume", "written"), command(b, "resume", "written")]);
    const health = JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a"));
    assert.equal(health.failures, 2);
    assert.ok(health.retryAt > 1700000000000);
    const exits = [once(a, "exit"), once(b, "exit")];
    a.kill("SIGKILL");
    b.kill("SIGKILL");
    await Promise.all(exits);
    const restarted = await open();
    const result = await command(restarted, "inspect", "health");
    assert.equal(result.member.status, "cooldown");
    assert.equal(result.member.failures, 2);
  } finally {
    for (const child of children) if (child.connected) child.send("close");
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    store.close();
  }
});

test("a killed account observer leaves a durable cross-process fence", { timeout: 20000 }, async () => {
  const path = join(await createRoot(), "process-observation.db");
  const store = new SqliteAuthorityStore(path);
  const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
    installation_id: "install-a", fields: [], label: "Agent" };
  const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
  const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
  const executors = { listCatalog: async () => [entry] };
  const pools = new PersonalAgentPools(runtime, executors);
  let child;
  try {
    await pools.save("test", { members: [{ executor_id: entry.executor_type, max_active: 4 }] });
    child = fork(join(__dirname, "fixtures/agent-pool-health-worker.cjs"), [path, "hold-observation"], {
      execArgv: ["--experimental-sqlite"], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    assert.equal((await once(child, "message", { signal: AbortSignal.timeout(10000) }))[0].kind, "ready");
    const observing = once(child, "message", { signal: AbortSignal.timeout(10000) });
    child.send("start");
    assert.equal((await observing)[0].kind, "observing");
    const raw = await store.getUiPref("org", "agent_health_v1:install-a");
    assert.ok(JSON.parse(raw).checking);
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    let reads = 0;
    const restarted = new PersonalAgentPools(runtime, executors, async () => { reads++; return { authorization: "authenticated" }; });
    const view = await restarted.preview("test");
    assert.equal(view.members[0].status, "busy");
    assert.equal(view.members[0].observation_pending, true);
    await assert.rejects(restarted.acquire("test", [entry], {}), { code: "agent_pool_unavailable" });
    await assert.rejects(restarted.reset("test", entry.executor_type), { code: "executor_busy" });
    assert.equal(reads, 0);
    assert.equal(await store.getUiPref("org", "agent_health_v1:install-a"), raw);
    const guard = JSON.parse(raw).checking;
    await assert.rejects(restarted.resolveObservation("test", entry.executor_type, guard, false, true), { code: "invalid_confirmation" });
    await assert.rejects(restarted.resolveObservation("test", entry.executor_type, "00000000-0000-0000-0000-000000000000", true, true),
      { code: "agent_health_conflict" });
    const compare = store.compareAndSetUiPref.bind(store);
    store.compareAndSetUiPref = async (...args) => {
      await store.putUiPref("org", "agent_health_v1:install-a", JSON.stringify({ ...JSON.parse(raw), blocked: "configuration" }), new Date().toISOString());
      return compare(...args);
    };
    await assert.rejects(restarted.resolveObservation("test", entry.executor_type, guard, true, true), { code: "agent_health_conflict" });
    store.compareAndSetUiPref = compare;
    assert.equal(JSON.parse(await store.getUiPref("org", "agent_health_v1:install-a")).blocked, "configuration");
    await restarted.resolveObservation("test", entry.executor_type, guard, true, true);
    assert.equal((await restarted.inspect("test")).members[0].status, "configuration");
    await restarted.reset("test", entry.executor_type);
    const resumed = await restarted.acquire("test", [entry], {});
    await resumed.release();
    assert.equal(reads, 1);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    store.close();
  }
});
