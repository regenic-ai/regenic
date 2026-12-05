import { threadReadEpoch } from "@regenic/domain";
import type Database from "better-sqlite3";

/** Advance the thread version by one. Independent of the list face. */
export function bumpThreadRevision(
  db: Database.Database,
  orgId: string,
  threadId: string,
): void {
  db.prepare(
    `
      INSERT INTO thread_revisions (org_id, thread_id, revision)
      VALUES (?, ?, 1)
      ON CONFLICT(org_id, thread_id) DO UPDATE SET
        revision = revision + 1
    `,
  ).run(orgId, threadId);
}

export function readThreadRevision(
  db: Database.Database,
  orgId: string,
  threadId: string,
): number {
  const row = db.prepare(
    `SELECT revision FROM thread_revisions WHERE org_id = ? AND thread_id = ?`,
  ).get(orgId, threadId) as { revision: number } | undefined;
  return row?.revision ?? 0;
}

export function openThreadRevisionEpoch(
  db: Database.Database,
  orgId: string,
  threadId: string,
): string {
  const thread = threadId.trim();
  if (!orgId.trim() || !thread) {
    throw new Error("Thread revision epoch requires an organization and a thread");
  }
  return threadReadEpoch(readThreadRevision(db, orgId, thread));
}
