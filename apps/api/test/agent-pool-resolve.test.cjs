const assert = require("node:assert/strict");
const { test } = require("node:test");
const { PersonalWorkService } = require("../dist/personal-work.service");

test("pool resolution checks identity, confirmation and run version before dismissing", async () => {
  const item = { id: "work", org_id: "org", current_run_id: "run", status: "waiting_human", version: 3 };
  let current = { id: "run", org_id: "org", work_item_id: item.id, status: "waiting_human", start_state: "uncertain", version: 7,
    executor_config: { agent_pool_id: "pool", agent_pool_installation_id: "install-a" } };
  let calls = 0;
  const authority = {
    getWorkRun: async () => current,
    getWorkItem: async () => item,
    dismissWorkItem: async input => {
      calls++;
      assert.equal(input.expected_run_id, "run");
      assert.equal(input.expected_run_version, 7);
      return { outcome: "applied", item, run: current, deliveries: [] };
    },
  };
  const service = Object.create(PersonalWorkService.prototype);
  service.agentPools = { read: async () => ({ members: [{ executor_id: "agent", installation_id: "install-a" }] }) };
  service.runtime = { orgId: () => "org", requireHost: () => ({ get: () => authority }) };
  service.waits = { drop: () => {} };
  service.supervise = { clearWriteBackOverride: () => {} };
  service.publishCommittedWorkUpdate = () => {};
  await assert.rejects(service.resolveAgentPoolStart("pool", "agent", "run", 7, false, true), { code: "invalid_confirmation" });
  await assert.rejects(service.resolveAgentPoolStart("pool", "agent", "run", 7, true, false), { code: "invalid_confirmation" });
  await assert.rejects(service.resolveAgentPoolStart("pool", "agent", "run", 6, true, true), { code: "execution_start_conflict" });
  current = { ...current, external_run_id: "remote" };
  await assert.rejects(service.resolveAgentPoolStart("pool", "agent", "run", 7, true, true), { code: "execution_start_conflict" });
  current = { ...current, external_run_id: undefined, executor_config: {} };
  await assert.rejects(service.resolveAgentPoolStart("pool", "agent", "run", 7, true, true), { code: "not_found" });
  assert.equal(calls, 0);
  current = { ...current, executor_config: { agent_pool_id: "pool", agent_pool_installation_id: "install-a" } };
  assert.deepEqual(await service.resolveAgentPoolStart("pool", "agent", "run", 7, true, true),
    { work_item_id: "work", run_id: "run", status: "resolved" });
  assert.equal(calls, 1);
});
