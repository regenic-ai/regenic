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

const account = (m, remaining, extra = {}) => ({ ...m, observation: {
  authorization: "authenticated",
  quotas: [{ kind: "runs", scope: "agent_start", remaining, limit: 10, unit: "requests", unlimited: false }],
  ...extra,
} });

test("preview and admission use the same load and quota ordering without consuming a turn", () => {
  const r = new AgentPoolRouter();
  const rows = [account(a, 2), account(b, 9)];
  for (let i = 0; i < 3; i++) assert.equal(r.preview("o", rows).selected_executor_id, "b");
  assert.equal(r.preview("o", [a, b]).selected_executor_id, "a");
  const lease = r.acquire("o", rows);
  assert.equal(lease.member.executor_id, "b");
  assert.equal(r.preview("o", rows).selected_executor_id, "a");
  lease.finish({ kind: "accepted" });
  assert.equal(r.preview("o", [rows[0], account(member("b", 1, 4), 10)]).selected_executor_id, "a");
  assert.equal(r.preview("o", [account(a, 0), b]).selected_executor_id, "b");
  assert.equal(r.inspect("o", account(a, 0, { quotas: [
    { kind: "other", unlimited: false, remaining: 0 },
    { scope: "agent_start", kind: "runs", unlimited: true, remaining: 0 },
  ] })).status, "ready");
  const last = account(member("a", 0, 5), 1);
  const pending = r.acquire("o", [last]);
  assert.equal(r.acquire("o", [last]), undefined);
  pending.finish();
});

test("denials survive unknown reads, require fresh evidence and allow one recovery trial", () => {
  let now = 100;
  const r = new AgentPoolRouter(() => now, () => 0);
  const candidate = member("a", 0, 4);
  const ok = account(candidate, 4);
  const empty = account(candidate, 0);
  r.observe("o", empty);
  assert.equal(r.inspect("o", candidate).status, "exhausted");
  assert.equal(r.inspect("other", candidate).status, "ready");
  r.observe("o", account(candidate, 0, { agent_retry_at: new Date(9000).toISOString() }));
  assert.equal(r.inspect("o", candidate).status, "cooldown");
  assert.equal(r.shouldObserve("o", candidate), false);
  now = 9000;
  assert.equal(r.shouldObserve("o", candidate), true);
  r.observe("o", ok);
  const attempt = r.acquire("o", [ok]);
  assert.equal(attempt.member.status, "probe");
  assert.equal(r.acquire("o", [ok]), undefined);
  attempt.finish({ kind: "credentials" });
  assert.equal(r.acquire("o", [ok]), undefined);
  now += 30000;
  assert.equal(r.acquire("o", [candidate]), undefined);
  const trial = r.acquire("o", [ok]);
  assert.equal(trial.member.status, "probe");
  assert.equal(r.acquire("o", [ok]), undefined);
  trial.finish({ kind: "accepted" });
  assert.equal(r.inspect("o", candidate).status, "ready");
  r.observe("o", account(candidate, 1, { authorization: "unauthenticated" }));
  assert.equal(r.acquire("o", [candidate]), undefined);
  r.acquire("o", [ok]).finish({ kind: "configuration" });
  assert.equal(r.acquire("o", [ok]), undefined);
});

test("only the exhausted window can reopen admission, with a single trial after refill", () => {
  const router = new AgentPoolRouter();
  const row = member("a", 0, 3);
  router.observe("org", account(row, 0));
  const unrelated = account(row, 2, { quotas: [
    { kind: "other", scope: "agent_start", remaining: 2, unlimited: false },
  ] });
  router.observe("org", unrelated);
  assert.equal(router.inspect("org", row).status, "exhausted");
  const refilled = account(row, 3);
  assert.equal(router.preview("org", [refilled]).members[0].status, "probe");
  router.observe("org", refilled);
  const trial = router.acquire("org", [refilled]);
  assert.equal(trial.member.status, "probe");
  assert.equal(router.acquire("org", [refilled]), undefined);
  trial.finish({ kind: "accepted" });
  assert.equal(router.inspect("org", row).status, "ready");
});

test("a late successful start cannot clear a newer fault from another in-flight start", () => {
  let now = 100;
  const router = new AgentPoolRouter(() => now, () => 0);
  const row = member("a", 0, 3);
  const late = router.acquire("org", [row]);
  const fault = router.acquire("org", [row]);
  fault.finish({ kind: "throttled", retry_after_ms: 60000 });
  late.finish({ kind: "accepted" });
  assert.equal(router.inspect("org", row).status, "cooldown");
  assert.equal(router.health("org", row.installation_id).retryAt, now + 60000);
  now += 60000;
  const trial = router.acquire("org", [row]);
  trial.finish({ kind: "accepted" });
  assert.equal(router.inspect("org", row).status, "ready");
});

test("concurrent configuration faults take precedence over credential faults", () => {
  const router = new AgentPoolRouter();
  const row = member("a", 0, 3);
  const one = router.acquire("org", [row]);
  const two = router.acquire("org", [row]);
  one.finish({ kind: "credentials" });
  two.finish({ kind: "configuration" });
  assert.equal(router.inspect("org", row).status, "configuration");
});

test("a failed credential recovery keeps its authorization requirement through cooldown and restart", () => {
  let now = 100;
  const router = new AgentPoolRouter(() => now, () => 0);
  const row = member("a", 0, 3);
  const authenticated = account(row, 5);
  router.acquire("org", [row]).finish({ kind: "credentials" });
  now += 30000;
  router.acquire("org", [authenticated]).finish({ kind: "transient" });
  const saved = router.health("org", row.installation_id);
  assert.equal(saved.blocked, "credentials");
  assert.ok(saved.retryAt > now);
  const restarted = new AgentPoolRouter(() => now, () => 0);
  restarted.restore("org", row.installation_id, saved);
  now = saved.retryAt;
  assert.equal(restarted.acquire("org", [row]), undefined);
  const trial = restarted.acquire("org", [authenticated]);
  assert.equal(trial.member.status, "probe");
  assert.equal(restarted.acquire("org", [authenticated]), undefined);
  trial.finish({ kind: "accepted" });
  assert.equal(restarted.inspect("org", row).status, "ready");
});

test("reset invalidates in-flight observation generations", () => {
  const router = new AgentPoolRouter();
  const row = member("a");
  const initial = router.revision("org", row.installation_id);
  router.acquire("org", [row]).finish({ kind: "credentials" });
  const failed = router.revision("org", row.installation_id);
  assert.notEqual(failed, initial);
  assert.equal(router.reset("org", row.installation_id), true);
  assert.notEqual(router.revision("org", row.installation_id), failed);
  assert.deepEqual(router.health("org", row.installation_id), { failures: 0, retryAt: 0, blocked: undefined });
});

test("extended transient outage repeatedly backs off and admits only one recovery", () => {
  let now = 1;
  const router = new AgentPoolRouter(() => now, () => 1);
  const row = member("a", 0, 8);
  for (let i = 0; i < 30; i++) {
    const lease = router.acquire("org", [row]);
    assert.ok(lease);
    if (i > 1) assert.equal(router.acquire("org", [row]), undefined);
    lease.finish({ kind: "transient" });
    const retry = router.health("org", row.installation_id).retryAt;
    if (retry > now) {
      assert.ok(retry - now <= 300000);
      assert.equal(router.acquire("org", [row]), undefined);
      now = retry;
    }
  }
  router.acquire("org", [row]).finish({ kind: "accepted" });
  assert.equal(router.inspect("org", row).status, "ready");
});
