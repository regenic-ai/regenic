import {
  INBOX_PAGE_MAX,
  isBeforeEvent,
  normalizeInboxLimit,
  oldestInboxCursor,
  type InboxItem,
  type InboxQuery,
} from "@regenic/domain";

export interface InboxSweepWalk {
  /** True when the last page was short, so every row was visited. */
  complete: boolean;
  /** True when a full page repeated its oldest cursor. The walk stopped. */
  stuck: boolean;
}

/**
 * Read a heads sweep one page at a time.
 * `listInbox` returns a limited page oldest-first. The next page starts at
 * the oldest row, not the last row.
 */
export async function forEachInboxSweepPage(
  list: (query: InboxQuery) => Promise<InboxItem[]>,
  query: Omit<InboxQuery, "before" | "before_id" | "limit" | "heads" | "sweep">,
  visit: (page: InboxItem[]) => void | boolean | Promise<void | boolean>,
  options?: { pageSize?: number },
): Promise<InboxSweepWalk> {
  const pageSize = normalizeInboxLimit(options?.pageSize) ?? INBOX_PAGE_MAX;
  let before: string | undefined;
  let beforeId: string | undefined;
  while (true) {
    const page = await list({
      ...query,
      heads: true,
      sweep: true,
      limit: pageSize,
      ...(before ? { before, before_id: beforeId } : {}),
    });
    const stop = await visit(page);
    if (page.length < pageSize) {
      return { complete: true, stuck: false };
    }
    if (stop === true) {
      return { complete: false, stuck: false };
    }
    const cursor = oldestInboxCursor(page);
    if (
      !cursor ||
      (before !== undefined &&
        !isBeforeEvent(
          { occurred_at: cursor.before, id: cursor.before_id },
          before,
          beforeId ?? "",
        ))
    ) {
      return { complete: false, stuck: true };
    }
    before = cursor.before;
    beforeId = cursor.before_id;
  }
}
