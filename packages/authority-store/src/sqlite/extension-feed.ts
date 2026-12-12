import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

const RETENTION_DAYS = 30;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const KINDS = ["message", "conversation", "work_item", "work_run", "delivery", "recipe"] as const;

export type ExtensionKind = (typeof KINDS)[number];

export interface ExtensionChange {
  seq: string;
  kind: string;
  op: "upsert" | "delete";
  record_id: string;
  at: string;
  record?: Record<string, unknown>;
}

export interface ExtensionPage {
  epoch: string;
  changes: ExtensionChange[];
  next: string;
  has_more: boolean;
  cursor?: string;
}

export class ExtensionFeedRebuildError extends Error {
  readonly code = "rebuild_required";

  constructor() {
    super("Change feed cursor is older than the retained log");
    this.name = "ExtensionFeedRebuildError";
  }
}

export class ExtensionFeedConnection {
  private readonly database: Database.Database;

  constructor(path: string) {
    this.database = new Database(path);
    this.database.pragma("busy_timeout = 5000");
    this.database.pragma("foreign_keys = ON");
  }

  close(): void {
    this.database.close();
  }

  info(kinds: readonly string[]): {
    kinds: Array<{ kind: string; fields: Array<{ name: string; type: string }> }>;
    oldest_at: string;
    retention_days: number;
  } {
    this.purge();
    const oldest = this.database
      .prepare(`SELECT MIN(at) AS at FROM extension_changes`)
      .get() as { at: string | null };
    const allowed = new Set(kinds);
    return {
      retention_days: RETENTION_DAYS,
      oldest_at: oldest.at ?? new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString(),
      kinds: FIELD_SCHEMA.filter((item) => allowed.has(item.kind)),
    };
  }

  read(after: string, limit: number, kinds: readonly string[]): ExtensionPage {
    this.purge();
    const epoch = this.epoch();
    const cursor = Number(after || "0");
    this.assertRetained(cursor);
    const rows = this.page(cursor, limit, kinds);
    const last = rows.at(-1);
    const next = last ? String(last.seq) : String(cursor);
    return {
      epoch,
      changes: rows.map(toChange),
      next,
      has_more: this.hasMore(Number(next), kinds),
    };
  }

  snapshot(cursor: string | undefined, limit: number, kinds: readonly string[]): ExtensionPage {
    this.purge();
    const epoch = this.epoch();
    if (kinds.length === 0) {
      return { epoch, changes: [], next: "0", has_more: false };
    }
    const parsed = parseSnapshotCursor(cursor);
    if (cursor && !parsed) throw new ExtensionFeedRebuildError();
    const snapshotId = parsed?.id ?? this.materialize(epoch, kinds);
    const position = parsed?.position ?? 0;
    const head = this.database
      .prepare(`SELECT next_seq AS next, epoch FROM extension_snapshots WHERE id = ?`)
      .get(snapshotId) as { next: string; epoch: string } | undefined;
    if (!head || head.epoch !== epoch) throw new ExtensionFeedRebuildError();
    const rows = this.database
      .prepare(
        `
          SELECT kind, op, record_id, at, record_json, position
          FROM extension_snapshot_rows
          WHERE snapshot_id = ? AND position >= ? AND kind IN (${placeholders(kinds)})
          ORDER BY position
          LIMIT ?
        `,
      )
      .all(snapshotId, position, ...kinds, limit + 1) as SnapshotRow[];
    const page = rows.slice(0, limit);
    const more = rows.length > limit;
    const nextPosition = page.length ? page[page.length - 1].position + 1 : position;
    return {
      epoch,
      changes: page.map((row) => ({
        seq: "0",
        kind: row.kind,
        op: row.op,
        record_id: row.record_id,
        at: row.at,
        ...(row.record_json ? { record: JSON.parse(row.record_json) as Record<string, unknown> } : {}),
      })),
      next: head.next,
      has_more: more,
      ...(more ? { cursor: `${snapshotId}:${nextPosition}` } : {}),
    };
  }

