import {
  conversationId,
  rememberedTaskStamp,
  type AuthorityStore,
  type BlobStore,
  type TaskStampSource,
} from "@regenic/domain";
import { resolveInboxBodies } from "./inbox-body";

/** Inbound task type for these conversations. Missing faces do not erase it. */
export async function loadRememberedTaskStamps(
  authority: AuthorityStore,
  blobs: BlobStore,
  orgId: string,
  threadIds: readonly string[],
): Promise<Map<string, ReturnType<typeof rememberedTaskStamp>>> {
  const ids = [...new Set(threadIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  const stamps = new Map<string, ReturnType<typeof rememberedTaskStamp>>();
  if (ids.length === 0) {
    return stamps;
  }
  const items = await authority.listInbox(orgId, { siblings: true, thread_ids: ids });
  const bodies = await resolveInboxBodies(
    authority,
    blobs,
    items.map((item) => item.event.content_hash),
    "meta",
  );
  const grouped = new Map<string, TaskStampSource[]>();
  for (const item of items) {
    const threadId = item.event.thread_id?.trim()
      || conversationId(item.event.source, item.event.external_id, item.event.id);
    const surface = item.event.content_hash
      ? bodies.get(item.event.content_hash)?.surface
      : undefined;
    const row: TaskStampSource = {
      direction: surface?.direction,
      type: surface?.type,
      unit_kind: surface?.unit_kind,
      conversation_label: surface?.conversation_label,
      occurred_at: item.event.occurred_at,
    };
    const list = grouped.get(threadId);
    if (list) {
      list.push(row);
    } else {
      grouped.set(threadId, [row]);
    }
  }
  for (const [threadId, rows] of grouped) {
    stamps.set(threadId, rememberedTaskStamp(rows));
  }
  return stamps;
}
