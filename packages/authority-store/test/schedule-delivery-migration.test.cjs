const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, describe, it } = require("node:test");
const Database = require("better-sqlite3");
const { SqliteAuthorityStore } = require("../dist/sqlite");
const { LATEST_SCHEMA_VERSION } = require("../dist/sqlite/migrations");

const roots = [];

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function fact(seq) {
  return {
    key: "daily/item-1",
    schedule_id: "daily",
    run_id: "run-1",
    destination_id: "assistant-a",
    app_id: "regenic.agent",
    request_id: "req",
    body: "群里的安排",
    disposition: "notify",
    seq,
  };
}

describe("schedule delivery migration", () => {
  it("keeps saved deliveries when an upgraded database replays the new tables", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-schedule-log-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const created = new SqliteAuthorityStore(path);
    await created.appendScheduleDeliveryLog("local-owner", [fact()], "2026-12-21T09:00:00.000Z");
    created.close();

    const legacy = new Database(path);
    legacy.exec("PRAGMA user_version = 112");
    legacy.close();

    const store = new SqliteAuthorityStore(path);
    try {
      assert.equal(store.schemaVersion, LATEST_SCHEMA_VERSION);
      const rows = await store.listScheduleDeliveryFacts("local-owner");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].body, "群里的安排");
      assert.equal(rows[0].seq, 1);
      await store.appendScheduleDeliveryLog("local-owner", [fact()], "2026-12-21T09:01:00.000Z");
      assert.equal((await store.listScheduleDeliveryFacts("local-owner")).length, 1);
    } finally {
      store.close();
    }
  });

  it("creates the log when an older database is upgraded", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-schedule-upgrade-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const created = new SqliteAuthorityStore(path);
    created.close();

    const legacy = new Database(path);
    legacy.exec(`
      DROP TABLE schedule_delivery_log;
      PRAGMA user_version = 112;
    `);
    legacy.close();

    const store = new SqliteAuthorityStore(path);
    try {
      assert.equal(store.schemaVersion, LATEST_SCHEMA_VERSION);
      await store.appendScheduleDeliveryLog("local-owner", [fact()], "2026-12-21T09:00:00.000Z");
      const rows = await store.listScheduleDeliveryLog("local-owner", 0, 20);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].cursor === undefined, true);
      assert.equal(rows[0].destination_id, "assistant-a");
    } finally {
      store.close();
    }
  });

  it("keeps a higher revision when the body is unchanged and drops an older one", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-schedule-revision-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const version = (revision, body) => ({
      key: "daily/item-1/m1",
      schedule_id: "daily",
      run_id: "run-1",
      destination_id: "assistant-a",
      app_id: "regenic.agent",
      request_id: "req",
      message_id: "m1",
      occurrence_id: "item-1",
      scope: "message",
      revision,
      body,
      disposition: "notify",
    });
    const created = new SqliteAuthorityStore(path);
    const now = "2026-12-21T09:00:00.000Z";
    await created.appendScheduleDeliveryLog("local-owner", [version(1, "A")], now);
    await created.appendScheduleDeliveryLog("local-owner", [version(3, "A")], now);
    await created.appendScheduleDeliveryLog("local-owner", [version(2, "B")], now);
    await created.appendScheduleDeliveryLog("local-owner", [version(3, "A")], now);
    created.close();

    const store = new SqliteAuthorityStore(path);
    try {
      const rows = (await store.listScheduleDeliveryFacts("local-owner"))
        .filter((row) => row.key === "daily/item-1/m1");
      assert.deepEqual(rows.map((row) => [row.revision, row.body]), [[1, "A"], [3, "A"]]);
    } finally {
      store.close();
    }
  });

  it("keeps an occurrence cancel that follows a higher message revision", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-schedule-cancel-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const now = "2026-12-21T09:00:00.000Z";
    const answer = {
      key: "daily/item-1",
      schedule_id: "daily",
      run_id: "run-1",
      destination_id: "assistant-a",
      app_id: "regenic.agent",
      request_id: "req",
      message_id: "m1",
      occurrence_id: "item-1",
      scope: "message",
      revision: 1,
      body: "SAY\n日报已完成",
      disposition: "notify",
    };
    const cancel = {
      ...answer,
      run_id: "run-cancel",
      message_id: null,
      scope: "occurrence",
      revision: 0,
      body: null,
      disposition: "cancelled",
    };
    const created = new SqliteAuthorityStore(path);
    await created.appendScheduleDeliveryLog("local-owner", [answer], now);
    await created.appendScheduleDeliveryLog("local-owner", [cancel], now);
    await created.appendScheduleDeliveryLog("local-owner", [cancel], now);
    created.close();
    const store = new SqliteAuthorityStore(path);
    try {
      const rows = await store.listScheduleDeliveryFacts("local-owner");
      assert.deepEqual(rows.map((row) => [row.revision, row.disposition]), [
        [1, "notify"],
        [0, "cancelled"],
      ]);
    } finally {
      store.close();
    }
  });
});
