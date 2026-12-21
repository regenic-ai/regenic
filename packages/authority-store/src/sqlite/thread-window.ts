import type {
  ThreadWindowBoundary,
  ThreadWindowEvent,
  ThreadWindowProbe,
  ThreadWindowRange,
  ThreadWindowRead,
  ThreadWindowRequest,
} from "@regenic/domain";
import { assertThreadWindowRequest, threadReadEpoch, threadWindowFetchLimit } from "@regenic/domain";
import type Database from "better-sqlite3";
import { toEvent, type EventRow } from "./events";
import { readThreadRevision } from "./thread-revision";

interface WindowRow extends EventRow {
  content_media_type: string | null;
}

const COLUMNS = `
  e.id, e.org_id, e.source, e.external_id, e.operation, e.content_hash,
  e.parent_event_id, e.thread_id, e.actor_id, e.required_scope_ids_json,
  e.direction_tags_json, e.weight_hints_json, e.attrs_json, e.record_class,
  e.occurred_at, e.ingested_at, b.media_type AS content_media_type
`;

const READABLE = `
  e.org_id = ?
  AND e.thread_id = ?
  AND e.operation != 'tombstone'
  AND EXISTS (SELECT 1 FROM source_heads h WHERE h.current_event_id = e.id)
`;

/**
 * Current-head messages for one thread, limited by the request.
 * The whole read is one deferred transaction so the epoch matches the rows.
 */
export function readThreadWindow(
  db: Database.Database,
  orgId: string,
  threadId: string,
  request: ThreadWindowRequest,
): ThreadWindowRead {
  assertThreadWindowRequest(request);
  const org = orgId.trim();
  const thread = threadId.trim();
  if (!org || !thread) {
    throw new Error("Thread window requires an organization and thread");
  }
  const read = db.transaction(() => {
    const ranges = (request.ranges ?? []).map((range) =>
      queryRange(db, org, thread, range).map((row) => mapRow(db, row)));
    const events = [
      ...(request.event_ids?.length
        ? queryIds(db, org, thread, request.event_ids).map((row) => mapRow(db, row))
        : []),
      ...(request.identities ?? []).flatMap((identity) => {
        const row = queryIdentity(db, org, thread, identity.source, identity.external_id);
        return row ? [mapRow(db, row)] : [];
      }),
    ];
    const probes = (request.probes ?? []).map((probe) =>
      queryProbe(db, org, thread, probe));
    return {
      read_epoch: threadReadEpoch(readThreadRevision(db, org, thread)),
      ranges,
      events,
      probes,
    };
  });
  return read();
}

function queryRange(
  db: Database.Database,
  orgId: string,
  threadId: string,
  range: ThreadWindowRange,
): WindowRow[] {
  if (range.direction === "latest") {
    const rows = db.prepare(
      `
        SELECT ${COLUMNS}
        FROM events e
        JOIN blobs b ON b.content_hash = e.content_hash
        WHERE ${READABLE}
        ORDER BY e.occurred_at DESC, e.id DESC
        LIMIT ?
      `,
    ).all(orgId, threadId, threadWindowFetchLimit(range)) as WindowRow[];
    return rows.reverse();
  }
  const boundary = range.boundary as ThreadWindowBoundary;
  const before = range.direction === "before";
  const compare = before ? "<" : ">";
  const untilSql = range.until
    ? `AND (e.occurred_at, e.id) ${before ? ">" : "<"} (?, ?)`
    : "";
  const order = before
    ? "ORDER BY e.occurred_at DESC, e.id DESC"
    : "ORDER BY e.occurred_at ASC, e.id ASC";
  const params: unknown[] = [
    orgId,
    threadId,
    boundary.occurred_at,
    boundary.event_id,
  ];
  if (range.until) {
    params.push(range.until.occurred_at, range.until.event_id);
  }
  params.push(threadWindowFetchLimit(range));
  const rows = db.prepare(
    `
      SELECT ${COLUMNS}
      FROM events e
      JOIN blobs b ON b.content_hash = e.content_hash
      WHERE ${READABLE}
        AND (e.occurred_at, e.id) ${compare} (?, ?)
        ${untilSql}
      ${order}
      LIMIT ?
    `,
  ).all(...params) as WindowRow[];
  return before ? rows.reverse() : rows;
}

function queryIds(
  db: Database.Database,
  orgId: string,
  threadId: string,
  eventIds: readonly string[],
): WindowRow[] {
  return db.prepare(
    `
      SELECT ${COLUMNS}
      FROM events e
      JOIN blobs b ON b.content_hash = e.content_hash
      WHERE ${READABLE}
        AND e.id IN (SELECT value FROM json_each(?))
      ORDER BY e.occurred_at ASC, e.id ASC
    `,
  ).all(orgId, threadId, JSON.stringify(eventIds)) as WindowRow[];
}

function queryIdentity(
  db: Database.Database,
  orgId: string,
  threadId: string,
  source: string,
  externalId: string,
): WindowRow | undefined {
  return db.prepare(
    `
      SELECT ${COLUMNS}
      FROM events e
      JOIN blobs b ON b.content_hash = e.content_hash
      WHERE ${READABLE}
        AND e.source = ?
        AND e.external_id = ?
      LIMIT 1
    `,
  ).get(orgId, threadId, source, externalId) as WindowRow | undefined;
}

function queryProbe(
  db: Database.Database,
  orgId: string,
  threadId: string,
  probe: ThreadWindowProbe,
): boolean {
  const start = `(e.occurred_at, e.id) ${probe.kind === "before" ? "<" : ">"} (?, ?)`;
  const end = probe.kind === "between"
    ? "AND (e.occurred_at, e.id) < (?, ?)"
    : "";
  const params: unknown[] = [
    orgId,
    threadId,
    probe.boundary.occurred_at,
    probe.boundary.event_id,
  ];
  if (probe.kind === "between" && probe.until) {
    params.push(probe.until.occurred_at, probe.until.event_id);
  }
  const row = db.prepare(
    `
      SELECT 1 AS ok
      FROM events e
      JOIN blobs b ON b.content_hash = e.content_hash
      WHERE ${READABLE}
        AND ${start}
        ${end}
      LIMIT 1
    `,
  ).get(...params) as { ok: number } | undefined;
  return row !== undefined;
}

function mapRow(db: Database.Database, row: WindowRow): ThreadWindowEvent {
  return {
    ...toEvent(db, row),
    ...(row.content_media_type ? { content_media_type: row.content_media_type } : {}),
  };
}
