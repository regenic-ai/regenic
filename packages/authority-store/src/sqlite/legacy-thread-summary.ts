import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";

/** Retired projector. Its evidence rows are the bulk of blob_references. */
export const LEGACY_THREAD_SUMMARY_ALGORITHM = "thread-summary-deterministic-v2";

export interface LegacyThreadSummaryPurge {
  artifacts: number;
  states: number;
  references: number;
  segments: number;
  checkpoints: number;
  blobs_marked: number;
  index_dropped: boolean;
}

/**
 * Delete the retired thread-summary projection and the duplicate owner index.
 * Does not vacuum and does not open the live database. Run it on a backup,
 * with writers paused. VACUUM INTO is a separate call.
 */
export function purgeLegacyThreadSummary(
  db: Database.Database,
  now: string,
): LegacyThreadSummaryPurge {
  if (!now.trim()) {
    throw new Error("Legacy thread summary purge needs a timestamp");
  }
  const purge = db.transaction(() => purgeWithin(db, now));
  return purge();
}

/**
 * Copy the open database into a new file and turn on incremental vacuum there.
 * The destination must not exist. This cannot run inside a transaction.
 */
export function vacuumDatabaseInto(db: Database.Database, destination: string): void {
  if (db.inTransaction) {
    throw new Error("VACUUM INTO cannot run inside a transaction");
  }
  assertMaintenancePath(destination, "VACUUM INTO destination");
  db.pragma("auto_vacuum = INCREMENTAL");
  db.exec(`VACUUM INTO '${destination}'`);
}

export interface LegacyThreadSummaryMaintenance {
  backup: string;
  destination: string;
  purge: LegacyThreadSummaryPurge;
}

/**
 * Stop writers first. This copies a consistent backup, then purges, then
 * writes a compacted database. It does not replace the open file.
 */
export async function maintainLegacyThreadSummaryFile(
  databasePath: string,
  input: { backup: string; destination: string; now: string },
): Promise<LegacyThreadSummaryMaintenance> {
  assertMaintenancePath(databasePath, "database");
  const db = new Database(databasePath, { fileMustExist: true });
  try {
    return await maintainLegacyThreadSummary(db, input);
  } finally {
    db.close();
  }
}

export async function maintainLegacyThreadSummary(
  db: Database.Database,
  input: { backup: string; destination: string; now: string },
): Promise<LegacyThreadSummaryMaintenance> {
  const backup = assertMaintenancePath(input.backup, "backup");
  const destination = assertMaintenancePath(input.destination, "VACUUM INTO destination");
  const source = resolve(db.name);
  if (backup === destination || backup === source || destination === source) {
    throw new Error("Backup, VACUUM INTO destination, and the database must be different files");
  }
  if (existsSync(backup) || existsSync(destination)) {
    throw new Error("Backup and VACUUM INTO destination must not already exist");
  }
  if (db.inTransaction) {
    throw new Error("Legacy thread summary maintenance cannot start inside a transaction");
  }
  claimExclusive(db);
  await db.backup(backup);
  try {
    claimExclusive(db);
  } catch (error) {
    rmSync(backup, { force: true });
    throw error;
  }
  let purge: LegacyThreadSummaryPurge;
  try {
    purge = purgeLegacyThreadSummary(db, input.now);
  } catch (error) {
    rmSync(backup, { force: true });
    throw error;
  }
  vacuumDatabaseInto(db, destination);
  return { backup, destination, purge };
}

function claimExclusive(db: Database.Database): void {
  const previousBusy = Number(db.pragma("busy_timeout", { simple: true }));
  db.pragma("busy_timeout = 200");
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
  } catch {
    throw new Error("Database is in use. Stop Regenic before purging legacy thread summaries.");
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.pragma(`busy_timeout = ${previousBusy}`);
  }
}

