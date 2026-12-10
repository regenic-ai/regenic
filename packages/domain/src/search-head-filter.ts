import { canonicalContextJson } from "./context-canonical";
import type { ContextRequestFilters, ContextSearchSort } from "./context-request";

/** Shared by the lexical and vector indexes. Both already depend on domain, not on the authority store. */
export interface RankedHeadQuery {
  org_id: string;
  authority_path: string;
  filters?: ContextRequestFilters;
  stamp: string;
}

/**
 * Filters that define a reusable search corpus. Request-selective predicates
 * are deliberately excluded: changing a thread or time range must not rebuild
 * the persistent ranked set.
 */
export function rankedHeadCorpusFilters(
  filters: ContextRequestFilters | undefined,
): ContextRequestFilters | undefined {
  return filters?.app_scope ? { app_scope: filters.app_scope } : undefined;
}

/**
 * ORDER BY for a ranked FTS match. Time orders require the events alias `e`.
 * The clause is chosen from the sort enum, never from caller text.
 * julianday compares instants, so an offset timestamp sorts with its UTC time.
 */
export function rankedMatchOrderSql(sort: ContextSearchSort | undefined): string {
  if (sort === "newest") return "julianday(e.occurred_at) DESC, d.event_id";
  if (sort === "oldest") return "julianday(e.occurred_at) ASC, d.event_id";
  return "bm25(context_lexical_documents_fts), d.event_id";
}

/** True when a request needs a predicate in addition to its reusable corpus. */
export function hasRankedHeadQueryFilters(filters: ContextRequestFilters | undefined): boolean {
  return filters?.sources !== undefined
    || filters?.thread_ids !== undefined
    || filters?.actor_ids !== undefined
    || filters?.occurred_after !== undefined
    || filters?.occurred_before !== undefined;
}

/**
 * Request-selective predicate over immutable Event metadata. The ranked table
 * supplies the current/visible corpus membership; this predicate only narrows
 * it and therefore preserves the caller's ranked stamp.
 */
export function rankedHeadQueryWhere(
  orgId: string,
  filters: ContextRequestFilters | undefined,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [orgId];
  const bind = (value: unknown): string => {
    params.push(value);
    return "?";
  };
  const clauses = ["e.org_id = ?", ...rankedHeadRequestClauses(filters, bind)];
  return { sql: clauses.join(" AND "), params };
}

function rankedHeadRequestClauses(
  filters: ContextRequestFilters | undefined,
  bind: (value: unknown) => string,
): string[] {
  const clauses: string[] = [];
  for (const [column, values] of [
    ["source", filters?.sources],
    ["thread_id", filters?.thread_ids],
    ["actor_id", filters?.actor_ids],
  ] as const) {
    if (values !== undefined) {
      clauses.push(`e.${column} IN (SELECT value FROM json_each(${bind(JSON.stringify(values))}))`);
    }
  }
  for (const [value, comparison] of [
    [filters?.occurred_after, ">="],
    [filters?.occurred_before, "<="],
  ] as const) {
    if (value !== undefined && Number.isFinite(Date.parse(value))) {
      const second = new Date(Math.floor(Date.parse(value) / 1000) * 1000).toISOString();
      const modifier = comparison === "<=" ? ", '+1 second'" : "";
      clauses.push(`julianday(e.occurred_at) ${comparison} julianday(${bind(second)}${modifier})`);
    }
  }
  return clauses;
}

/**
 * Predicate for a current, visible, searchable head.
 * Aliases: source_heads `h`, events `e`, blobs `b`.
 * Time bounds follow the authority read: whole seconds here, exact milliseconds after the shortlist is loaded.
 */
