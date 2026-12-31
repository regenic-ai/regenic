const assert = require("node:assert/strict");
const { test } = require("node:test");
const { join } = require("node:path");
const { createRoot, startPersonalApi, startDshWebStub } = require("./personal-api-harness.cjs");

test("two DSH endpoints share new chains while replays and existing chains stay pinned", async () => {
  const root = await createRoot();
  const options = {};
  const a = await startDshWebStub(options);
  const b = await startDshWebStub();
  const { app, origin } = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
  async function request(path, body, expected = body ? 201 : 200) {
    const response = await fetch(origin + "/v1/me/" + path, body ? {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    } : {});
    const result = await response.json();
    assert.equal(response.status, expected, path + " " + JSON.stringify(result));
    return result;
  }
  async function install(server) {
    const row = await request("connectors", {
      connector_type: "dsh-session", config: { transport: "web", base_url: server.origin },
    });
    const mounted = (await request("executors")).find(entry => entry.installation_id === row.id);
    if (mounted) return mounted.executor_type;
    const pinned = await request("executors", { kind: "local_connector", config: { installation_id: row.id } });
    return pinned.id;
  }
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
    options.rejectCreate = false;
    await request(pool + "/members/" + x + "/reset", {});
    assert.equal((await request(pool)).members[0].status, "ready");
    await request(pool, { members: members.map(m => ({ ...m, draining: true })) });
    assert.deepEqual((await request(pool)).members.map(m => m.status), ["draining", "draining"]);
    assert.equal((await request("runs", run)).run_id, first.run_id);
    await request("runs", { ...run, chain_id: "three", client_request_id: "three" }, 409);
    assert.deepEqual([a.prompts.length, b.prompts.length], [1, 2]);
  } finally {
    await app.close();
  }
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
  const pools = new PersonalAgentPools({}, { listCatalog: async () => entries });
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
