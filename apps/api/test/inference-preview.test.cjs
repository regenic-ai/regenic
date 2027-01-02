const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ChannelDriverRegistry } = require("@regenic/domain");
const { InferenceResourcesService } = require("../dist/inference-resources.service");

function fixture() {
  const calls = [];
  const rows = ["one", "two", "chat", "foreign", "off", "unbound"].map(id => ({
    id, org_id: id === "foreign" ? "other" : "org", status: id === "off" ? "disabled" : "enabled",
    kind: "local_connector", name: id, config: id === "unbound" ? {} : { installation_id: id },
  }));
  const installs = rows.map(r => ({ ...r, connector_type: r.id === "chat" ? "chat" : "agent" }));
  const samples = {
    one: { access: "allowed", requests: 3, private: "secret" },
    two: { access: "allowed", requests: 1 },
    api: { access: "allowed", tokens: 300, requests: 4, secret: "private" },
  };
  const drivers = new ChannelDriverRegistry().register({
    connector_type: "agent", inferenceBilling: "included", capabilities: () => ({ execute: true }),
    async inferenceCapacity(row, model) {
      calls.push([row.id, model]);
      if (!samples[row.id]) throw new Error("sensitive");
      return samples[row.id];
    },
  }).register({
    connector_type: "chat", capabilities: () => ({ execute: false }),
    observeConnection() { throw new Error("ordinary connections cannot be probed"); },
  });
  const services = {
    authority: { listInstallations: async () => installs, listExecutorInstallations: async () => rows },
    executors: { get: () => ({ capabilities: () => ({ start: true }) }) },
    model: { inferenceModel: "model", inferenceBilling: "paid", inferenceCapacity: () => samples.api },
  };
  const host = { get: name => services[name] };
  const service = new InferenceResourcesService({ orgId: () => "org", requireHost: () => host }, drivers);
  return { service, calls, samples, installs, services };
}

const scenario = {
  ids: ["api", "agent:two", "agent:one"], model: "model", requests: 2, tokens: 300,
  cost: 8, budget: 10, reserved: 2, allow_paid: true,
};

test("resource discovery is local, explicitly bound and excludes chats, disabled and foreign resources", async () => {
  const { service, calls, installs } = fixture();
  assert.deepEqual((await service.inferenceOptions()).map(i => i.id), ["agent:one", "agent:two", "api"]);
  assert.deepEqual(calls, []);
  installs[0].plugin_mark = "missing";
  await assert.rejects(service.previewInference(scenario), { httpStatus: 404 });
  assert.deepEqual(calls, []);
});

test("P1 prefers included known capacity, supports an exact paid budget and never falls back from a pin", async () => {
  const { service, calls, samples } = fixture();
  const first = await service.previewInference(scenario);
  assert.deepEqual(first.decision, { account_id: "agent:one", reason: "ranked" });
  assert.equal(JSON.stringify(first).includes("secret"), false);
  assert.deepEqual(calls, [["two", "model"], ["one", "model"]]);
  calls.length = 0;
  const pinned = await service.previewInference({ ...scenario, pin: "agent:two" });
  assert.deepEqual(pinned.decision, { reason: "pin_unavailable" });
  assert.deepEqual(calls, [["two", "model"]]);
  samples.one.requests = 1;
  // Two balances of one cannot be combined into one route for two requests.
  assert.equal((await service.previewInference(scenario)).decision.account_id, "api");
  for (const change of [{ reserved: 3 }, { budget: undefined }, { cost: undefined }, { allow_paid: false },
    { tokens: 301 }, { model: "wrong-model" }]) {
    const result = await service.previewInference({ ...scenario, ...change, allow_unknown: true });
    assert.equal(result.decision.reason, "no_eligible_account");
  }
});

