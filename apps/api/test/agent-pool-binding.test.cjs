const assert = require("node:assert/strict");
const { test } = require("node:test");
const { PersonalWorkSupervise } = require("../dist/personal-work-supervise");
const { PersonalWorkService } = require("../dist/personal-work.service");
const { workExecutorMatchesInstallation } = require("../dist/personal-executor-binding");

test("pooled recovery and cancellation never use a replacement installation", async () => {
  let statusCalls = 0, cancelCalls = 0;
  const run = { id: "run", org_id: "org", work_item_id: "work", executor_type: "agent",
    status: "waiting_human", start_state: "uncertain", external_run_id: "remote",
    executor_config: { agent_pool_id: "pool", agent_pool_installation_id: "original" } };
  const item = { id: "work", org_id: "org", status: "waiting_human", current_run_id: "run" };
  const executor = { catalog: () => ({ installation_id: "replacement" }), capabilities: () => ({}),
    status: async () => { statusCalls++; return { status: "running", external_run_id: "remote" }; },
    cancel: async () => { cancelCalls++; } };
  const authority = { getWorkRun: async () => run, getWorkItem: async () => ({ ...item, status: "skipped" }) };
  const host = { get: key => key === "authority" ? authority : { get: () => executor } };
  const runtime = { requireHost: () => host };
  const channel = { contextFor: () => ({}) };
  const supervise = new PersonalWorkSupervise(runtime, channel);
  await supervise.refreshOne(item, null, run);
  await supervise.refreshOne({ ...item, status: "running" }, null, { ...run, status: "running", start_state: "submitted" });
  assert.equal(statusCalls, 0);
  const service = Object.create(PersonalWorkService.prototype);
  service.runtime = runtime;
  service.channel = channel;
  await assert.rejects(service.executeCancellationJob({ org_id: "org", run_id: "run" }, {}), /cancel_executor_binding_changed/);
  assert.equal(cancelCalls, 0);
  assert.equal(statusCalls, 0);
  assert.equal(workExecutorMatchesInstallation({ executor_config: {} }, executor), true);
  assert.equal(workExecutorMatchesInstallation(run, { catalog: () => { throw new Error("missing"); } }), false);
});

test("a replacement installation cannot receive a pooled answer, input or tool result", async () => {
  const { openRunQuestions } = require("@regenic/domain");
  const run = { id: "run", org_id: "org", work_item_id: "work", executor_type: "agent",
    status: "running", start_state: "submitted", external_run_id: "remote",
    executor_config: { agent_pool_id: "pool", agent_pool_installation_id: "original" },
    prompts: [{ prompt_id: "choice", title: "Choice", presentation: "choice",
      questions: [{ id: "confirm", prompt: "Continue?", options: [{ label: "yes" }] }] }] };
  const item = { id: "work", recipe_id: "recipe", current_run_id: run.id };
  const recipe = { id: "recipe" };
  const loaded = { item, recipe, run };
  const answer = { prompt_id: "choice", answers: [{ id: "confirm", selected: ["yes"] }] };
  let installation = "replacement";
  const calls = [];
  const executor = { catalog: () => ({ installation_id: installation }), capabilities: () => ({ steer: true }),
    resume: async input => { calls.push(input); return {}; } };
  const authority = { getWorkItemByThread: async () => item, getWorkItem: async () => null,
    getActiveWorkRun: async () => run, getRecipe: async () => recipe, getWorkRun: async () => run,
    getRunInput: async () => null, getRunAnswer: async () => null,
    claimRunInput: assert.fail, claimRunAnswer: assert.fail };
  const service = Object.create(PersonalWorkService.prototype);
  service.runtime = { orgId: () => "org", requireHost: () => ({
    get: key => key === "authority" ? authority : { get: () => executor },
  }) };
  service.executors = { ensureMounted: async () => {} };
  service.loadOwnedRun = async () => loaded;
  service.channel = { contextFor: () => ({}) };
  service.supervise = { applyHandle: async () => {} };
  service.clientTools = { claimResume: assert.fail };
  await assert.rejects(service.answerRun(run.id, { client_request_id: "answer-1",
    question_id: openRunQuestions(run)[0].question_id, answers: answer.answers }), { code: "unavailable" });
  await assert.rejects(service.steerRun(run.id, { client_request_id: "input-1", text: "follow" }),
    { code: "steer_unsupported" });
  await service.resumeClientTools(loaded);
  await assert.rejects(service.afterPrompt("thread", answer, run.id), { code: "unavailable" });
  assert.deepEqual(calls, []);
  installation = "original";
  await service.afterPrompt("thread", answer, run.id);
  assert.deepEqual(calls.map(call => call.answer), [answer]);
});
