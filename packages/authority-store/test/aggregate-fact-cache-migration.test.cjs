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

describe("aggregate fact cache migration", () => {
  it("creates the cache for a database already at version 105 and lets local data clear", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-fact-cache-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const created = new SqliteAuthorityStore(path);
    created.close();

    const legacy = new Database(path);
    legacy.exec(`
      DROP TABLE aggregate_fact_cache;
      PRAGMA user_version = 105;
    `);
    legacy.close();

    const store = new SqliteAuthorityStore(path);
    try {
      assert.equal(store.schemaVersion, LATEST_SCHEMA_VERSION);
      await store.clearOperationalData("local-owner", "2026-12-16T00:00:00.000Z");
    } finally {
      store.close();
    }

    const verified = new Database(path, { readonly: true });
    const table = verified.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'aggregate_fact_cache'",
    ).get();
    const version = verified.pragma("user_version", { simple: true });
    verified.close();
    assert.equal(table.ok, 1);
    assert.equal(version, LATEST_SCHEMA_VERSION);
  });
});
