import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

interface SqliteStatement {
  get(...args: unknown[]): Record<string, unknown> | undefined;
  run(...args: unknown[]): unknown;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export class DataVersions {
  private readonly db: SqliteDatabase;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (path: string) => SqliteDatabase;
    };
    this.db = new DatabaseSync(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS plugin_data_version (
      plugin_id TEXT PRIMARY KEY,
      data_version INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )`);
  }

  get(id: string): number | null {
    const row = this.db.prepare(
      "SELECT data_version FROM plugin_data_version WHERE plugin_id = ?",
    ).get(id);
    return row ? Number(row.data_version) : null;
  }

  set(id: string, version: number, at: string): void {
    this.db.prepare(
      `INSERT INTO plugin_data_version (plugin_id, data_version, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(plugin_id) DO UPDATE SET data_version = excluded.data_version, updated_at = excluded.updated_at`,
    ).run(id, version, at);
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM plugin_data_version WHERE plugin_id = ?").run(id);
  }

  /** Follow a package rename; keep the recorded version on the new id. */
  rename(from: string, to: string, at: string): void {
    if (!from || from === to) {
      return;
    }
    const version = this.get(from);
    if (version === null) {
      return;
    }
    if (this.get(to) === null) {
      this.set(to, version, at);
    }
    this.delete(from);
  }

  close(): void {
    this.db.close();
  }
}
