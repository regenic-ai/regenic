import { threadReadEpoch } from "@regenic/domain";
import type { PoolClient } from "pg";
import type { PgSql } from "./sql";

/** Advance the thread version by one. Independent of the list face. */
export async function bumpThreadRevision(
  db: PgSql,
  orgId: string,
  threadId: string,
  client?: PoolClient,
): Promise<void> {
  await db.execute(
    `
      INSERT INTO thread_revisions (org_id, thread_id, revision)
      VALUES ($1, $2, 1)
      ON CONFLICT (org_id, thread_id) DO UPDATE SET
        revision = thread_revisions.revision + 1
    `,
    [orgId, threadId],
    client,
  );
}

export async function readThreadRevision(
  db: PgSql,
  orgId: string,
  threadId: string,
  client?: PoolClient,
): Promise<number> {
  const row = await db.queryOne<{ revision: number }>(
    `SELECT revision FROM thread_revisions WHERE org_id = $1 AND thread_id = $2`,
    [orgId, threadId],
    client,
  );
  return row?.revision ?? 0;
}

export async function openThreadRevisionEpoch(
  db: PgSql,
  orgId: string,
  threadId: string,
): Promise<string> {
  const thread = threadId.trim();
  if (!orgId.trim() || !thread) {
    throw new Error("Thread revision epoch requires an organization and a thread");
  }
  return threadReadEpoch(await readThreadRevision(db, orgId, thread));
}
