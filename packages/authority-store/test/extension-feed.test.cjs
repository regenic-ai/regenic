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
});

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
