import {
  selectWindowedContext,
  THREAD_WINDOW_PAGE_LIMIT,
  THREAD_WINDOW_ROW_CAP,
  type ContextAuthorityRead,
  type ContextAuthorityReader,
  type ContextSelectionReason,
  type ThreadWindowEvent,
  type ThreadWindowRead,
} from "@regenic/domain";

export class ThreadWindowConflict extends Error {
  constructor() {
    super("context_changed");
    this.name = "ThreadWindowConflict";
  }
}

export interface ThreadNeighborhoodSeed {
  event_id: string;
  occurred_at: string;
  content_hash?: string;
  source: string;
  external_id: string;
  parent_external_id?: string;
}

export interface ThreadNeighborhood {
  read_epoch: string;
  events: ContextAuthorityRead["events"];
  indexes: number[];
  reasons: Map<number, ContextSelectionReason>;
  truncated: boolean;
  hasBefore: boolean;
  hasAfter: boolean;
  gaps: Array<{
    after: { occurred_at: string; event_id: string };
    before: { occurred_at: string; event_id: string };
  }>;
}

interface LoadedWindow {
  events: ThreadWindowEvent[];
  extraBefore?: ThreadWindowEvent;
  extraAfter?: ThreadWindowEvent;
}

/**
 * Neighbors, reply targets, and gap flags for one thread.
 * The store only returns bounded ranges. This module decides which of those
 * rows to keep. It never asks for the whole thread.
 */
export async function loadThreadNeighborhood(
  authority: ContextAuthorityReader,
  orgId: string,
  threadId: string,
  seeds: readonly ThreadNeighborhoodSeed[],
  options: { before: number; after: number; replyDepth: number; maxMessages: number },
): Promise<ThreadNeighborhood> {
  const read = threadWindow(authority);
  if (seeds.length === 0) {
    const empty = await read(orgId, threadId, {});
    return {
      read_epoch: empty.read_epoch,
      events: [],
      indexes: [],
      reasons: new Map(),
      truncated: false,
      hasBefore: false,
      hasAfter: false,
      gaps: [],
    };
  }
  const limits = rangeLimits(seeds.length, options.before, options.after);
  const ranges = seeds.flatMap((seed) => {
    const boundary = { occurred_at: seed.occurred_at, event_id: seed.event_id };
    return [
      { direction: "before" as const, boundary, limit: limits.beforeFetch },
      { direction: "after" as const, boundary, limit: limits.afterFetch },
    ];
  });
  const first = await read(orgId, threadId, {
    ranges,
    event_ids: seeds.map((seed) => seed.event_id),
  });
  const byId = new Map(first.events.map((event) => [event.id, event]));
  for (const seed of seeds) {
    const loaded = byId.get(seed.event_id);
    if (!loaded || (seed.content_hash && loaded.content_hash !== seed.content_hash)) {
      throw new ThreadWindowConflict();
    }
  }
  const windows = seeds.map((seed, index) =>
    buildWindow(
      first.ranges[index * 2] ?? [],
      byId.get(seed.event_id)!,
      first.ranges[index * 2 + 1] ?? [],
      limits,
    ));
  const loaded = new Map<string, ThreadWindowEvent>();
  for (const event of first.events) loaded.set(event.id, event);
  for (const window of windows) {
    for (const event of window.events) loaded.set(event.id, event);
  }
  const replies = await loadReplies(
    read, orgId, threadId, first.read_epoch, seeds, loaded, options.replyDepth,
  );
  const selected = selectWindowedContext(
    windows.map((window) => window.events),
    replies.map((reply) => ({ event: reply.event, depth: reply.depth })),
    seeds.map((seed) => seed.event_id),
    options.maxMessages,
  );
  for (const reply of replies) loaded.set(reply.event.id, reply.event);
  const events = [...loaded.values()].sort(compareEvent);
  const keptIds = new Set(selected.ids);
  const indexes = events.flatMap((event, index) => keptIds.has(event.id) ? [index] : []);
  const reasons = new Map<number, ContextSelectionReason>();
  for (const index of indexes) {
    const reason = selected.reasons.get(events[index].id);
    if (reason) reasons.set(index, reason);
  }
  const edges = continuation(events, indexes, windows);
  return {
    read_epoch: first.read_epoch,
    events,
    indexes,
    reasons,
    truncated: selected.truncated
      || limits.beforeLimit < options.before
      || limits.afterLimit < options.after,
    hasBefore: edges.hasBefore,
    hasAfter: edges.hasAfter,
    gaps: edges.gaps,
  };
}

function threadWindow(authority: ContextAuthorityReader) {
  const read = authority.readThreadWindow;
  if (!read) {
    throw new Error("Thread window reads are unavailable");
  }
  return read.bind(authority);
}

function rangeLimits(seedCount: number, before: number, after: number) {
  const slots = Math.max(3, Math.floor(THREAD_WINDOW_ROW_CAP / Math.max(1, seedCount)));
  const neighborRoom = Math.max(0, slots - 3);
  const beforeLimit = Math.min(before, neighborRoom, THREAD_WINDOW_PAGE_LIMIT);
  const afterLimit = Math.min(
    after,
    Math.max(0, neighborRoom - beforeLimit),
    THREAD_WINDOW_PAGE_LIMIT,
  );
  return {
    beforeLimit,
    afterLimit,
    beforeFetch: beforeLimit + 1,
    afterFetch: afterLimit + 1,
  };
}

