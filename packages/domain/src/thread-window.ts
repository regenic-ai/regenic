import type { EventRecord } from "./ingestion";

/** One indexed read stays inside this many message rows. */
export const THREAD_WINDOW_ROW_CAP = 100;
export const THREAD_WINDOW_RANGE_CAP = 40;
export const THREAD_WINDOW_ID_CAP = 100;
export const THREAD_WINDOW_IDENTITY_CAP = 40;
export const THREAD_WINDOW_PROBE_CAP = 40;
/** Messages one caller page may contain. Same ceiling as `range.limit`. */
export const THREAD_WINDOW_PAGE_LIMIT = 50;
export const THREAD_WINDOW_RANGE_LIMIT = THREAD_WINDOW_PAGE_LIMIT;

export type ThreadWindowEvent = EventRecord & { content_media_type?: string };

/** Monotonic per thread. The face row can disappear without resetting this. */
export function threadReadEpoch(revision: number): string {
  return `thread:${revision}`;
}

/**
 * Rows the query actually reads. Before and after take one past the page,
 * the same way a cursor paginator uses `page_size + 1` to see another page.
 * `latest` is an exact read and does not look ahead.
 */
export function threadWindowFetchLimit(range: ThreadWindowRange): number {
  return range.direction === "latest" ? range.limit : range.limit + 1;
}

export interface ThreadWindowBoundary {
  occurred_at: string;
  event_id: string;
}

export interface ThreadWindowRange {
  direction: "before" | "after" | "latest";
  boundary?: ThreadWindowBoundary;
  until?: ThreadWindowBoundary;
  limit: number;
}

export interface ThreadWindowIdentity {
  source: string;
  external_id: string;
}

export interface ThreadWindowProbe {
  kind: "before" | "after" | "between";
  boundary: ThreadWindowBoundary;
  /** Exclusive end. Required for `between`. */
  until?: ThreadWindowBoundary;
}

/**
 * A bounded read of one thread. Ranges, ids, and probes are separate so a
 * caller can ask for neighbors without pulling the rest of the thread.
 */
export interface ThreadWindowRequest {
  ranges?: readonly ThreadWindowRange[];
  event_ids?: readonly string[];
  identities?: readonly ThreadWindowIdentity[];
  probes?: readonly ThreadWindowProbe[];
}

export interface ThreadWindowRead {
  read_epoch: string;
  /** One chronological list per requested range, in request order. */
  ranges: ThreadWindowEvent[][];
  /** Current heads requested by id or source identity. */
  events: ThreadWindowEvent[];
  /** One flag per probe, in request order. */
  probes: boolean[];
}

export function assertThreadWindowRequest(request: ThreadWindowRequest): void {
  const ranges = request.ranges ?? [];
  const eventIds = request.event_ids ?? [];
  const identities = request.identities ?? [];
  const probes = request.probes ?? [];
  if (ranges.length > THREAD_WINDOW_RANGE_CAP) {
    throw new Error("Thread window has too many ranges");
  }
  if (eventIds.length > THREAD_WINDOW_ID_CAP) {
    throw new Error("Thread window has too many event ids");
  }
  if (identities.length > THREAD_WINDOW_IDENTITY_CAP) {
    throw new Error("Thread window has too many identities");
  }
  if (probes.length > THREAD_WINDOW_PROBE_CAP) {
    throw new Error("Thread window has too many probes");
  }
  let rows = 0;
  for (const range of ranges) {
    if (range.direction !== "before" && range.direction !== "after" && range.direction !== "latest") {
      throw new Error("Thread window range direction is invalid");
    }
    const minimum = range.direction === "latest" ? 1 : 0;
    if (!Number.isInteger(range.limit) || range.limit < minimum || range.limit > THREAD_WINDOW_PAGE_LIMIT) {
      throw new Error("Thread window range limit is invalid");
    }
    if (range.direction !== "latest" && !boundaryOk(range.boundary)) {
      throw new Error("Thread window range requires a boundary");
    }
    if (range.until !== undefined && !boundaryOk(range.until)) {
      throw new Error("Thread window range until is invalid");
    }
    rows += threadWindowFetchLimit(range);
  }
  if (rows > THREAD_WINDOW_ROW_CAP) {
    throw new Error("Thread window reads too many rows");
  }
  for (const probe of probes) {
    if (probe.kind !== "before" && probe.kind !== "after" && probe.kind !== "between") {
      throw new Error("Thread window probe is invalid");
    }
    if (!boundaryOk(probe.boundary)) {
      throw new Error("Thread window probe requires a boundary");
    }
    if (probe.kind === "between" && !boundaryOk(probe.until)) {
      throw new Error("Thread window between probe requires an end");
    }
  }
}

function boundaryOk(value: ThreadWindowBoundary | undefined): value is ThreadWindowBoundary {
  return Boolean(value && value.occurred_at.trim() && value.event_id.trim());
}
