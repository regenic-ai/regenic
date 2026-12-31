const assert = require("node:assert/strict");
const { test } = require("node:test");
const { AgentPoolRouter } = require("../dist");

const member = (id, active = 0, max_active = 1) => ({
  executor_id: id, installation_id: "i-" + id, available: true, draining: false, active, max_active,
});
const a = member("a");
const b = member("b");

test("least utilization rotates ties, counts pending starts and refuses overload", () => {
  const router = new AgentPoolRouter();
  const take = () => router.acquire("org", [a, b]);
  const first = take();
  assert.equal(first.member.executor_id, "a");
  assert.equal(take().member.executor_id, "b");
  assert.equal(take(), undefined);
  first.finish();
  first.finish();
  assert.equal(router.inspect("org", a).starting, 0);
  assert.equal(router.acquire("org", [{ ...a, draining: true }, { ...b, available: false }]), undefined);
  assert.equal(router.acquire("other", [member("a", 1, 2), member("b", 1, 4)]).member.executor_id, "b");
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const lease = router.acquire("fresh", [a, b]);
    ids.push(lease.member.executor_id);
    lease.finish({ kind: "accepted" });
  }
  assert.deepEqual(ids, ["a", "b", "a", "b"]);
});

test("credential and configuration faults isolate the installation across pools until reset", () => {
  const router = new AgentPoolRouter();
  for (const kind of ["credentials", "configuration"]) {
    const bad = router.acquire("org", [a]);
    assert.equal(router.reset("org", a.installation_id), false);
    bad.finish({ kind });
    assert.equal(router.inspect("org", { ...a, executor_id: "alias" }).status, kind);
    assert.equal(router.inspect("other", a).status, "ready");
    assert.equal(router.inspect("org", b).status, "ready");
    assert.equal(router.acquire("org", [a]), undefined);
    assert.ok(router.reset("org", a.installation_id));
  }
});

test("transient failures back off, honor retry-after and admit one recovery start", () => {
  let now = 100;
  const router = new AgentPoolRouter(() => now, () => 0);
  const candidate = member("a", 0, 4);
  const take = () => router.acquire("org", [candidate]);
  const inspect = () => router.inspect("org", candidate);
  take().finish({ kind: "transient" });
  assert.equal(inspect().status, "ready");
  take().finish({ kind: "transient" });
  assert.equal(inspect().status, "cooldown");
  assert.equal(take(), undefined);
  now = inspect().retry_at;
  const trial = take();
  assert.equal(trial.member.status, "probe");
  assert.equal(take(), undefined);
  trial.finish({ kind: "throttled", retry_after_ms: 60000 });
  assert.equal(inspect().retry_at, now + 60000);
  now += 60000;
  take().finish({ kind: "accepted" });
  assert.equal(inspect().status, "ready");
  assert.equal(inspect().retry_at, undefined);
});
