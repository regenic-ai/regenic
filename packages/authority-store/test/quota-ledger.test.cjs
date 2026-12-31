const assert = require("node:assert/strict");
const { test } = require("node:test");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { SqliteAuthorityStore, SqliteSplitAuthorityStore } = require("../dist/sqlite");
const { PostgresAuthorityStore } = require("../dist/postgres");
const { isolatedPostgresUrl } = require("./fixtures/isolated-postgres.cjs");
const { applyQuotaCommand } = require("@regenic/domain");

const end = Date.now() + 3600000;
const demand = (amount, bucket = "shared", window_end = end) => ({ bucket, amount, limit: 100, window_end });
const key = (org_id, operation_id) => ({ org_id, operation_id });
const reserve = (id, ...demands) => ({ ...id, action: "reserve", demands });
const settle = (id, actual) => ({ ...id, action: "settle", usage: [{ bucket: "shared", actual }] });

async function database(t) {
  const dir = await mkdtemp(join(tmpdir(), "quota-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "authority.db");
}

async function contract(store) {
  const org = randomUUID();
  const a = key(org, "agent");
  const b = key(org, "api");
  const run = command => store.applyQuota(command);
  const first = await run(reserve(a, demand(70)));
  assert.equal(first.operation.status, "reserved");
  assert.deepEqual(await store.getQuotaOperation(a), first.operation);
  assert.equal((await run(reserve(a, demand(70)))).changed, false);
  await assert.rejects(run(reserve(a, demand(71))), /conflicting/);
  await assert.rejects(run(reserve(b, { ...demand(40), limit: 200 })), /conflicting/);
  assert.equal(await store.getQuotaOperation(b), null);
  const blocked = reserve(b, demand(40), demand(80, "tokens"));
  assert.equal((await run(blocked)).operation.status, "blocked");
  const other = key(org, "independent");
  assert.equal((await run(reserve(other, demand(100, "tokens")))).operation.status, "reserved");
  assert.equal((await run({ ...other, action: "cancel" })).changed, true);
  assert.equal((await run({ ...other, action: "cancel" })).changed, false);
  await assert.rejects(run({ ...other, action: "dispatch" }), /conflicting/);
  assert.equal((await run({ ...a, action: "dispatch" })).changed, true);
  assert.equal((await run({ ...a, action: "dispatch" })).changed, false);
  await assert.rejects(run({ ...a, action: "cancel" }), /conflicting/);
  await assert.rejects(run({ ...a, action: "settle", usage: [] }), /conflicting/);
  assert.equal((await run(settle(a, 55))).changed, true);
  assert.equal((await run(settle(a, 55))).changed, false);
  await assert.rejects(run(settle(a, 54)), /conflicting/);
  assert.equal((await run(blocked)).operation.status, "blocked");
  const fresh = key(org, "fresh");
  assert.equal((await run(reserve(fresh, demand(45), demand(100, "tokens")))).operation.status, "reserved");
  assert.equal((await run(reserve(fresh, demand(100, "tokens"), demand(45)))).changed, false);
  assert.equal((await run(reserve(key(org, "extra"), demand(1)))).operation.status, "blocked");
  const next = key(org, "next");
  await assert.rejects(run(reserve(next, demand(100, "shared", end + 3600000))), /conflicting/);
  assert.equal((await run(reserve(key(randomUUID(), "agent"), demand(100)))).operation.status, "reserved");
}

test("shared limits, atomic admission, idempotency and isolation through SQLite worker RPC", async t => {
  const store = await SqliteSplitAuthorityStore.open(await database(t));
  try { await contract(store); } finally { await store.close(); }
});

test("two SQLite processes compete, and a dispatched operation survives abrupt exit", { timeout: 20000 }, async t => {
  const path = await database(t);
  new SqliteAuthorityStore(path).close();
  async function writer() {
    const child = fork(join(__dirname, "fixtures/quota-writer.cjs"), [path]);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    await once(child, "message");
    return async command => {
      const result = once(child, "message");
      const exited = once(child, "exit");
      child.send(command);
      const [reply] = await result;
      assert.equal((await exited)[0], 0);
      return reply.operation;
    };
  }
  const writers = await Promise.all([writer(), writer()]);
  const results = await Promise.all(writers.map((write, i) => write(reserve(key("org", String(i)), demand(70)))));
  assert.deepEqual(results.map(r => r.status).sort(), ["blocked", "reserved"]);
  const id = key("org", results.find(r => r.status === "reserved").operation_id);
  await (await writer())({ ...id, action: "dispatch" });
  const store = new SqliteAuthorityStore(path);
  try {
    assert.equal((await store.getQuotaOperation(id)).status, "dispatched");
    assert.equal((await store.applyQuota(reserve(key("org", "pending"), demand(31)))).operation.status, "blocked");
    await store.applyQuota(settle(id, 110));
    assert.equal((await store.applyQuota(reserve(key("org", "over"), demand(1)))).operation.status, "blocked");
  } finally { store.close(); }
});

test("late settlement does not debit the next window or erase its predecessor", async t => {
  const store = new SqliteAuthorityStore(await database(t));
  const old = key("org", "old");
  try {
    await store.applyQuota(reserve(old, demand(100)));
    await store.applyQuota({ ...old, action: "dispatch" });
    t.mock.method(Date, "now", () => end);
    const next = demand(70, "shared", end + 3600000);
    const fresh = await store.applyQuota(reserve(key("org", "next"), next));
    assert.equal(fresh.operation.status, "reserved");
    assert.equal((await store.getQuotaOperation(old)).status, "dispatched");
    await store.applyQuota(settle(old, 95));
    const rest = await store.applyQuota(reserve(key("org", "rest"), { ...next, amount: 30 }));
    assert.equal(rest.operation.status, "reserved");
  } finally { store.close(); }
});

test("rollover prevents late dispatch but allows late settlement against the original window", () => {
  const id = key("org", "request");
  const apply = (cmd, prior, at) => applyQuotaCommand(cmd, prior, new Map(), at);
  const held = apply(reserve(id, demand(30)), null, end - 1);
  assert.throws(() => apply({ ...id, action: "dispatch" }, held, end));
  const sent = apply({ ...id, action: "dispatch" }, held, end - 1);
  assert.equal(apply(settle(id, 25), sent, end + 1).demands[0].window_end, end);
  for (const demands of [[], [demand(1), demand(2)], [demand(-1)], [demand(0.1)], [demand(1, "shared", end - 1)]]) {
    assert.throws(() => apply(reserve(id, ...demands), null, end));
  }
});

test("PostgreSQL serializes concurrent first use of a shared window", { skip: !process.env.TEST_DATABASE_URL }, async t => {
  const pg = await isolatedPostgresUrl(process.env.TEST_DATABASE_URL);
  t.after(() => pg.cleanup());
  const store = await PostgresAuthorityStore.open(pg.connectionString);
  try {
    await contract(store);
    const org = randomUUID();
    const results = await Promise.all(["a", "b"].map(op => store.applyQuota(reserve(key(org, op), demand(60)))));
    assert.deepEqual(results.map(r => r.operation.status).sort(), ["blocked", "reserved"]);
  } finally { await store.close(); }
});