export function authorizedHeadWhere(
  orgId: string,
  filters: ContextRequestFilters | undefined,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [orgId];
  const bind = (value: unknown): string => {
    params.push(value);
    return "?";
  };
  const clauses = [
    "h.org_id = ?",
    "e.operation != 'tombstone'",
    "e.content_hash IS NOT NULL",
    "length(trim(b.media_type)) > 0",
    "json_valid(e.required_scope_ids_json)",
    "json_type(e.required_scope_ids_json) = 'array'",
    "json_array_length(e.required_scope_ids_json) > 0",
    `NOT EXISTS (
      SELECT 1 FROM json_each(e.required_scope_ids_json) AS scope
      WHERE typeof(scope.value) != 'text' OR length(trim(scope.value)) = 0
    )`,
  ];
  clauses.push(...rankedHeadRequestClauses(filters, bind));
  const appScope = filters?.app_scope;
  if (appScope) {
    const sourceClause = appScope.agent_sources.length
      ? `e.source IN (SELECT value FROM json_each(${bind(JSON.stringify(appScope.agent_sources))}))`
      : undefined;
    const prefixClauses = appScope.agent_thread_prefixes.map((prefix) => {
      const exact = prefix.endsWith(":")
        ? ` OR e.thread_id = ${bind(prefix.slice(0, -1))}`
        : "";
      return `(e.thread_id IS NOT NULL AND (instr(e.thread_id, ${bind(prefix)}) = 1${exact}))`;
    });
    if (appScope.class === "agent") {
      const parts = [sourceClause, ...prefixClauses].filter((part): part is string => part !== undefined);
      clauses.push(parts.length ? `(${parts.join(" OR ")})` : "(1 = 0)");
    } else {
      if (sourceClause) clauses.push(`NOT (${sourceClause})`);
      for (const prefix of prefixClauses) clauses.push(`NOT ${prefix}`);
    }
  }
  return { sql: clauses.join(" AND "), params };
}

/** Org, generation, and stable corpus scope. A request predicate never changes this key. */
export function authorizedHeadFilterKey(
  orgId: string,
  filters: ContextRequestFilters | undefined,
  generation: string,
): string {
  return `${orgId}\0${generation}\0${canonicalContextJson(rankedHeadCorpusFilters(filters) ?? {})}`;
}

export function authorizedHeadScopeKey(
  stamp: string,
  orgId: string,
  filters: ContextRequestFilters | undefined,
  generation: string,
): string {
  return `${stamp}\0${authorizedHeadFilterKey(orgId, filters, generation)}`;
}

export function authorityHeadFrom(whereSql: string): string {
  return `
    FROM regenic_auth.source_heads h
    JOIN regenic_auth.events e
      ON e.id = h.current_event_id AND e.org_id = h.org_id
    JOIN regenic_auth.blobs b ON b.content_hash = e.content_hash
    WHERE ${whereSql}
  `;
}

/** One page of head identities. The blob predicate is applied afterwards, only to these ids. */
export function authorityHeadPageSql(): string {
  return `
    SELECT h.source AS source, h.external_id AS external_id, h.current_event_id AS event_id
    FROM regenic_auth.source_heads h
    WHERE h.org_id = ? AND (h.source, h.external_id) > (?, ?)
    ORDER BY h.source, h.external_id
    LIMIT ?
  `;
}

/** Events appended after a stored sequence. Reads the event-log tail, not the whole corpus. */
export function authorityEventsAfterSql(): string {
  return `
    SELECT id AS event_id
    FROM regenic_auth.events
    WHERE org_id = ? AND sequence > ?
  `;
}

/**
 * Searchable heads among an already bounded id list.
 * `idTable` is a local temp table of event ids, never caller text.
 */
export function authorityHeadQualifyFrom(whereSql: string, idTable: string): string {
  return `
    FROM ${idTable} ids
    JOIN regenic_auth.events e ON e.id = ids.event_id
    JOIN regenic_auth.source_heads h
      ON h.org_id = e.org_id AND h.current_event_id = e.id
    JOIN regenic_auth.blobs b ON b.content_hash = e.content_hash
    WHERE ${whereSql}
  `;
}