  resolve(target: string, recordId: string): {
    thread_id?: string;
    event_id?: string;
    recipe_id?: string;
    run_id?: string;
  } | null {
    if (target === "message") {
      const parsed = parseMessageRecordId(recordId);
      if (!parsed) return null;
      const row = this.database
        .prepare(
          `
            SELECT e.id AS event_id, e.thread_id AS thread_id
            FROM events e
            JOIN source_heads h
              ON h.org_id = e.org_id AND h.source = e.source AND h.external_id = e.external_id
             AND h.current_event_id = e.id
            WHERE e.source = ? AND e.external_id = ? AND e.operation != 'tombstone'
          `,
        )
        .get(parsed[0], parsed[1]) as { event_id: string; thread_id: string | null } | undefined;
      return row ? { event_id: row.event_id, ...(row.thread_id ? { thread_id: row.thread_id } : {}) } : null;
    }
    if (target === "thread") {
      const row = this.database
        .prepare(`SELECT thread_id FROM thread_heads WHERE thread_id = ?`)
        .get(recordId) as { thread_id: string } | undefined;
      return row ? { thread_id: row.thread_id } : null;
    }
    if (target === "run") {
      const row = this.database
        .prepare(`SELECT id, recipe_id, work_item_id FROM work_runs WHERE id = ?`)
        .get(recordId) as { id: string; recipe_id: string; work_item_id: string } | undefined;
      if (!row) return null;
      const item = this.database
        .prepare(`SELECT thread_id FROM work_items WHERE id = ?`)
        .get(row.work_item_id) as { thread_id: string } | undefined;
      return {
        run_id: row.id,
        recipe_id: row.recipe_id,
        ...(item ? { thread_id: item.thread_id } : {}),
      };
    }
    return null;
  }

  private materialize(epoch: string, kinds: readonly string[]): string {
    const id = randomUUID();
    const write = this.database.transaction(() => {
      const next = String(
        (this.database
          .prepare(`SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'extension_changes'), 0) AS seq`)
          .get() as { seq: number }).seq,
      );
      const rows = snapshotRows(this.database).filter((row) => kinds.includes(row.kind));
      this.database
        .prepare(`INSERT INTO extension_snapshots (id, next_seq, epoch, created_at) VALUES (?, ?, ?, ?)`)
        .run(id, next, epoch, new Date().toISOString());
      const insert = this.database.prepare(
        `
          INSERT INTO extension_snapshot_rows (
            snapshot_id, position, kind, op, record_id, at, record_json
          ) VALUES (?, ?, ?, 'upsert', ?, ?, ?)
        `,
      );
      rows.forEach((row, position) => {
        insert.run(id, position, row.kind, row.record_id, row.at, row.record_json);
      });
    });
    write.immediate();
    return id;
  }

  private page(after: number, limit: number, kinds: readonly string[]): ChangeRow[] {
    if (kinds.length === 0) return [];
    return this.database
      .prepare(
        `
          SELECT seq, kind, op, record_id, at, record_json
          FROM extension_changes
          WHERE seq > ? AND kind IN (${placeholders(kinds)})
          ORDER BY seq
          LIMIT ?
        `,
      )
      .all(after, ...kinds, limit) as ChangeRow[];
  }

  private hasMore(after: number, kinds: readonly string[]): boolean {
    if (kinds.length === 0) return false;
    const row = this.database
      .prepare(
        `SELECT 1 AS ok FROM extension_changes WHERE seq > ? AND kind IN (${placeholders(kinds)}) LIMIT 1`,
      )
      .get(after, ...kinds) as { ok: number } | undefined;
    return Boolean(row);
  }

