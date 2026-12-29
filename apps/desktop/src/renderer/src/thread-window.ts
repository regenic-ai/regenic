import { reuseKeyedList, type KeyedReuse } from "./keyed-list.ts";
import type { InboxViewItem } from "./types";

export const THREAD_OVERSCAN = 10;
export const THREAD_STICK_PX = 96;
export const THREAD_LOAD_OLDER_PX = 12;
export const THREAD_LOAD_OLDER_REARM_PX = 80;
export const THREAD_PAGE_SIZE = 50;
export const THREAD_OPEN_PAGE_SIZE = 20;
export const LIST_HEADS_PAGE_SIZE = 40;
export const LIST_LOAD_MORE_PX = 80;
export const LIST_LOAD_MORE_REARM_PX = 160;
export const TRAY_HEADS_PAGE_SIZE = 8;

export type InboxReuse = KeyedReuse<InboxViewItem>;

export function itemRevision(item: InboxViewItem): string {
  const body = item.event.content_hash ? "" : (item.body_text ?? "");
  return `${item.event.id}\t${item.event.content_hash ?? ""}\t${item.event.occurred_at}\t${
    item.title ?? ""
  }\t${item.pinned ? "1" : "0"}\t${item.hidden ? "1" : "0"}\t${item.pref_updated_at ?? ""}\t${item.actor_label ?? ""}\t${
    item.conversation_label ?? ""
  }\t${item.channel_label ?? ""}\t${item.list_title ?? ""}\t${body}\t${attachmentPreviewRevision(item.attachments)}\t${
    item.unread ? "1" : "0"
  }\t${item.can_receipt ? "1" : "0"}\t${item.receipt?.state ?? ""}\t${(
    item.prompts ?? []
  ).map((prompt) => JSON.stringify([prompt.prompt_run_id, prompt.prompt_id])).join(",")}\t${
    item.forwarded_from?.thread_id ?? ""
  }\t${item.forwarded_to?.thread_id ?? ""}\t${workRevision(item)}`;
}

export function inboxRevision(items: InboxViewItem[]): string {
  let revision = String(items.length);
  for (const item of items) {
    revision += `\n${itemRevision(item)}`;
  }
  return revision;
}

export function reuseInboxItems(
  previous: InboxViewItem[],
  next: InboxViewItem[],
): InboxViewItem[] {
  return reuseInboxList(previous, next).items;
}

export function mergeInboxDelta(
  previous: InboxViewItem[],
  delta: InboxViewItem[],
): InboxViewItem[] {
  if (delta.length === 0) {
    return previous;
  }
  if (previous.length === 0) {
    return delta;
  }
  const replacements = new Map(delta.map((item) => [item.event.id, item]));
  const updated = previous.map((item) => replacements.get(item.event.id) ?? item);
  const seen = new Set(previous.map((item) => item.event.id));
  const oldest = previous[0];
  const appended = delta.filter((item) => {
    if (seen.has(item.event.id)) {
      return false;
    }
    return !isBeforeEvent(item.event, oldest.event.occurred_at, oldest.event.id);
  });
  return preserveMessageReceipts(
    previous,
    appended.length === 0 ? updated : [...updated, ...appended],
  );
}

export function mergeRecentInbox(
  previous: InboxViewItem[],
  recent: InboxViewItem[],
): InboxViewItem[] {
  if (recent.length === 0) {
    return previous;
  }
  if (previous.length === 0) {
    return recent;
  }
  const oldestRecent = recent[0];
  const recentIds = new Set(recent.map((item) => item.event.id));
  const older = previous.filter(
    (item) =>
      !recentIds.has(item.event.id) &&
      isBeforeEvent(
        item.event,
        oldestRecent.event.occurred_at,
        oldestRecent.event.id,
      ),
  );
  const reusedRecent = reuseInboxItems(
    previous.filter((item) => recentIds.has(item.event.id)),
    recent,
  );
  return preserveMessageReceipts(
    previous,
    older.length === 0 ? reusedRecent : [...older, ...reusedRecent],
  );
}