test("unknown quota is opt-in and cannot override access, invalid data or probe failure", async () => {
  const { service, samples } = fixture();
  const input = { ...scenario, ids: ["agent:one"] };
  samples.one.requests = null;
  assert.equal((await service.previewInference(input)).decision.reason, "no_eligible_account");
  input.allow_unknown = true;
  assert.equal((await service.previewInference(input)).decision.account_id, "agent:one");
  for (const sample of [null, { access: "denied", requests: "unlimited" },
    { access: "unknown", requests: 20 }, { access: "allowed", requests: -1 }]) {
    samples.one = sample;
    const result = await service.previewInference({ ...input, org_id: "other", billing: "included" });
    assert.equal(result.decision.reason, "no_eligible_account");
    assert.equal(JSON.stringify(result).includes("sensitive"), false);
  }
});

test("malformed scenarios and stale IDs fail before provider calls", async () => {
  const { service, calls } = fixture();
  for (const change of [{ ids: [] }, { ids: ["api", "api"] }, { pin: "other" }, { cost: 0 },
    { tokens: 0 }, { requests: 1.5 }, { budget: -1 }, { allow_paid: "true" }, { model: " " }]) {
    await assert.rejects(service.previewInference({ ...scenario, ...change }), { httpStatus: 400 });
  }
  await assert.rejects(service.previewInference({ ...scenario, ids: ["agent:foreign"] }), { httpStatus: 404 });
  assert.deepEqual(calls, []);
});

test("provider units and USD budgets stay separate and manual limits cannot expand observed funds", async () => {
  const { service, samples } = fixture();
  samples.one.meter = { unit: "credits", rate: 2, per: "request", remaining: 6 };
  samples.api.meter = { unit: "USD", rate: 0.0001, per: "token", remaining: 0.05 };
  const input = { ...scenario, cost: undefined, budget: undefined };
  const result = await service.previewInference(input);
  assert.deepEqual(result.rows[2].estimate, {
    unit: "credits", remaining: 6, basis: "request", cost: 4, observed_budget: true,
  });
  assert.equal(result.rows[0].budget, "available");
  assert.equal(result.rows[0].estimate.basis, "token");
  assert.equal(result.decision.account_id, "agent:one");
  for (const change of [{ cost: 8 }, { budget: 4 }, { reserved: 3 }]) {
    const preview = await service.previewInference({ ...input, ...change, pin: "api" });
    assert.equal(preview.decision.reason, "pin_unavailable");
  }
  samples.api.meter.remaining = 0;
  assert.equal((await service.previewInference({ ...scenario, budget: 999, cost: 1, pin: "api" })).decision.reason, "pin_unavailable");
  samples.api.meter.rate = -1;
  assert.equal((await service.previewInference({ ...scenario, pin: "api" })).rows[0].access, "unknown");
});

test("only the selected resource source is required, even when another source is unavailable", async () => {
  const { service, services } = fixture();
  const unavailable = () => { throw new Error("unrelated service accessed"); };
  Object.defineProperty(services, "model", { get: unavailable });
  assert.equal((await service.previewInference({ ...scenario, pin: "agent:one" })).decision.account_id, "agent:one");
  const api = fixture();
  Object.defineProperty(api.services, "authority", { get: unavailable });
  assert.equal((await api.service.previewInference({ ...scenario, pin: "api" })).decision.account_id, "api");
});

test("included accounts must cover the task in provider units even when pinned", async () => {
  const { service, samples } = fixture();
  const meter = samples.one.meter = { unit: "credits", rate: 2, per: "request", remaining: 4 };
  const pin = { ...scenario, pin: "agent:one", allow_unknown: true, budget: 999 };
  assert.equal((await service.previewInference(pin)).decision.account_id, pin.pin);
  for (const remaining of [3, 0]) {
    meter.remaining = remaining;
    assert.equal((await service.previewInference(pin)).decision.reason, "pin_unavailable");
    assert.equal((await service.previewInference(scenario)).decision.account_id, "api");
  }
  meter.rate = 0;
  assert.equal((await service.previewInference(pin)).decision.account_id, pin.pin);
  meter.rate = null;
  assert.equal((await service.previewInference(pin)).decision.reason, "pin_unavailable");
});