function assertMaintenancePath(path: string, name: string): string {
  const resolved = resolve(path);
  if (resolved !== path || /[\0\n\r']/.test(path)) {
    throw new Error(`${name} must be an absolute path`);
  }
  return resolved;
}

function purgeWithin(db: Database.Database, now: string): LegacyThreadSummaryPurge {
  const indexDropped = indexExists(db, "blob_references_owner_idx");
  db.exec(`
    CREATE TEMP TABLE legacy_thread_summary_artifacts (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      PRIMARY KEY (org_id, id)
    );
    CREATE TEMP TABLE legacy_thread_summary_segments (
      org_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      generation INTEGER NOT NULL,
      PRIMARY KEY (org_id, content_hash)
    );
    CREATE TEMP TABLE live_artifact_segments (
      org_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      generation INTEGER NOT NULL,
      PRIMARY KEY (org_id, content_hash)
    );
  `);
  try {
    db.prepare(`
      INSERT INTO legacy_thread_summary_artifacts (org_id, id)
      SELECT org_id, id FROM context_artifacts
      WHERE kind = 'thread_summary'
        AND json_extract(payload_json, '$.algorithm_version') = ?
    `).run(LEGACY_THREAD_SUMMARY_ALGORITHM);
    fillSegmentClosure(db, "legacy_thread_summary_segments", `
      artifact.kind = 'thread_summary'
        AND json_extract(artifact.payload_json, '$.algorithm_version') = ?
    `, [LEGACY_THREAD_SUMMARY_ALGORITHM]);

    const states = db.prepare(`
      DELETE FROM context_artifact_states
      WHERE EXISTS (
        SELECT 1 FROM legacy_thread_summary_artifacts artifact
        WHERE artifact.org_id = context_artifact_states.org_id
          AND artifact.id = context_artifact_states.artifact_id
      )
    `).run().changes;
    const references = db.prepare(`
      DELETE FROM blob_references
      WHERE owner_type = 'context_artifact'
        AND EXISTS (
          SELECT 1 FROM legacy_thread_summary_artifacts artifact
          WHERE artifact.org_id = blob_references.owner_org_id
            AND artifact.id = blob_references.owner_id
        )
    `).run().changes;
    const artifacts = db.prepare(`
      DELETE FROM context_artifacts
      WHERE EXISTS (
        SELECT 1 FROM legacy_thread_summary_artifacts artifact
        WHERE artifact.org_id = context_artifacts.org_id
          AND artifact.id = context_artifacts.id
      )
    `).run().changes;
    fillSegmentClosure(db, "live_artifact_segments", "1 = 1");
    const segments = db.prepare(`
      DELETE FROM context_artifact_segments
      WHERE EXISTS (
        SELECT 1 FROM legacy_thread_summary_segments legacy
        WHERE legacy.org_id = context_artifact_segments.org_id
          AND legacy.content_hash = context_artifact_segments.content_hash
      )
      AND NOT EXISTS (
        SELECT 1 FROM live_artifact_segments live
        WHERE live.org_id = context_artifact_segments.org_id
          AND live.content_hash = context_artifact_segments.content_hash
      )
    `).run().changes;
    const checkpoints = db.prepare(`
      DELETE FROM context_projection_checkpoints
      WHERE algorithm_version = ?
    `).run(LEGACY_THREAD_SUMMARY_ALGORITHM).changes;
    const blobsMarked = db.prepare(`
      UPDATE blobs SET unreferenced_at = COALESCE(unreferenced_at, ?)
      WHERE unreferenced_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM blob_references reference
          WHERE reference.content_hash = blobs.content_hash
        )
    `).run(now).changes;
    if (indexDropped) {
      db.exec("DROP INDEX blob_references_owner_idx");
    }
    return {
      artifacts,
      states,
      references,
      segments,
      checkpoints,
      blobs_marked: blobsMarked,
      index_dropped: indexDropped,
    };
  } finally {
    db.exec(`
      DROP TABLE IF EXISTS legacy_thread_summary_artifacts;
      DROP TABLE IF EXISTS legacy_thread_summary_segments;
      DROP TABLE IF EXISTS live_artifact_segments;
    `);
  }
}

function fillSegmentClosure(
  db: Database.Database,
  table: string,
  whereSql: string,
  params: readonly unknown[] = [],
): void {
  const seeded = db.prepare(`
    INSERT OR IGNORE INTO ${table} (org_id, content_hash, generation)
    SELECT artifact.org_id, ref.value, 0
    FROM context_artifacts artifact
    CROSS JOIN json_tree(artifact.payload_json) ref
      ON ref.type = 'text' AND length(ref.value) = 64
    CROSS JOIN context_artifact_segments segment
      ON segment.org_id = artifact.org_id AND segment.content_hash = ref.value
    WHERE ${whereSql}
  `).run(...params);
  const expand = db.prepare(`
    INSERT OR IGNORE INTO ${table} (org_id, content_hash, generation)
    SELECT child.org_id, child.content_hash, ?
    FROM ${table} seen
    CROSS JOIN context_artifact_segments segment
      ON segment.org_id = seen.org_id AND segment.content_hash = seen.content_hash
    CROSS JOIN json_tree(segment.payload_json) ref
      ON ref.type = 'text' AND length(ref.value) = 64
    CROSS JOIN context_artifact_segments child
      ON child.org_id = segment.org_id AND child.content_hash = ref.value
    WHERE seen.generation = ?
  `);
  let generation = 0;
  let added = seeded.changes;
  while (added > 0) {
    added = expand.run(generation + 1, generation).changes;
    generation += 1;
  }
}

function indexExists(db: Database.Database, name: string): boolean {
  const row = db.prepare(`
    SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = ?
  `).get(name) as { present: number } | undefined;
  return row !== undefined;
}