export function preserveMessageReceipts(
  previous: InboxViewItem[],
  next: InboxViewItem[],
): InboxViewItem[] {
  if (previous.length === 0 || next.length === 0) {
    return next;
  }
  const prior = new Map(previous.map((item) => [item.event.id, item]));
  let changed = false;
  const merged = next.map((item) => {
    const old = prior.get(item.event.id);
    if (!old) {
      return item;
    }
    const keepRead = old.receipt?.state === "read" && item.receipt?.state !== "read";
    const keepCan = old.can_receipt === true && item.can_receipt !== true;
    if (!keepRead && !keepCan) {
      return item;
    }
    changed = true;
    return {
      ...item,
      can_receipt: keepCan ? true : item.can_receipt,
      receipt: keepRead ? old.receipt : item.receipt,
    };
  });
  return changed ? merged : next;
}

export function mergeOlderInbox(
  previous: InboxViewItem[],
  older: InboxViewItem[],
): InboxViewItem[] {
  if (older.length === 0) {
    return previous;
  }
  if (previous.length === 0) {
    return older;
  }
  const seen = new Set(previous.map((item) => item.event.id));
  const prepend = older.filter((item) => !seen.has(item.event.id));
  return prepend.length === 0 ? previous : [...prepend, ...previous];
}

/** Inbox `before` cursor that still includes the event at this timestamp. */
export function inboxPageAroundEvent(occurredAt: string): { before: string; before_id: string } {
  return { before: occurredAt, before_id: "\uffff" };
}

export function olderInboxCursor(
  items: InboxViewItem[],
): { before: string; before_id: string; before_external_id?: string } | null {
  const first = items[0];
  if (!first) {
    return null;
  }
  const externalId = first.event.external_id?.trim();
  return {
    before: first.event.occurred_at,
    before_id: first.event.id,
    ...(externalId ? { before_external_id: externalId } : {}),
  };
}

export function olderHeadsCursor(
  items: InboxViewItem[],
): { before: string; before_id: string } | null {
  const oldest = oldestHead(items, false) ?? oldestHead(items, true);
  if (!oldest) {
    return null;
  }
  return {
    before: oldest.event.occurred_at,
    before_id: oldest.event.id,
  };
}

function oldestHead(
  items: InboxViewItem[],
  allowPinned: boolean,
): InboxViewItem | undefined {
  let oldest: InboxViewItem | undefined;
  for (const item of items) {
    if (!allowPinned && item.pinned) {
      continue;
    }
    if (
      !oldest ||
      isBeforeEvent(
        item.event,
        oldest.event.occurred_at,
        oldest.event.id,
      )
    ) {
      oldest = item;
    }
  }
  return oldest;
}

export function appendHeadPages(
  previous: InboxViewItem[],
  older: InboxViewItem[],
): InboxViewItem[] {
  if (older.length === 0) {
    return previous;
  }
  if (previous.length === 0) {
    return older;
  }
  const have = new Set(previous.map((item) => item.thread_id));
  const added = older.filter((item) => !have.has(item.thread_id));
  return added.length === 0 ? previous : [...previous, ...added];
}

export function unpinnedHeadCount(items: InboxViewItem[]): number {
  let count = 0;
  for (const item of items) {
    if (!item.pinned) {
      count += 1;
    }
  }
  return count;
}

export function hasOlderPage(
  pageLength: number,
  limit = THREAD_PAGE_SIZE,
): boolean {
  return pageLength >= limit;
}

/** Messages already stored locally should appear before a short page asks the source. */
export function shouldPaintLocalOlder(
  pageLength: number,
  limit = THREAD_PAGE_SIZE,
): boolean {
  return pageLength > 0 && pageLength < limit;
}

/**
 * A full local page can keep scrolling.
 * A short page is the end only after the source pull for it has finished.
 */
export function scrollOlderHasMore(input: {
  pageLength: number;
  sourceSettled: boolean;
  /** Source still has older records after this pull. */
  historyPending?: boolean;
  limit?: number;
}): boolean {
  if (hasOlderPage(input.pageLength, input.limit ?? THREAD_PAGE_SIZE)) {
    return true;
  }
  if (!input.sourceSettled) {
    return true;
  }
  return input.historyPending === true;
}

function isBeforeEvent(
  event: { occurred_at: string; id: string },
  before: string,
  beforeId: string,
): boolean {
  if (event.occurred_at < before) {
    return true;
  }
  return event.occurred_at === before && event.id < beforeId;
}

