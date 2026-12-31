const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PersonalConnectorService } = require("../dist/personal-connector.service");

function fixture(mode, observeConnection) {
  const service = Object.create(PersonalConnectorService.prototype);
  const store = {
    findInstallation: async id => ({
      id, org_id: id === "foreign" ? "other" : "org", connector_type: "test",
      status: id === "disabled" ? "disabled" : "enabled", plugin_mark: id === "removed",
      credentials_ref: "secret",
    }),
  };
  service.runtime = { orgId: () => "org", requireHost: () => ({ get: () => store }) };
  service.drivers = { get: () => ({ installCatalog: () => ({ identity: { mode } }), observeConnection }) };
  return service;
}

test("only observes the requested installation and returns display fields", async () => {
  const calls = [];
  const service = fixture("shared", async row => {
    calls.push(row.id);
    return { authorization: "authenticated", secret: row.credentials_ref, quotas: [
      { kind: "messages", remaining: 8, limit: 10, unit: "requests", unlimited: false, token: "secret" },
      { kind: "premium", remaining_percent: 42, unlimited: false },
      { kind: "invalid", remaining_percent: 101, unlimited: false },
    ] };
  });
  assert.deepEqual(await service.connectionObservation("one"), {
    authorization: "authenticated", quotas: [
      { kind: "messages", remaining: 8, limit: 10, unit: "requests", unlimited: false },
      { kind: "premium", remaining_percent: 42, unlimited: false },
    ],
  });
  await assert.rejects(service.connectionObservation("foreign"), /not found/);
  for (const id of ["removed", "disabled"]) assert.equal(await service.connectionObservation(id), null);
  assert.deepEqual(calls, ["one"]);
});

test("no identity or observer means no probe, failures remain unknown", async () => {
  let calls = 0;
  const fail = async () => { calls++; throw Error("secret"); };
  assert.equal(await fixture("none", fail).connectionObservation("local"), null);
  assert.equal(await fixture(undefined).connectionObservation("old"), null);
  assert.equal(calls, 0);
  assert.deepEqual(await fixture("isolated", fail).connectionObservation("new"), { authorization: "unknown", quotas: [] });
});

test("decimal wallet values are display-only and preserve precision across the API", async () => {
  const service = fixture("isolated", async () => ({ authorization: "authenticated", quotas: [
    { kind: "bonus", remaining_decimal: "1.23450000000000000001", unit: "USD", unlimited: false },
    { kind: "other", remaining_decimal: "private identifier", unlimited: false },
  ] }));
  const { quotas } = await service.connectionObservation("one");
  assert.deepEqual(quotas, [
    { kind: "bonus", remaining_decimal: "1.23450000000000000001", unit: "USD", unlimited: false },
    { kind: "other", unlimited: false },
  ]);
});
