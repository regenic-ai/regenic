import type { EventListQuery, EventRecord } from "./ingestion";

/** One listEvents call. The worker returns after this page and can serve another reader. */
export const EVENT_READ_PAGE = 500;

export async function readAllEvents(
  authority: {
    listEvents(orgId: string, query?: EventListQuery): Promise<EventRecord[]>;
  },
  orgId: string,
  query: Omit<EventListQuery, "limit" | "after_id"> = {},
): Promise<EventRecord[]> {
  const events: EventRecord[] = [];
  let afterId: string | undefined;
  for (;;) {
    const page = await authority.listEvents(orgId, {
      ...query,
      limit: EVENT_READ_PAGE,
      ...(afterId ? { after_id: afterId } : {}),
    });
    events.push(...page);
    if (page.length < EVENT_READ_PAGE) return events;
    const last = page[page.length - 1];
    if (!last || last.id === afterId) return events;
    afterId = last.id;
  }
}