export function shouldFetchInboxDelta(input: {
  loaded: boolean;
  loadedCount: number;
  hasCursor: boolean;
}): boolean {
  return input.loaded && input.hasCursor && input.loadedCount > 1;
}

/** Extra attempts after a timed-out open while the user stays on that thread. */
export const OPEN_TIMEOUT_RETRIES = 2;

export type UnfinishedOpen = {
  aborted: boolean;
  superseded: boolean;
  stillSelected: boolean;
  focusAborted: boolean;
  loaded: boolean;
  /** Failures already spent before this one. */
  attempt: number;
};

/** What to do when an open-thread fetch does not return a page. */
export type UnfinishedOpenAction = "ignore" | "retry" | "fail";

/**
 * Cancelling an open, or losing it to a newer load, is not an empty transcript.
 * A timeout while the user is still looking at the thread retries, then fails
 * visibly. Leaving the thread drops the attempt.
 */
export function unfinishedOpenAction(input: UnfinishedOpen): UnfinishedOpenAction {
  if (input.loaded || input.superseded || !input.stillSelected || input.focusAborted) {
    return "ignore";
  }
  if (input.aborted && input.attempt < OPEN_TIMEOUT_RETRIES) {
    return "retry";
  }
  return "fail";
}

export function inboxCursor(
  items: InboxViewItem[],
): { since: string; since_id: string } | null {
  let since = "";
  let sinceId = "";
  for (const item of items) {
    const at = item.event.ingested_at;
    if (!at) {
      continue;
    }
    if (at > since || (at === since && item.event.id > sinceId)) {
      since = at;
      sinceId = item.event.id;
    }
  }
  return since ? { since, since_id: sinceId } : null;
}

export function reuseInboxList(
  previous: InboxViewItem[],
  next: InboxViewItem[],
): InboxReuse {
  return reuseKeyedList(previous, next, inboxItemKey, sameInboxProps);
}

export function inboxItemKey(item: InboxViewItem): string {
  return item.event.id;
}

export function sameInboxProps(
  previous: InboxViewItem,
  next: InboxViewItem,
): boolean {
  if (previous === next) {
    return true;
  }
  const left = previous.event;
  const right = next.event;
  if (left.id !== right.id || left.content_hash !== right.content_hash) {
    return false;
  }
  if (left.occurred_at !== right.occurred_at) {
    return false;
  }
  if (
    previous.title !== next.title ||
    previous.pinned !== next.pinned ||
    previous.pref_updated_at !== next.pref_updated_at ||
    previous.actor_label !== next.actor_label ||
    previous.conversation_label !== next.conversation_label ||
    previous.channel_label !== next.channel_label ||
    previous.conversation_kind !== next.conversation_kind ||
    previous.unit_kind !== next.unit_kind ||
    previous.unit_kind_label !== next.unit_kind_label ||
    previous.thread_id !== next.thread_id ||
    previous.kind !== next.kind ||
    previous.can_send !== next.can_send ||
    previous.await_reply !== next.await_reply ||
    previous.list_title !== next.list_title ||
    previous.activity !== next.activity ||
    previous.unread !== next.unread ||
    previous.unread_count !== next.unread_count ||
    previous.attention !== next.attention ||
    promptRevision(previous) !== promptRevision(next) ||
    workRevision(previous) !== workRevision(next)
  ) {
    return false;
  }
  if ((previous.attachments?.length ?? 0) !== (next.attachments?.length ?? 0)) {
    return false;
  }
  if (
    attachmentPreviewRevision(previous.attachments) !==
    attachmentPreviewRevision(next.attachments)
  ) {
    return false;
  }
  return Boolean(left.content_hash) || previous.body_text === next.body_text;
}