function buildWindow(
  beforeRows: readonly ThreadWindowEvent[],
  seed: ThreadWindowEvent,
  afterRows: readonly ThreadWindowEvent[],
  limits: { beforeLimit: number; afterLimit: number },
): LoadedWindow {
  const beforeExtra = beforeRows.length > limits.beforeLimit;
  const afterExtra = afterRows.length > limits.afterLimit;
  const before = beforeExtra ? beforeRows.slice(beforeRows.length - limits.beforeLimit) : [...beforeRows];
  const after = afterExtra ? afterRows.slice(0, limits.afterLimit) : [...afterRows];
  return {
    events: [...before, seed, ...after],
    ...(beforeExtra ? { extraBefore: beforeRows[0] } : {}),
    ...(afterExtra ? { extraAfter: afterRows[afterRows.length - 1] } : {}),
  };
}

async function loadReplies(
  read: ContextAuthorityReader["readThreadWindow"],
  orgId: string,
  threadId: string,
  epoch: string,
  seeds: readonly ThreadNeighborhoodSeed[],
  loaded: Map<string, ThreadWindowEvent>,
  replyDepth: number,
): Promise<Array<{ event: ThreadWindowEvent; depth: number }>> {
  if (!read || replyDepth < 1) return [];
  const byIdentity = new Map<string, ThreadWindowEvent>();
  for (const event of loaded.values()) {
    byIdentity.set(identityKey(event.source, event.external_id), event);
  }
  let pending = seeds.flatMap((seed) =>
    seed.parent_external_id
      ? [{ source: seed.source, external_id: seed.parent_external_id, depth: 1 }]
      : []);
  const replies: Array<{ event: ThreadWindowEvent; depth: number }> = [];
  const seen = new Set<string>();
  for (let level = 0; level < replyDepth && pending.length > 0; level += 1) {
    const missing = pending.filter((item) =>
      !byIdentity.has(identityKey(item.source, item.external_id)));
    if (missing.length > 0) {
      const fetched = await read(orgId, threadId, {
        identities: missing.slice(0, 40).map((item) => ({
          source: item.source,
          external_id: item.external_id,
        })),
      });
      if (fetched.read_epoch !== epoch) throw new ThreadWindowConflict();
      for (const event of fetched.events) {
        byIdentity.set(identityKey(event.source, event.external_id), event);
        loaded.set(event.id, event);
      }
    }
    const next: typeof pending = [];
    for (const item of pending) {
      const event = byIdentity.get(identityKey(item.source, item.external_id));
      if (!event || seen.has(event.id)) continue;
      seen.add(event.id);
      replies.push({ event, depth: item.depth });
      const parent = parentExternalId(event);
      if (parent && item.depth < replyDepth) {
        next.push({ source: event.source, external_id: parent, depth: item.depth + 1 });
      }
    }
    pending = next;
  }
  return replies;
}

function continuation(
  events: readonly ThreadWindowEvent[],
  indexes: readonly number[],
  windows: readonly LoadedWindow[],
) {
  const loadedIds = new Set(events.map((event) => event.id));
  const adjacent = new Set<string>();
  const windowOf = new Map<string, LoadedWindow>();
  for (const window of windows) {
    for (let index = 0; index < window.events.length; index += 1) {
      const event = window.events[index];
      windowOf.set(event.id, window);
      const next = window.events[index + 1];
      if (next) adjacent.add(`${event.id}\u0000${next.id}`);
    }
    const first = window.events[0];
    const last = window.events[window.events.length - 1];
    if (window.extraBefore && first && loadedIds.has(window.extraBefore.id)) {
      adjacent.add(`${window.extraBefore.id}\u0000${first.id}`);
    }
    if (window.extraAfter && last && loadedIds.has(window.extraAfter.id)) {
      adjacent.add(`${last.id}\u0000${window.extraAfter.id}`);
    }
  }
  const point = (event: ThreadWindowEvent) => ({
    occurred_at: event.occurred_at,
    event_id: event.id,
  });
  const hasOutside = (window: LoadedWindow | undefined, edge: "before" | "after") => {
    const extra = edge === "before" ? window?.extraBefore : window?.extraAfter;
    return Boolean(extra && !loadedIds.has(extra.id));
  };
  const first = indexes[0];
  const last = indexes[indexes.length - 1];
  const gaps = [];
  for (let index = 1; index < indexes.length; index += 1) {
    const left = events[indexes[index - 1]];
    const right = events[indexes[index]];
    const between = events.some((event) =>
      eventKey(event) > eventKey(left) && eventKey(event) < eventKey(right));
    const hole = !adjacent.has(`${left.id}\u0000${right.id}`)
      && (hasOutside(windowOf.get(left.id), "after") || hasOutside(windowOf.get(right.id), "before"));
    if (between || hole) {
      gaps.push({ after: point(left), before: point(right) });
    }
  }
  return {
    hasBefore: first !== undefined && (
      events.slice(0, first).length > 0
      || hasOutside(windowOf.get(events[first].id), "before")
      || !windowOf.has(events[first].id)
    ),
    hasAfter: last !== undefined && (
      events.slice(last + 1).length > 0 || hasOutside(windowOf.get(events[last].id), "after")
    ),
    gaps,
  };
}

function identityKey(source: string, externalId: string): string {
  return `${source}\u0000${externalId}`;
}

function parentExternalId(event: ThreadWindowEvent): string | undefined {
  const value = event.attrs?.parent_external_id;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function eventKey(event: { occurred_at: string; id: string }): string {
  return `${event.occurred_at}\u0000${event.id}`;
}

function compareEvent(left: ThreadWindowEvent, right: ThreadWindowEvent): number {
  const leftKey = eventKey(left);
  const rightKey = eventKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

export async function readLatestThreadMessage(
  authority: ContextAuthorityReader,
  orgId: string,
  threadId: string,
): Promise<ThreadWindowRead> {
  return threadWindow(authority)(orgId, threadId, {
    ranges: [{ direction: "latest", limit: 1 }],
  });
}
