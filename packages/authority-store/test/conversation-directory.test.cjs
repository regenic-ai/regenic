const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, describe, it } = require("node:test");
const Database = require("better-sqlite3");
const { SqliteAuthorityStore } = require("../dist/sqlite");

const roots = [];

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function event(id, externalId, at) {
  return {
    id,
    org_id: "local-owner",
    source: "synthetic",
    external_id: externalId,
    content_hash: "a".repeat(64),
    content_media_type: "text/plain",
    content_byte_size: 1,
    occurred_at: at,
    expected_head_id: null,
  };
}

function decision(id, at) {
  return {
    event_id: id,
    org_id: "local-owner",
    disposition: "current_work",
    layer: "L1_event",
    reason_codes: [],
    score: 1,
    decided_at: at,
  };
}

describe("conversation directory", () => {
  it("ranks a name prefix ahead of a newer substring and resolves a saved id", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-directory-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    const recent = "2026-08-24T02:00:00.000Z";
    const older = "2026-08-24T01:00:00.000Z";
    await store.commitIngest({
      appends: [
        event("recent", "notes", recent),
        event("older", "crm", older),
        event("quiet", "quiet", "2026-08-24T00:00:00.000Z"),
      ],
      dispositions: [
        decision("recent", recent),
        decision("older", older),
        decision("quiet", "2026-08-24T00:00:00.000Z"),
      ],
    });
    store.close();
    const db = new Database(path);
    const threads = new Map(
      db.prepare("SELECT external_id, thread_id FROM events WHERE org_id = ?")
        .all("local-owner")
        .map((row) => [row.external_id, row.thread_id]),
    );
    const recentThread = threads.get("notes");
    const olderThread = threads.get("crm");
    const quietThread = threads.get("quiet");
    assert.equal(typeof recentThread, "string");
    assert.equal(typeof olderThread, "string");
    assert.equal(typeof quietThread, "string");
    db.prepare(`
      INSERT INTO connector_installations (
        id, org_id, connector_type, status, config_json, created_at, updated_at
      ) VALUES ('crm', 'local-owner', 'synthetic', 'enabled', '{}', ?, ?)
    `).run(older, older);
    db.prepare(`
      INSERT INTO connector_stream_members (
        installation_id, stream_key, thread_id, label, kind,
        generation, discovered_at, last_seen_at
      ) VALUES ('crm', 'crm', ?, 'Regenic project', 'chat', 1, ?, ?)
    `).run(olderThread, older, older);
    db.prepare(`
      INSERT INTO connector_installations (
        id, org_id, connector_type, status, config_json, created_at, updated_at
      ) VALUES ('other', 'other-org', 'synthetic', 'enabled', '{}', ?, ?)
    `).run(older, older);
    db.prepare(`
      INSERT INTO connector_stream_members (
        installation_id, stream_key, thread_id, label, kind,
        generation, discovered_at, last_seen_at
      ) VALUES
        ('other', 'leak-older', ?, 'Z Regenic leaked', 'chat', 1, ?, ?),
        ('other', 'leak-quiet', ?, 'Regenic leaked', 'chat', 1, ?, ?)
    `).run(olderThread, older, older, quietThread, older, older);
    db.prepare(`
      INSERT INTO conversation_prefs (org_id, thread_id, title, pinned, updated_at)
      VALUES ('local-owner', ?, 'team regenic notes', 1, ?)
    `).run(recentThread, recent);
    db.close();
    const reopened = new SqliteAuthorityStore(path);
    try {
      const ranked = await reopened.searchConversationDirectory("local-owner", { q: "rege" });
      assert.equal(ranked[0]?.thread_id, olderThread);
      assert.equal(ranked[0]?.catalog_label, "Regenic project");
      assert.equal(ranked[1]?.thread_id, recentThread);
      assert.equal(ranked.some((row) => row.thread_id === quietThread), false);
      const exact = await reopened.searchConversationDirectory("local-owner", {
        thread_id: recentThread,
      });
      assert.equal(exact.length, 1);
      assert.equal(exact[0].pref_title, "team regenic notes");
      assert.equal(exact[0].pinned, true);
      assert.equal(ranked[0].pinned, false);
      const recentPage = await reopened.searchConversationDirectory("local-owner", { limit: 1 });
      assert.equal(recentPage.length, 1);
      assert.equal(recentPage[0].thread_id, recentThread);
      await reopened.rememberConversationNames("local-owner", [{
        thread_id: quietThread,
        display_name: "安静会话",
        kind: "conversation",
      }]);
      await reopened.rememberConversationNames("local-owner", [{
        thread_id: quietThread,
        display_name: "不要覆盖",
        kind: "prompt",
      }]);
      const remembered = await reopened.searchConversationDirectory("local-owner", {
        q: "安静",
      });
      assert.equal(remembered.length, 1);
      assert.equal(remembered[0].thread_id, quietThread);
      assert.equal(remembered[0].display_name, "安静会话");
      assert.equal(typeof remembered[0].face_event_id, "string");
    } finally {
      reopened.close();
    }
  });

  it("copies a catalog page name onto the thread and leaves other threads alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-directory-page-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    const at = "2026-08-24T00:00:00.000Z";
    await store.commitIngest({
      appends: [event("quiet", "quiet", at)],
      dispositions: [decision("quiet", at)],
    });
    store.close();
    const db = new Database(path);
    db.prepare(`
      INSERT INTO connector_installations (
        id, org_id, connector_type, status, config_json, created_at, updated_at
      ) VALUES ('feishu', 'local-owner', 'feishu-chat', 'enabled', '{}', ?, ?)
    `).run(at, at);
    const quietThread = db
      .prepare("SELECT thread_id FROM events WHERE external_id = ?")
      .get("quiet").thread_id;
    db.close();
    const reopened = new SqliteAuthorityStore(path);
    try {
      await reopened.applySyncCatalogPage({
        installation_id: "feishu",
        members: [{
          stream_key: "chat:quiet",
          thread_id: quietThread,
          label: "安静会话",
        }],
        now: at,
        complete: true,
      });
      const copied = await reopened.searchConversationDirectory("local-owner", {
        thread_id: quietThread,
      });
      assert.equal(copied[0].display_name, "安静会话");
      await reopened.rememberConversationNames("local-owner", [{
        thread_id: quietThread,
        display_name: "手改",
        kind: "conversation",
      }]);
      await reopened.applySyncCatalogPage({
        installation_id: "feishu",
        members: [{
          stream_key: "chat:other",
          thread_id: "feishu:oc_other",
          label: "另一群",
        }],
        now: "2026-08-24T01:00:00.000Z",
        complete: true,
      });
      const named = await reopened.searchConversationDirectory("local-owner", {
        thread_id: quietThread,
      });
      assert.equal(named.length, 1);
      assert.equal(named[0].display_name, "手改");
      assert.equal(named[0].catalog_label, "安静会话");
    } finally {
      reopened.close();
    }
  });
});

