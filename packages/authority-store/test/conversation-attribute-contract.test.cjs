const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { Client } = require("pg");
const { PostgresAuthorityStore } = require("../dist/postgres");
const { SqliteAuthorityStore } = require("../dist/sqlite");

async function isolatedPostgres(base) {
  const schema = `s${randomUUID().replaceAll("-", "")}`;
  const client = new Client({ connectionString: base });
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.end();
  const url = new URL(base);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  return {
    store: await PostgresAuthorityStore.open(url.toString()),
    async cleanup() {
      const cleanup = new Client({ connectionString: base });
      await cleanup.connect();
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await cleanup.end();
    },
  };
}

const drivers = [{
  name: "sqlite",
  async setup() {
    const root = await mkdtemp(join(tmpdir(), "regenic-attribute-contract-"));
    return {
      store: new SqliteAuthorityStore(join(root, "authority.db")),
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  },
}];

if (process.env.TEST_DATABASE_URL?.trim()) {
  drivers.push({
    name: "postgres",
    setup: () => isolatedPostgres(process.env.TEST_DATABASE_URL.trim()),
  });
}

function event(at) {
  return {
    id: "attribute-contract-event",
    org_id: "local-owner",
    source: "synthetic",
    external_id: "account",
    content_hash: "a".repeat(64),
    content_media_type: "text/plain",
    content_byte_size: 1,
    occurred_at: at,
    expected_head_id: null,
  };
}

for (const driver of drivers) {
  describe(`conversation attribute contract (${driver.name})`, () => {
    it("keeps typed filtering, outbox consumption, and ordinal replay equivalent", async () => {
      const fixture = await driver.setup();
      const at = "2026-12-09T06:00:00.000Z";
      try {
        await fixture.store.commitIngest({
          appends: [event(at)],
          dispositions: [{
            event_id: "attribute-contract-event",
            org_id: "local-owner",
            disposition: "current_work",
            layer: "L1_event",
            reason_codes: [],
            score: 1,
            decided_at: at,
          }],
        });
        const [head] = await fixture.store.listInboxSweep("local-owner", {
          heads: true,
          sweep: true,
        });
        await fixture.store.rememberConversationNames("local-owner", [{
          thread_id: head.event.thread_id,
          display_name: "",
          kind: "conversation",
          attributes: { status: "open", score: "12.5", due: "2026-12-10" },
        }]);
        const matches = await fixture.store.listInboxSweep("local-owner", {
          heads: true,
          sweep: true,
          attribute_filter: {
            version: 1,
            root: {
              kind: "group",
              operator: "and",
              children: [
                { kind: "predicate", key: "status", field_type: "enum", operator: "eq", value: "open" },
                { kind: "predicate", key: "score", field_type: "number", operator: "gte", value: "10" },
              ],
            },
          },
        });
        assert.deepEqual(matches.map((item) => item.event.thread_id), [head.event.thread_id]);
        assert.equal(await fixture.store.countInboxSweep("local-owner", {
          heads: true,
          sweep: true,
          attribute_filter: {
            version: 1,
            root: {
              kind: "predicate",
              key: "status",
              field_type: "enum",
              operator: "eq",
              value: "open",
            },
          },
        }), 1);
        assert.deepEqual(await fixture.store.listInboxSweepIds("local-owner", {
          heads: true,
          sweep: true,
          attribute_filter: {
            version: 1,
            root: {
              kind: "predicate",
              key: "status",
              field_type: "enum",
              operator: "eq",
              value: "open",
            },
          },
        }, 10), { ids: [head.event.thread_id], total: 1 });
        assert.deepEqual(
          await fixture.store.listPendingConversationAttributeChanges("local-owner"),
          [],
        );
        await fixture.store.rememberConversationNames("local-owner", [{
          thread_id: head.event.thread_id,
          display_name: "",
          kind: "conversation",
          attributes: { status: "closed" },
          attributes_observed_at: "2026-12-11T06:00:00.000Z",
        }]);
        const [change] = await fixture.store.listPendingConversationAttributeChanges("local-owner");
        assert.deepEqual(change.changed_keys, ["due", "score", "status"]);
        const claim = {
          org_id: "local-owner",
          recipe_id: "recipe-attributes",
          thread_id: head.event.thread_id,
          event_id: change.id,
          now: at,
        };
        assert.equal(await fixture.store.claimAttributeTrigger(claim), 1);
        assert.equal(await fixture.store.claimAttributeTrigger(claim), 1);
        assert.equal(await fixture.store.claimAttributeTrigger({
          ...claim,
          event_id: "later-attribute-event",
        }), 2);
        assert.equal(await fixture.store.claimAttributeTrigger(claim), 1);
        await fixture.store.markConversationAttributeChangeConsumed("local-owner", change.id, at);
        assert.deepEqual(
          await fixture.store.listPendingConversationAttributeChanges("local-owner"),
          [],
        );
      } finally {
        await fixture.store.close();
        await fixture.cleanup();
      }
    });
  });
}