export function threadHasPendingImagePreviews(items: InboxViewItem[]): boolean {
  for (const item of items) {
    for (const file of item.attachments ?? []) {
      if (
        file.fetch === "failed" ||
        file.fetch === "available" ||
        !file.media_type.startsWith("image/")
      ) {
        continue;
      }
      if (file.data_base64 || file.content_hash || (file.byte_size ?? 0) > 0) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/** Loaded messages still have a file the open thread should download. */
export function threadNeedsAttachmentDrain(items: InboxViewItem[]): boolean {
  for (const item of items) {
    for (const file of item.attachments ?? []) {
      if (file.fetch === "failed") continue;
      if (file.data_base64 || file.content_hash || (file.byte_size ?? 0) > 0) continue;
      return true;
    }
  }
  return false;
}

/** Oldest loaded message. Interactive download stays inside this window. */
export function attachmentDrainBefore(items: InboxViewItem[]): string | undefined {
  let oldest: string | undefined;
  for (const item of items) {
    const at = item.event?.occurred_at;
    if (!at) continue;
    if (!oldest || at < oldest) oldest = at;
  }
  return oldest;
}

/** Keep the newest ingest per source identity so media revise rows replace placeholders. */
export function collapseSourceRevisions(items: InboxViewItem[]): InboxViewItem[] {
  if (items.length < 2) {
    return items;
  }
  const winners = new Map<string, InboxViewItem>();
  const earliest = new Map<string, string>();
  for (const item of items) {
    const key = sourceIdentityKey(item);
    if (!key) {
      continue;
    }
    const current = winners.get(key);
    if (!current || isNewerIngest(item.event, current.event)) {
      winners.set(key, item);
    }
    const seen = earliest.get(key);
    if (!seen || item.event.occurred_at < seen) {
      earliest.set(key, item.event.occurred_at);
    }
  }
  if (winners.size === 0) {
    return items;
  }
  const dropped = new Set<string>();
  for (const item of items) {
    const key = sourceIdentityKey(item);
    if (!key) {
      continue;
    }
    const winner = winners.get(key);
    if (winner && winner.event.id !== item.event.id) {
      dropped.add(item.event.id);
    }
  }
  if (dropped.size === 0) {
    return items;
  }
  return items.flatMap((item) => {
    if (dropped.has(item.event.id)) {
      return [];
    }
    const key = sourceIdentityKey(item);
    const at = key ? earliest.get(key) : undefined;
    if (!at || at === item.event.occurred_at) {
      return [item];
    }
    return [{ ...item, event: { ...item.event, occurred_at: at } }];
  });
}

function attachmentPreviewRevision(
  attachments: InboxViewItem["attachments"],
): string {
  return (attachments ?? [])
    .map(
      (file) =>
        `${file.filename}\t${file.media_type}\t${file.fetch ?? ""}\t${file.data_base64 ? file.data_base64.length : 0}`,
    )
    .join("|");
}

function sourceIdentityKey(item: InboxViewItem): string | undefined {
  if (!item.event.source || !item.event.external_id) {
    return undefined;
  }
  return `${item.event.source}\0${item.event.external_id}`;
}

function isNewerIngest(
  left: { ingested_at: string; id: string },
  right: { ingested_at: string; id: string },
): boolean {
  if (left.ingested_at !== right.ingested_at) {
    return left.ingested_at > right.ingested_at;
  }
  return left.id > right.id;
}

function promptRevision(item: InboxViewItem): string {
  return (item.prompts ?? []).map((prompt) => JSON.stringify([prompt.prompt_run_id, prompt.prompt_id])).join(",");
}

export function workRevision(item: Pick<InboxViewItem, "work">): string {
  const work = item.work;
  if (!work) {
    return "";
  }
  const delivery = work.delivery;
  return [
    work.id,
    work.status,
    String(work.version ?? ""),
    work.run_id ?? "",
    work.acknowledged_run_id ?? "",
    work.has_result ? "1" : "0",
    work.can_write_back === false ? "0" : "1",
    work.updated_at ?? "",
    delivery?.status ?? "",
    delivery?.write_back ?? "",
    String(delivery?.version ?? ""),
    String(delivery?.attempts ?? 0),
    delivery?.last_error ?? "",
  ].join("\t");
}

export function patchInboxWork(
  previous: InboxViewItem[],
  heads: InboxViewItem[],
): InboxViewItem[] {
  if (previous.length === 0 || heads.length === 0) {
    return previous;
  }
  const byId = new Map(heads.map((item) => [item.event.id, item]));
  let changed = false;
  const next = previous.map((item) => {
    const head = byId.get(item.event.id);
    if (!head || workRevision(item) === workRevision(head)) {
      return item;
    }
    changed = true;
    return {
      ...item,
      work: head.work,
      attention: head.attention ?? item.attention,
    };
  });
  return changed ? next : previous;
}

export function prefixOffsets(sizes: number[]): number[] {
  const offsets = new Array<number>(sizes.length + 1);
  offsets[0] = 0;
  for (let index = 0; index < sizes.length; index += 1) {
    offsets[index + 1] = offsets[index] + sizes[index];
  }
  return offsets;
}

export function computeWindow(input: {
  offsets: number[];
  scrollTop: number;
  viewport: number;
  overscan?: number;
}): { start: number; end: number } {
  const count = input.offsets.length - 1;
  if (count <= 0) {
    return { start: 0, end: 0 };
  }
  const overscan = input.overscan ?? THREAD_OVERSCAN;
  const top = Math.max(0, input.scrollTop);
  const bottom = top + Math.max(0, input.viewport);
  const start = Math.max(0, lastIndexAtMost(input.offsets, top) - overscan);
  const end = Math.min(count, firstIndexAtLeast(input.offsets, bottom) + overscan);
  if (end <= start) {
    return { start, end: Math.min(count, start + 1) };
  }
  return { start, end };
}

export function estimateMessageHeight(
  item: InboxViewItem,
  follow: boolean,
): number {
  if (item.kind === "system" && item.thread_facet !== "ticket") {
    return 36;
  }
  const text = item.body_text ?? "";
  const lines = Math.max(
    1,
    text.split(/\r?\n/).reduce((sum, line) => {
      return sum + Math.max(1, Math.ceil(Math.max(line.length, 1) / 72));
    }, 0),
  );
  const body = Math.min(520, 8 + lines * 22);
  const files = (item.attachments ?? []).reduce((sum, file) => {
    return sum + (file.media_type.startsWith("image/") ? 168 : 32);
  }, 0);
  const forwarded =
    (item.forwarded_from ? 22 : 0) + (item.forwarded_to ? 22 : 0);
  return 36 + (follow ? 2 : 20) + body + files + forwarded + (follow ? 10 : 18);
}

export function paddingYFromStyle(style: {
  paddingTop: string;
  paddingBottom: string;
}): number {
  return (
    (Number.parseFloat(style.paddingTop) || 0) +
    (Number.parseFloat(style.paddingBottom) || 0)
  );
}

export function endScrollTop(
  contentHeight: number,
  clientHeight: number,
  paddingY = 0,
): number {
  return Math.max(0, contentHeight + paddingY - clientHeight);
}

export function isStuckToEnd(node: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight <= THREAD_STICK_PX;
}

export function shouldRearmLoadOlder(scrollTop: number): boolean {
  return scrollTop > THREAD_LOAD_OLDER_REARM_PX;
}

export function shouldLoadMoreHeads(input: {
  hasOlder: boolean;
  loadingOlder: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrolledDown: boolean;
  armed: boolean;
}): boolean {
  if (!input.hasOlder || input.loadingOlder) {
    return false;
  }
  if (input.scrollHeight <= input.clientHeight + 1) {
    return true;
  }
  const remaining =
    input.scrollHeight - input.scrollTop - input.clientHeight;
  return (
    input.armed &&
    input.scrolledDown &&
    remaining <= LIST_LOAD_MORE_PX
  );
}

export function shouldRearmLoadMoreHeads(remaining: number): boolean {
  return remaining > LIST_LOAD_MORE_REARM_PX;
}

export function shouldLoadOlder(input: {
  hasOlder: boolean;
  loadingOlder: boolean;
  opening: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrolledUp: boolean;
  armed: boolean;
}): boolean {
  if (!input.hasOlder || input.loadingOlder || input.opening) {
    return false;
  }
  if (input.scrollHeight <= input.clientHeight + 1) {
    return true;
  }
  return (
    input.armed &&
    input.scrolledUp &&
    input.scrollTop <= THREAD_LOAD_OLDER_PX
  );
}

function lastIndexAtMost(offsets: number[], value: number): number {
  let low = 0;
  let high = Math.max(0, offsets.length - 2);
  while (low < high) {
    const mid = Math.ceil((low + high + 1) / 2);
    if (offsets[mid] <= value) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

function firstIndexAtLeast(offsets: number[], value: number): number {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (offsets[mid] >= value) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return low;
}
