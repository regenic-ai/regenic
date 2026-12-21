import type {
  ThreadWindowBoundary,
  ThreadWindowEvent,
  ThreadWindowProbe,
  ThreadWindowRange,
  ThreadWindowRead,
  ThreadWindowRequest,
} from "@regenic/domain";
import { assertThreadWindowRequest, threadReadEpoch, threadWindowFetchLimit } from "@regenic/domain";
import type { PoolClient } from "pg";
import { toEvent, type EventRow } from "./events";
import type { PgSql } from "./sql";
import { readThreadRevision } from "./thread-revision";

interface WindowRow extends EventRow {
  content_media_type: string | null;
}

const COLUMNS = `
  e.id, e.org_id, e.source, e.external_id, e.operation, e.content_hash,
  e.parent_event_id, e.thread_id, e.actor_id, e.required_scope_ids,
  e.direction_tags, e.weight_hints, e.attrs, e.record_class,
  e.occurred_at, e.ingested_at, b.media_type AS content_media_type
`;

const READABLE = `
  e.org_id = $ORG
  AND e.thread_id = $THREAD
  AND e.operation != 'tombstone'
  AND EXISTS (SELECT 1 FROM source_heads h WHERE h.current_event_id = e.id)
`;

/**
 * Current-head messages for one thread, limited by the request.
 * Repeatable read keeps the epoch and the rows on one snapshot.
 */
export async function readThreadWindow(
  db: PgSql,
  orgId: string,
  threadId: string,
  request: ThreadWindowRequest,
): Promise<ThreadWindowRead> {
  assertThreadWindowRequest(request);
  const org = orgId.trim();
  const thread = threadId.trim();
  if (!org || !thread) {
    throw new Error("Thread window requires an organization and thread");
  }
  return db.withTx(async (client) => {
    const ranges = [];
    for (const range of request.ranges ?? []) {
      const rows = await queryRange(db, client, org, thread, range);
      ranges.push(rows.map((row) => mapRow(db, row)));
    }
    const events: ThreadWindowEvent[] = [];
    if (request.event_ids?.length) {
      const rows = await queryIds(db, client, org, thread, request.event_ids);
      events.push(...rows.map((row) => mapRow(db, row)));
    }
    for (const identity of request.identities ?? []) {
      const row = await queryIdentity(
        db, client, org, thread, identity.source, identity.external_id,
      );
      if (row) events.push(mapRow(db, row));
    }
    const probes: boolean[] = [];
    for (const probe of request.probes ?? []) {
      probes.push(await queryProbe(db, client, org, thread, probe));
    }
    return {
      read_epoch: threadReadEpoch(await readThreadRevision(db, org, thread, client)),
      ranges,
      events,
      probes,
    };
  }, "REPEATABLE READ");
}

function queryRange(
  db: PgSql,
  client: PoolClient,
  orgId: string,
  threadId: string,
  range: ThreadWindowRange,
): Promise<WindowRow[]> {
  const params: unknown[] = [orgId, threadId];
  const readable = bindReadable();
  if (range.direction === "latest") {
    params.push(threadWindowFetchLimit(range));
    return db.query<WindowRow>(
      `
        SELECT ${COLUMNS}
        FROM events e
        JOIN blobs b ON b.content_hash = e.content_hash
        WHERE ${readable}
        ORDER BY e.occurred_at DESC, e.id DESC
        LIMIT $${params.length}
      `,
      params,
      client,
    ).then((rows) => rows.reverse());
  }
  const boundary = range.boundary as ThreadWindowBoundary;
  const before = range.direction === "before";
  const compare = before ? "<" : ">";
  params.push(boundary.occurred_at, boundary.event_id);
  const boundarySql = `(e.occurred_at, e.id) ${compare} ($${params.length - 1}::timestamptz, $${params.length})`;
  let untilSql = "";
  if (range.until) {
    params.push(range.until.occurred_at, range.until.event_id);
    const untilCompare = before ? ">" : "<";
    untilSql = `AND (e.occurred_at, e.id) ${untilCompare} ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  params.push(threadWindowFetchLimit(range));
  const order = before
    ? "ORDER BY e.occurred_at DESC, e.id DESC"
    : "ORDER BY e.occurred_at ASC, e.id ASC";
  return db.query<WindowRow>(
    `
      SELECT ${COLUMNS}
      FROM events e
      JOIN blobs b ON b.content_hash = e.content_hash
      WHERE ${readable}
        AND ${boundarySql}
        ${untilSql}
      ${order}
      LIMIT $${params.length}
    `,
    params,
    client,
  ).then((rows) => before ? rows.reverse() : rows);
}

function queryIds(
  db: PgSql,
  client: PoolClient,
  orgId: string,
  threadId: string,
  eventIds: readonly string[],
): Promise<WindowRow[]> {
  const params: unknown[] = [orgId, threadId, [...eventIds]];
  return db.query<WindowRow>(
    `
      SELECT ${COLUMNS}
      FROM events e
      JOIN blobs b ON b.content_hash = e.content_hash
      WHERE ${bindReadable()}
        AND e.id = ANY($3::text[])
      ORDER BY e.occurred_at ASC, e.id ASC
    `,
    params,
    client,
  );
}

function queryIdentity(
  db: PgSql,
  client: PoolClient,
  orgId: string,
  threadId: string,
  source: string,
  externalId: string,
): Promise<WindowRow | null> {
  const params: unknown[] = [orgId, threadId, source, externalId];
  return db.queryOne<WindowRow>(
    `
      SELECT ${COLUMNS}
      FROM events e
      JOIN blobs b ON b.content_hash = e.content_hash
      WHERE ${bindReadable()}
        AND e.source = $3
        AND e.external_id = $4
      LIMIT 1
    `,
    params,
    client,
  );
}

function queryProbe(
  db: PgSql,
  client: PoolClient,
  orgId: string,
  threadId: string,
  probe: ThreadWindowProbe,
): Promise<boolean> {
  const params: unknown[] = [
    orgId,
    threadId,
    probe.boundary.occurred_at,
    probe.boundary.event_id,
  ];
  const compare = probe.kind === "before" ? "<" : ">";
  let end = "";
  if (probe.kind === "between" && probe.until) {
    params.push(probe.until.occurred_at, probe.until.event_id);
    end = `AND (e.occurred_at, e.id) < ($5::timestamptz, $6)`;
  }
  return db.queryOne<{ ok: number }>(
    `
      SELECT 1 AS ok
      FROM events e
      JOIN blobs b ON b.content_hash = e.content_hash
      WHERE ${bindReadable()}
        AND (e.occurred_at, e.id) ${compare} ($3::timestamptz, $4)
        ${end}
      LIMIT 1
    `,
    params,
    client,
  ).then((row) => row !== null);
}

function bindReadable(): string {
  return READABLE.split("$ORG").join("$1").split("$THREAD").join("$2");
}

function mapRow(db: PgSql, row: WindowRow): ThreadWindowEvent {
  return {
    ...toEvent(db, row),
    ...(row.content_media_type ? { content_media_type: row.content_media_type } : {}),
  };
}
