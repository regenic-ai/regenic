const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { afterEach, describe, it } = require("node:test");
const { FsBlobStore } = require("@regenic/blob-store");
const { INGEST_SCHEMA_VERSION, IngestionService } = require("@regenic/domain");
const { ExtensionFeedConnection, SqliteAuthorityStore } = require("../dist/sqlite");

const roots = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("extension change feed", () => {
  it("indexes change time so retention deletes do not scan the log", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-feed-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const authorityStore = new SqliteAuthorityStore(path);
    const Database = require("better-sqlite3");
    const raw = new Database(path);
    try {
      const index = raw.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'extension_changes_at_idx'`).get();
      assert.match(index.sql, /ON extension_changes \(at\)/);
      const plan = raw.prepare(`EXPLAIN QUERY PLAN DELETE FROM extension_changes WHERE at < ?`).all("2026-01-01T00:00:00.000Z");
      assert.match(plan.map((row) => row.detail).join(" "), /extension_changes_at_idx/);
    } finally {
      raw.close();
      authorityStore.close?.();
    }
  });

  it("publishes an utterance once and deletes it on tombstone", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-feed-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const authorityStore = new SqliteAuthorityStore(path);
    const service = new IngestionService(new FsBlobStore(join(root, "blobs")), authorityStore);
    await service.ingest(batch("create"));
    const feed = new ExtensionFeedConnection(path);
    try {
      const snapshot = feed.snapshot(undefined, 10, ["message"]);
      assert.equal(snapshot.changes.length, 1);
      assert.equal(snapshot.changes[0].op, "upsert");
      assert.equal(snapshot.changes[0].record_id, '["feishu","om_abc"]');
      assert.equal(snapshot.changes[0].record.direction, "inbound");
      assert.equal(snapshot.changes[0].record.record_class, "utterance");
      assert.equal(snapshot.has_more, false);
      assert.equal(snapshot.cursor, undefined);

      await service.ingest(batch("tombstone"));
      const next = feed.read(snapshot.next, 10, ["message"]);
      assert.equal(next.changes.length, 1);
      assert.equal(next.changes[0].op, "delete");
      assert.equal(next.changes[0].record_id, '["feishu","om_abc"]');
      assert.equal(next.epoch, snapshot.epoch);
    } finally {
      feed.close?.();
      authorityStore.close?.();
    }
  });

  it("publishes recipe names in the snapshot and on rename, disable and delete", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-feed-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const authorityStore = new SqliteAuthorityStore(path);
    const Database = require("better-sqlite3");
    const raw = new Database(path);
    const feed = new ExtensionFeedConnection(path);
    try {
      raw.prepare(`
        INSERT INTO recipes (id, org_id, name, match_json, executor_type, executor_config_json, created_at, updated_at)
        VALUES ('recipe-1', 'org', '交付跟进', '{}', 'dsh', '{}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
      `).run();
      const snapshot = feed.snapshot(undefined, 10, ["recipe"]);
      assert.deepEqual(snapshot.changes.map((change) => [change.record_id, change.record.name, change.record.enabled]), [
        ["recipe-1", "交付跟进", true],
      ]);
      assert.equal(feed.snapshot(undefined, 10, ["message"]).changes.length, 0);

      raw.prepare(`UPDATE recipes SET updated_at = '2026-12-02T00:00:00.000Z' WHERE id = 'recipe-1'`).run();
      raw.prepare(`UPDATE recipes SET name = '订单交付跟进', enabled = 0 WHERE id = 'recipe-1'`).run();
      raw.prepare(`DELETE FROM recipes WHERE id = 'recipe-1'`).run();
      const changes = feed.read(snapshot.next, 10, ["recipe"]).changes;
      assert.deepEqual(changes.map((change) => [change.op, change.record?.name ?? null, change.record?.enabled ?? null]), [
        ["upsert", "订单交付跟进", false],
        ["delete", null, null],
      ]);
      assert.ok(feed.info(["recipe"]).kinds[0].fields.some((field) => field.name === "name"));
    } finally {
      raw.close();
      feed.close?.();
      authorityStore.close?.();
    }
  });

  it("asks for a rebuild when the retained log no longer starts at the beginning", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-feed-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const authorityStore = new SqliteAuthorityStore(path);
    const Database = require("better-sqlite3");
    const raw = new Database(path);
    const feed = new ExtensionFeedConnection(path);
    try {
      const epoch = raw.prepare(`SELECT epoch FROM extension_feed_epoch WHERE id = 1`).get().epoch;
      const insert = raw.prepare(`
        INSERT INTO extension_changes (kind, op, record_id, at, record_json, epoch)
        VALUES ('recipe', 'upsert', ?, ?, '{}', ?)
      `);
      insert.run("old", "2000-01-01T00:00:00.000Z", epoch);
      assert.throws(() => feed.read("0", 10, ["recipe"]), { code: "rebuild_required" });
      const rebuilt = feed.snapshot(undefined, 10, ["recipe"]);
      assert.equal(rebuilt.next, "1");
      assert.doesNotThrow(() => feed.read(rebuilt.next, 10, ["recipe"]));
      raw.prepare(`UPDATE extension_snapshots SET created_at = '2000-01-01T00:00:00.000Z'`).run();
      feed.info(["recipe"]);
      assert.equal(raw.prepare(`SELECT COUNT(*) AS count FROM extension_snapshot_rows`).get().count, 0);
      insert.run("kept", new Date().toISOString(), epoch);
      assert.throws(() => feed.read("0", 10, ["recipe"]), { code: "rebuild_required" });
      const resumed = feed.read("1", 10, ["recipe"]);
      assert.deepEqual(resumed.changes.map((change) => change.record_id), ["kept"]);
    } finally {
      raw.close();
      feed.close?.();
      authorityStore.close?.();
    }
  });

  it("asks for a rebuild when a snapshot cursor is unknown and ignores malformed message ids", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-feed-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const authorityStore = new SqliteAuthorityStore(path);
    const service = new IngestionService(new FsBlobStore(join(root, "blobs")), authorityStore);
    await service.ingest(batch("create"));
    const feed = new ExtensionFeedConnection(path);
    try {
      assert.throws(() => feed.snapshot("missing:1", 10, ["message"]), { code: "rebuild_required" });
      assert.throws(() => feed.snapshot("garbage", 10, ["message"]), { code: "rebuild_required" });
      assert.equal(feed.resolve("message", "not json"), null);
      assert.ok(feed.resolve("message", '["feishu","om_abc"]')?.event_id);
      assert.throws(() => feed.read("999999", 10, ["message"]), { code: "rebuild_required" });
      assert.throws(() => feed.read("abc", 10, ["message"]), { code: "rebuild_required" });
    } finally {
      feed.close?.();
      authorityStore.close?.();
    }
  });

  it("publishes conversation attributes and reported run usage, not message text", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-feed-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const authorityStore = new SqliteAuthorityStore(path);
    const service = new IngestionService(new FsBlobStore(join(root, "blobs")), authorityStore);
    await service.ingest(attributed("订单 A", { delivery_status: "待发布", creator_name: "Ada" }, "om:1"));
    const feed = new ExtensionFeedConnection(path);
    try {
      const snapshot = feed.snapshot(undefined, 10, ["conversation"]);
      const conversation = snapshot.changes.find((change) => change.kind === "conversation");
      assert.equal(conversation.record.display_name, "订单 A");
      assert.deepEqual(conversation.record.attributes, { delivery_status: "待发布", creator_name: "Ada" });
      assert.equal(JSON.stringify(conversation.record).includes("达人正文"), false);

      await service.ingest(attributed("订单 B", undefined, "om:2"));
      const renamed = feed.read(snapshot.next, 10, ["conversation"]);
      const next = renamed.changes.filter((change) => change.op === "upsert").at(-1);
      assert.equal(next.record.display_name, "订单 B");
      assert.deepEqual(next.record.attributes, { delivery_status: "待发布", creator_name: "Ada" });

      const db = authorityStore.database;
      db.prepare(`
        INSERT INTO work_items (
          id, org_id, thread_id, unit_key, record_class, thread_facet, status, recipe_id, created_at, updated_at
        ) VALUES ('item-1', 'local-owner', 'feishu:om', 'unit', 'task', 'agent', 'done', 'recipe-1', ?, ?)
      `).run("2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
      db.prepare(`
        INSERT INTO work_runs (
          id, org_id, work_item_id, recipe_id, executor_type, status, result_json, created_at, updated_at
        ) VALUES (
          'run-1', 'local-owner', 'item-1', 'recipe-1', 'agent', 'completed', ?, ?, ?
        )
      `).run(
        JSON.stringify({
          summary: "已回复达人",
          content: [{ role: "body", text: "不要出现的正文" }],
          usage: {
            input_tokens: 99,
            uncached_input_tokens: 12,
            cache_read_tokens: 4,
            cache_write_tokens: 0,
            output_tokens: 3,
            cost_amount: "1.25",
            cost_currency: "USD",
            model: "hidden-model",
          },
        }),
        "2020-01-01T00:00:00.000Z",
        "2020-01-01T00:00:01.000Z",
      );
      const runs = feed.read(renamed.next, 10, ["work_run"]);
      const run = runs.changes.find((change) => change.record_id === "run-1");
      assert.ok(Date.parse(run.at) > Date.now() - 60_000);
      assert.equal(run.record.result_summary, "已回复达人");
      assert.equal(run.record.uncached_input_tokens, 12);
      assert.equal(run.record.cache_read_tokens, 4);
      assert.equal(run.record.cache_write_tokens, 0);
      assert.equal(run.record.output_tokens, 3);
      assert.equal(run.record.input_tokens, undefined);
      assert.equal(JSON.stringify(run.record).includes("cost"), false);
      assert.equal(JSON.stringify(run.record).includes("hidden-model"), false);
      assert.equal(JSON.stringify(run.record).includes("不要出现"), false);
      const fields = feed.info(["work_run"]).kinds[0].fields.map((field) => field.name);
      assert.equal(fields.includes("uncached_input_tokens"), true);
      assert.equal(fields.includes("cost_amount"), false);

      const revised = attributed("订单 A", {}, "om:1");
      revised.delivery_id = "delivery-om:1:revise";
      revised.records[0].operation = "revise";
      revised.records[0].revision_id = "face-cleared";
      revised.records[0].occurred_at = "2026-12-01T00:02:00.000Z";
      await service.ingest(revised);
      const clearedPage = feed.read(runs.next, 10, ["conversation"]);
      const cleared = clearedPage.changes.filter((change) => change.op === "upsert");
      assert.equal(cleared.at(-1).record.attributes, null);

      db.prepare(`DELETE FROM thread_heads WHERE org_id = ? AND thread_id = ?`).run("local-owner", cleared.at(-1).record_id);
      const removed = feed.read(clearedPage.next, 10, ["conversation"]);
      const deletion = removed.changes.find((change) => change.op === "delete");
      assert.equal(deletion.record_id, cleared.at(-1).record_id);
      assert.equal("record" in deletion, false);
    } finally {
      feed.close?.();
      authorityStore.close?.();
    }
  });
});

function attributed(label, attributes, externalId) {
  return {
    schema_version: INGEST_SCHEMA_VERSION,
    connector_id: "native-local",
    org_id: "local-owner",
    delivery_id: `delivery-${externalId}`,
    received_at: "2026-12-01T00:00:00.000Z",
    records: [
      {
        operation: "create",
        source: "feishu",
        external_id: externalId,
        occurred_at: externalId === "om:2" ? "2026-12-01T00:01:00.000Z" : "2026-12-01T00:00:00.000Z",
        actor: { id: "local-owner" },
        scope: { id: "om" },
        type: "message",
        content: [
          { role: "body", media_type: "text/plain", text: "达人正文不应进变更流" },
          {
            role: "metadata",
            media_type: "application/vnd.regenic.surface+json",
            text: JSON.stringify({
              channel: "feishu",
              kind: "user",
              direction: "inbound",
              conversation_label: label,
              ...(attributes ? { conversation_attributes: attributes } : {}),
            }),
          },
        ],
      },
    ],
  };
}

function batch(operation) {
  return {
    schema_version: INGEST_SCHEMA_VERSION,
    connector_id: "native-local",
    org_id: "local-owner",
    delivery_id: `delivery-${operation}`,
    received_at: "2026-12-01T00:00:00.000Z",
    records: [
      {
        operation,
        source: "feishu",
        external_id: "om_abc",
        occurred_at: "2026-12-01T00:00:00.000Z",
        actor: { id: "local-owner" },
        scope: { id: "personal" },
        type: "message",
        ...(operation === "tombstone"
          ? {}
          : {
              content: [
                { role: "body", media_type: "text/plain", text: "hello" },
                {
                  role: "metadata",
                  media_type: "application/vnd.regenic.surface+json",
                  text: JSON.stringify({ channel: "feishu", kind: "user", direction: "inbound" }),
                },
              ],
            }),
      },
    ],
  };
}
