const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { Client } = require("pg");
const { normalizeResult } = require("@regenic/domain");
const { PG_MIGRATIONS } = require("../dist/postgres/schema");

const connectionString = process.env.TEST_DATABASE_URL?.trim();
const describePg = connectionString ? describe : describe.skip;

const CASES = [
  ["completed", { summary: "answer" }],
  ["completed", { summary: "  " }],
  ["completed", {}],
  ["completed", { summary: "x", kind: "bogus" }],
  ["completed", { summary: "QUIET", kind: "quiet" }],
  ["completed", { kind: "truncated", reason: "max_tokens" }],
  ["completed", { summary: "done", kind: "message", usage: { output_tokens: 3 } }],
  ["completed", { summary: "boom", kind: "error" }],
  ["completed", { summary: "", kind: "error", reason: " why " }],
  ["failed", { summary: "Unknown executor" }],
  ["failed", { summary: "" }],
  ["failed", { summary: "partial", kind: "message" }],
  ["failed", { reason: "denied" }],
  ["failed", { summary: "", kind: "empty", reason: "gone" }],
  ["failed", { summary: "cut", kind: "truncated" }],
  ["failed", { summary: "x", kind: "error", reason: "y" }],
  ["running", { summary: "working" }],
  ["cancelled", { summary: "" }],
];

describe("result kind backfill", () => {
  it("is the last postgres step and touches only work run results", () => {
    const step = PG_MIGRATIONS.find((candidate) => candidate.version === 116);
    assert.ok(step);
    assert.match(step.sql, /UPDATE work_runs SET result_json/);
    // The migrator splits steps on semicolons.
    assert.equal(step.sql.split(";").filter((part) => part.trim()).length, 2);
  });
});

describePg("result kind backfill on postgres", () => {
  it("leaves every stored result equal to what reads normalize it to", async () => {
    const client = new Client({ connectionString });
    await client.connect();
    try {
      await client.query(
        "CREATE TEMP TABLE work_runs (id INTEGER PRIMARY KEY, status TEXT NOT NULL, result_json JSONB)",
      );
      for (const [index, [status, result]] of CASES.entries()) {
        await client.query(
          "INSERT INTO work_runs (id, status, result_json) VALUES ($1, $2, $3::jsonb)",
          [index, status, JSON.stringify(result)],
        );
      }
      await client.query("INSERT INTO work_runs (id, status, result_json) VALUES (-1, 'failed', NULL)");
      const step = PG_MIGRATIONS.find((candidate) => candidate.version === 116);
      const statements = step.sql.split(";").map((part) => part.trim()).filter(Boolean);
      for (const statement of statements) await client.query(statement);
      const once = await client.query("SELECT id, result_json FROM work_runs ORDER BY id");
      for (const statement of statements) await client.query(statement);
      const twice = await client.query("SELECT id, result_json FROM work_runs ORDER BY id");
      assert.deepEqual(twice.rows, once.rows);
      for (const row of once.rows) {
        if (row.id === -1) {
          assert.equal(row.result_json, null);
          continue;
        }
        const [status, result] = CASES[row.id];
        assert.deepEqual(row.result_json, normalizeResult(result, status), JSON.stringify([status, result]));
        assert.deepEqual(normalizeResult(row.result_json, status), row.result_json);
      }
    } finally {
      await client.end();
    }
  });
});
