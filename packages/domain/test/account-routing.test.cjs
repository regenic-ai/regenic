const assert = require("node:assert/strict");
const { it } = require("node:test");
const { selectAccount, projectAccountCapacity } = require("../dist");

const request = { org_id: "one" };
const a = Object.freeze({
  ...request, account_id: "a", enabled: true, billing: "included",
  priority: 10, availability: "available",
});
const b = { ...a, account_id: "b", priority: 1 };
const paid = { ...b, billing: "paid", budget: "available" };

it("keeps a pin and never substitutes a different identity", () => {
  const pin = { ...request, pinned_account_id: "a" };
  assert.deepEqual(selectAccount(pin, [b, a]), { account_id: "a", reason: "pinned" });
  for (const patch of [{ enabled: false }, { availability: "blocked" }, { org_id: "two" }]) {
    assert.deepEqual(selectAccount(pin, [b, { ...a, ...patch }]), { reason: "pin_unavailable" });
  }
  assert.equal(selectAccount({ ...request, pinned_account_id: "" }, [b]).reason, "pin_unavailable");
});

it("rejects ambiguous bindings and isolates organizations", () => {
  assert.equal(selectAccount(request, [a, a]).reason, "invalid_pool");
  assert.equal(selectAccount(request, [{ ...a, org_id: "two" }]).reason, "no_eligible_account");
  assert.equal(selectAccount(request, [{ ...a, priority: NaN }]).reason, "invalid_pool");
});

it("requires consent and a known sufficient budget, even with a pin", () => {
  const pin = { ...request, pinned_account_id: "b", allow_unknown: true };
  assert.equal(selectAccount(pin, [paid]).reason, "pin_unavailable");
  const consent = { ...pin, allow_paid: true };
  for (const budget of [undefined, "unknown", "blocked"]) {
    assert.equal(selectAccount(consent, [{ ...paid, budget }]).reason, "pin_unavailable");
  }
  assert.equal(selectAccount(consent, [paid]).account_id, "b");
});

it("ranks by certainty, included usage, priority and stable ID without mutation", () => {
  const policy = { ...request, allow_paid: true, allow_unknown: true };
  const unknown = { ...a, availability: "unknown" };
  assert.equal(selectAccount(request, [unknown]).reason, "no_eligible_account");
  assert.equal(selectAccount(policy, [unknown]).account_id, "a");
  assert.equal(selectAccount(policy, [unknown, paid]).account_id, "b");
  assert.equal(selectAccount(policy, [paid, a]).account_id, "a");
  assert.equal(selectAccount(policy, [a, b]).account_id, "b");
  const tied = { ...b, priority: a.priority };
  for (const pool of [[tied, a], [a, tied]]) {
    assert.deepEqual(selectAccount(policy, Object.freeze(pool)), { account_id: "a", reason: "ranked" });
  }
});

it("checks shared holds and every applicable window without spending capacity", () => {
  const shared = Object.freeze({ remaining: 100, reserved: 70 });
  const snapshots = new Map([["project", shared], ["rpm", { remaining: 1, reserved: 0 }]]);
  const capacity = (...entries) => projectAccountCapacity(new Map(entries), snapshots);
  assert.equal(capacity(["project", 40]), "blocked");
  assert.equal(capacity(["project", 30], ["rpm", 1]), "available");
  assert.equal(capacity(["project", 1], ["rpm", 2]), "blocked");
  assert.equal(capacity(["missing", 1], ["project", 40]), "blocked");
  assert.equal(capacity(["missing", 1], ["project", 30]), "unknown");
  assert.equal(capacity(), "unknown");
});

it("distinguishes missing observations from invalid accounting values", () => {
  const check = (remaining, reserved, demand = 1) => projectAccountCapacity(
    new Map([["credits", demand]]), new Map([["credits", { remaining, reserved }]]),
  );
  assert.equal(check(null, 0), "unknown");
  assert.equal(check(0, 0), "blocked");
  assert.equal(check(1, -1), "blocked");
  assert.equal(check(Infinity, 0), "blocked");
  assert.equal(check(10, 0, 0), "blocked");
  assert.equal(check(10, 0, 1.5), "blocked");
});

it("does not override a hard limit with the unknown-capacity option", () => {
  const policy = { ...request, allow_unknown: true };
  const candidate = { ...a, budget: "unknown", availability: "unknown" };
  assert.deepEqual(selectAccount(policy, [candidate]), { reason: "no_eligible_account" });
});