  private assertRetained(after: number): void {
    if (!Number.isInteger(after) || after < 0) throw new ExtensionFeedRebuildError();
    const issued = this.database
      .prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'extension_changes'`)
      .get() as { seq: number } | undefined;
    const issuedSeq = issued?.seq ?? 0;
    if (after > issuedSeq) throw new ExtensionFeedRebuildError();
    const oldest = this.database
      .prepare(`SELECT MIN(seq) AS seq FROM extension_changes`)
      .get() as { seq: number | null };
    const forgottenStart = issuedSeq > 0 && (oldest.seq == null || oldest.seq > 1);
    if (after === 0) {
      if (forgottenStart) throw new ExtensionFeedRebuildError();
      return;
    }
    if (oldest.seq != null && after + 1 < oldest.seq) {
      throw new ExtensionFeedRebuildError();
    }
  }

  private purge(): void {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString();
    this.database.prepare(`DELETE FROM extension_changes WHERE at < ?`).run(cutoff);
    this.database
      .prepare(`DELETE FROM extension_snapshots WHERE created_at < ?`)
      .run(new Date(Date.now() - 86_400_000).toISOString());
  }

  private epoch(): string {
    const row = this.database.prepare(`SELECT epoch FROM extension_feed_epoch WHERE id = 1`).get() as { epoch: string };
    return row.epoch;
  }
}

interface ChangeRow {
  seq: number;
  kind: string;
  op: "upsert" | "delete";
  record_id: string;
  at: string;
  record_json: string | null;
}

interface SnapshotRow extends Omit<ChangeRow, "seq"> {
  position: number;
}

function toChange(row: ChangeRow): ExtensionChange {
  return {
    seq: String(row.seq),
    kind: row.kind,
    op: row.op,
    record_id: row.record_id,
    at: row.at,
    ...(row.record_json ? { record: JSON.parse(row.record_json) as Record<string, unknown> } : {}),
  };
}

function parseSnapshotCursor(cursor: string | undefined): { id: string; position: number } | null {
  if (!cursor) return null;
  const cut = cursor.lastIndexOf(":");
  if (cut <= 0) return null;
  const position = Number(cursor.slice(cut + 1));
  if (!Number.isInteger(position) || position < 0) return null;
  return { id: cursor.slice(0, cut), position };
}

function parseMessageRecordId(recordId: string): [string, string] | null {
  try {
    const parsed = JSON.parse(recordId) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    if (typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return null;
    return [parsed[0], parsed[1]];
  } catch {
    return null;
  }
}

function placeholders(values: readonly string[]): string {
  return values.map(() => "?").join(", ");
}

function snapshotRows(database: Database.Database): Array<{
  kind: string;
  record_id: string;
  at: string;
  record_json: string;
}> {
  const messages = database
    .prepare(
      `
        SELECT json_array(e.source, e.external_id) AS record_id,
               e.thread_id, e.source, e.actor_id, e.occurred_at,
               e.direction, e.record_class, e.ingested_at
        FROM events e
        JOIN source_heads h
          ON h.org_id = e.org_id AND h.source = e.source AND h.external_id = e.external_id
         AND h.current_event_id = e.id
        WHERE e.operation != 'tombstone'
      `,
    )
    .all() as Array<Record<string, string | null>>;
  const conversations = database
    .prepare(
      `
        SELECT t.thread_id, t.display_name, t.face_occurred_at, t.attributes_json, e.source, e.ingested_at
        FROM thread_heads t
        LEFT JOIN events e ON e.id = t.face_event_id
      `,
    )
    .all() as Array<Record<string, string | null>>;
  const items = database
    .prepare(
      `SELECT id, thread_id, recipe_id, thread_facet, status, created_at, updated_at FROM work_items`,
    )
    .all() as Array<Record<string, string | null>>;
  const runs = database
    .prepare(
      `
        SELECT id, work_item_id, recipe_id, executor_type, trigger_kind, status, created_at, updated_at, result_json
        FROM work_runs
      `,
    )
    .all() as Array<Record<string, string | null>>;
  const deliveries = database
    .prepare(
      `SELECT id, work_item_id, recipe_id, kind, status, attempts, created_at, updated_at FROM work_deliveries`,
    )
    .all() as Array<Record<string, string | number | null>>;
  const recipes = database
    .prepare(`SELECT id, name, enabled, created_at, updated_at FROM recipes`)
    .all() as Array<{ id: string; name: string; enabled: number; created_at: string; updated_at: string }>;
  const rows = [
    ...messages.map((row) => ({
      kind: "message",
      record_id: String(row.record_id),
      at: row.ingested_at ?? new Date(0).toISOString(),
      record_json: JSON.stringify({
        thread_id: row.thread_id,
        source: row.source,
        actor_id: row.actor_id,
        occurred_at: row.occurred_at,
        direction: row.direction,
        record_class: row.record_class,
      }),
    })),
    ...conversations.map((row) => ({
      kind: "conversation",
      record_id: String(row.thread_id),
      at: row.ingested_at ?? String(row.face_occurred_at),
      record_json: JSON.stringify({
        thread_id: row.thread_id,
        display_name: row.display_name,
        source: row.source,
        last_activity_at: row.face_occurred_at,
        attributes: attributesOf(row.attributes_json),
      }),
    })),
    ...items.map((row) => ({
      kind: "work_item",
      record_id: String(row.id),
      at: String(row.updated_at),
      record_json: JSON.stringify({
        thread_id: row.thread_id,
        recipe_id: row.recipe_id,
        unit_kind: row.thread_facet,
        status: row.status,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }),
    })),
    ...runs.map((row) => ({
      kind: "work_run",
      record_id: String(row.id),
      at: String(row.updated_at),
      record_json: JSON.stringify({
        work_item_id: row.work_item_id,
        recipe_id: row.recipe_id,
        executor_type: row.executor_type,
        trigger_kind: row.trigger_kind,
        status: row.status,
        created_at: row.created_at,
        updated_at: row.updated_at,
        ...workRunFeedFields(row.result_json),
      }),
    })),
    ...deliveries.map((row) => ({
      kind: "delivery",
      record_id: String(row.id),
      at: String(row.updated_at),
      record_json: JSON.stringify({
        work_item_id: row.work_item_id,
        recipe_id: row.recipe_id,
        kind: row.kind,
        status: row.status,
        attempts: row.attempts,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }),
    })),
    ...recipes.map((row) => ({
      kind: "recipe",
      record_id: row.id,
      at: row.updated_at,
      record_json: JSON.stringify({
        name: row.name,
        enabled: row.enabled === 1,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }),
    })),
  ];
  rows.sort((left, right) => left.kind.localeCompare(right.kind) || left.record_id.localeCompare(right.record_id));
  return rows;
}

const FIELD_SCHEMA = [
  fields("message", [
    ["thread_id", "ref"],
    ["source", "string"],
    ["actor_id", "ref"],
    ["occurred_at", "time"],
    ["direction", "enum"],
    ["record_class", "enum"],
  ]),
  fields("conversation", [
    ["thread_id", "ref"],
    ["display_name", "string"],
    ["source", "string"],
    ["last_activity_at", "time"],
    ["attributes", "object"],
  ]),
  fields("work_item", [
    ["thread_id", "ref"],
    ["recipe_id", "ref"],
    ["unit_kind", "enum"],
    ["status", "enum"],
    ["created_at", "time"],
    ["updated_at", "time"],
  ]),
  fields("work_run", [
    ["work_item_id", "ref"],
    ["recipe_id", "ref"],
    ["executor_type", "string"],
    ["trigger_kind", "enum"],
    ["status", "enum"],
    ["created_at", "time"],
    ["updated_at", "time"],
    ["result_summary", "string"],
    ["uncached_input_tokens", "number"],
    ["cache_read_tokens", "number"],
    ["cache_write_tokens", "number"],
    ["output_tokens", "number"],
  ]),
  fields("delivery", [
    ["work_item_id", "ref"],
    ["recipe_id", "ref"],
    ["kind", "enum"],
    ["status", "enum"],
    ["attempts", "number"],
    ["created_at", "time"],
    ["updated_at", "time"],
  ]),
  fields("recipe", [
    ["name", "string"],
    ["enabled", "boolean"],
    ["created_at", "time"],
    ["updated_at", "time"],
  ]),
];

function attributesOf(raw: string | null): Record<string, string> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const attributes: Record<string, string> = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && item) attributes[key] = item;
    }
    return Object.keys(attributes).length > 0 ? attributes : null;
  } catch {
    return null;
  }
}

function workRunFeedFields(raw: string | null): {
  result_summary: string | null;
  uncached_input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
} {
  const empty = {
    result_summary: null,
    uncached_input_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    output_tokens: null,
  };
  if (!raw) return empty;
  try {
    const value = JSON.parse(raw) as { summary?: unknown; usage?: Record<string, unknown> };
    const summary = typeof value.summary === "string" ? value.summary.slice(0, 200) : null;
    const usage = value.usage;
    const count = (key: string) => {
      const item = usage?.[key];
      return Number.isInteger(item) && Number(item) >= 0 ? Number(item) : null;
    };
    return {
      result_summary: summary,
      uncached_input_tokens: count("uncached_input_tokens"),
      cache_read_tokens: count("cache_read_tokens"),
      cache_write_tokens: count("cache_write_tokens"),
      output_tokens: count("output_tokens"),
    };
  } catch {
    return empty;
  }
}

function fields(kind: string, names: Array<[string, string]>): {
  kind: string;
  fields: Array<{ name: string; type: string }>;
} {
  return { kind, fields: names.map(([name, type]) => ({ name, type })) };
}

export function clampFeedLimit(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

export function clampWaitTimeout(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 25_000;
  return Math.min(Math.floor(parsed), 60_000);
}
