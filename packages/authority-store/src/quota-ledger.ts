import {
  applyQuotaCommand, type QuotaCommand, type QuotaKey, type QuotaOperation, type QuotaTotals,
} from "@regenic/domain";
import type Database from "better-sqlite3";
import type { PgSql } from "./postgres/sql";

export const QUOTA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS quota_entries (
    org_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    bucket TEXT NOT NULL,
    window_end BIGINT NOT NULL,
    capacity BIGINT NOT NULL CHECK (capacity >= 0),
    amount BIGINT NOT NULL CHECK (amount > 0),
    actual BIGINT CHECK (actual >= 0),
    status TEXT NOT NULL CHECK (status IN ('reserved','blocked','dispatched','cancelled','settled')),
    PRIMARY KEY (org_id, operation_id, bucket)
  );
  CREATE INDEX IF NOT EXISTS quota_window ON quota_entries(org_id, bucket, window_end);
`;

const READ = `SELECT bucket, window_end, capacity, amount, actual, status
  FROM quota_entries WHERE org_id = $1 AND operation_id = $2`;
const TOTALS = `SELECT MIN(window_end) AS window_end, MIN(capacity) AS capacity,
    SUM(CASE WHEN status = 'settled' THEN actual ELSE 0 END) AS spent,
    SUM(CASE WHEN status IN ('reserved','dispatched') THEN amount ELSE 0 END) AS reserved
  FROM quota_entries WHERE org_id = $1 AND bucket = $2 AND window_end > $3`;
const WRITE = `INSERT INTO quota_entries
    (org_id, operation_id, bucket, window_end, capacity, amount, actual, status)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  ON CONFLICT (org_id, operation_id, bucket)
  DO UPDATE SET actual = excluded.actual, status = excluded.status`;

type Row = {
  bucket: string; window_end: string | number; capacity: string | number;
  amount: string | number; actual: string | number | null; status: QuotaOperation["status"];
};
type Sum = { window_end: string | number | null; capacity: string | number | null; spent: string | number; reserved: string | number };

function operation({ org_id, operation_id }: QuotaKey, rows: Row[]): QuotaOperation | null {
  if (!rows.length) return null;
  const demands = rows.map(row => ({
    bucket: row.bucket, window_end: Number(row.window_end), limit: Number(row.capacity),
    amount: Number(row.amount), ...(row.actual === null ? {} : { actual: Number(row.actual) }),
  })).sort((a, b) => a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0);
  return { org_id, operation_id, status: rows[0].status, demands };
}

function update(command: QuotaCommand, prior: QuotaOperation | null, sums: Map<string, Sum>, now: number) {
  const totals = new Map<string, QuotaTotals>();
  for (const [bucket, row] of sums) {
    if (row.capacity !== null) totals.set(bucket, {
      window_end: Number(row.window_end),
      limit: Number(row.capacity), spent: Number(row.spent), reserved: Number(row.reserved),
    });
  }
  const next = applyQuotaCommand(command, prior, totals, now);
  const changed = next !== prior;
  const writes = changed ? next.demands.map(d => [
    next.org_id, next.operation_id, d.bucket, d.window_end, d.limit, d.amount, d.actual ?? null, next.status,
  ]) : [];
  return { result: { operation: next, changed }, writes };
}

// SQLite treats PostgreSQL's numbered parameters as named bindings.
function params(values: unknown[]) {
  return Object.fromEntries(values.map((v, i) => [String(i + 1), v]));
}

export function readSqliteQuota(db: Database.Database, key: QuotaKey) {
  return operation(key, db.prepare(READ).all(params([key.org_id, key.operation_id])) as Row[]);
}

export function applySqliteQuota(db: Database.Database, command: QuotaCommand) {
  return db.transaction(() => {
    const prior = readSqliteQuota(db, command);
    const now = Date.now();
    const sums = new Map<string, Sum>();
    if (!prior && command.action === "reserve") {
      const query = db.prepare(TOTALS);
      for (const d of command.demands) {
        sums.set(d.bucket, query.get(params([command.org_id, d.bucket, now])) as Sum);
      }
    }
    const { result, writes } = update(command, prior, sums, now);
    const write = db.prepare(WRITE);
    for (const values of writes) write.run(params(values));
    return result;
  }).immediate();
}

export async function readPgQuota(sql: PgSql, key: QuotaKey) {
  return operation(key, await sql.query<Row>(READ, [key.org_id, key.operation_id]));
}

export function applyPgQuota(sql: PgSql, input: QuotaCommand) {
  const command = structuredClone(input);
  return sql.withTx(async client => {
    // Read a fresh snapshot after waiting for the prior writer, even on
    // servers with a stricter default isolation level.
    await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    // Serialize even the first reservation, when there are no rows to lock.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["quota:" + command.org_id]);
    const prior = operation(command, await sql.query<Row>(READ, [command.org_id, command.operation_id], client));
    const now = Date.now();
    const sums = new Map<string, Sum>();
    if (!prior && command.action === "reserve") {
      for (const d of command.demands) {
        const rows = await sql.query<Sum>(TOTALS, [command.org_id, d.bucket, now], client);
        sums.set(d.bucket, rows[0]);
      }
    }
    const { result, writes } = update(command, prior, sums, now);
    for (const values of writes) await sql.execute(WRITE, values, client);
    return result;
  });
}