describe("conversation attribute automation storage", () => {
  it("does not backfill malformed SQLite numbers into the typed index", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-attribute-backfill-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    const at = "2026-12-09T06:00:00.000Z";
    await store.commitIngest({
      appends: [event("backfill-event", "backfill", at)],
      dispositions: [decision("backfill-event", at)],
    });
    store.close();
    const db = new Database(path);
    db.prepare(`UPDATE thread_heads SET attributes_json = '{"score":"1-2"}'`).run();
    db.exec(`
      DROP TABLE recipe_attribute_trigger_events;
      DROP TABLE recipe_attribute_trigger_state;
      DROP TABLE conversation_attribute_changes;
      DROP TABLE conversation_attribute_index;
      DROP TABLE conversation_field_catalogs;
      ALTER TABLE work_runs DROP COLUMN prompts_json;
      PRAGMA user_version = 99;
    `);
    db.close();
    const migrated = new SqliteAuthorityStore(path);
    migrated.close();
    const verified = new Database(path, { readonly: true });
    const row = verified.prepare(
      `SELECT raw_value, number_value FROM conversation_attribute_index WHERE field_key = 'score'`,
    ).get();
    const runColumns = verified.pragma("table_info(work_runs)").map((column) => column.name);
    const answerTable = verified.prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'run_answer_requests'`,
    ).get();
    const inputTable = verified.prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'run_input_requests'`,
    ).get();
    const itemTable = verified.prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'run_items'`,
    ).get();
    verified.close();
    assert.ok(runColumns.includes("prompts_json"));
    assert.ok(runColumns.includes("reply_protocol"));
    assert.ok(runColumns.includes("run_mode"));
    assert.ok(runColumns.includes("question_epochs_json"));
    assert.ok(answerTable);
    assert.ok(inputTable);
    assert.ok(itemTable);
    assert.equal(row.raw_value, "1-2");
    assert.equal(row.number_value, null);
  });

  it("indexes typed cells, filters sweeps, emits durable changes, and replays ordinals", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-attributes-"));
    roots.push(root);
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    const at = "2026-12-09T06:00:00.000Z";
    await store.commitIngest({
      appends: [event("attribute-event", "account", at)],
      dispositions: [decision("attribute-event", at)],
    });
    const [head] = await store.listInboxSweep("local-owner", { heads: true, sweep: true });
    assert.ok(head?.event.thread_id);
    await store.rememberConversationNames("local-owner", [{
      thread_id: head.event.thread_id,
      display_name: "",
      kind: "conversation",
      attributes: { status: "open", score: "12.5", due: "2026-12-10" },
      attributes_observed_at: "2026-12-10T06:00:00.000Z",
    }]);
    await store.rememberConversationNames("local-owner", [{
      thread_id: head.event.thread_id,
      display_name: "",
      kind: "conversation",
      attributes: { status: "closed" },
      attributes_observed_at: "2026-12-09T06:00:00.000Z",
    }]);
    assert.deepEqual(await store.listPendingConversationAttributeChanges("local-owner"), []);
    assert.deepEqual(
      (await store.getConversationAttributes("local-owner", [head.event.thread_id]))
        .get(head.event.thread_id),
      { status: "open", score: "12.5", due: "2026-12-10" },
    );

    const filter = {
      version: 1,
      root: {
        kind: "group",
        operator: "and",
        children: [
          { kind: "predicate", key: "status", field_type: "enum", operator: "eq", value: "open" },
          { kind: "predicate", key: "score", field_type: "number", operator: "gte", value: "10" },
        ],
      },
    };
    const matches = await store.listInboxSweep("local-owner", {
      heads: true,
      sweep: true,
      attribute_filter: filter,
    });
    assert.deepEqual(matches.map((item) => item.event.thread_id), [head.event.thread_id]);

    await store.rememberConversationNames("local-owner", [{
      thread_id: head.event.thread_id,
      display_name: "",
      kind: "conversation",
      attributes: { status: "closed" },
      attributes_observed_at: "2026-12-11T06:00:00.000Z",
    }]);
    const [change] = await store.listPendingConversationAttributeChanges("local-owner");
    assert.deepEqual(change.changed_keys, ["due", "score", "status"]);
    const claim = {
      org_id: "local-owner",
      recipe_id: "recipe-attributes",
      thread_id: head.event.thread_id,
      event_id: change.id,
      now: at,
    };
    assert.equal(await store.claimAttributeTrigger(claim), 1);
    assert.equal(await store.claimAttributeTrigger(claim), 1);
    await store.markConversationAttributeChangeConsumed("local-owner", change.id, at);
    assert.deepEqual(await store.listPendingConversationAttributeChanges("local-owner"), []);
    store.close();
  });
});
