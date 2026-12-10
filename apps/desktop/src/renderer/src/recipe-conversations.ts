import { groupInboxThreads, opaqueConversationLabel, type InboxThread } from "./inbox.ts";
import { threadTitle } from "./message-view.ts";
import type { InboxHeadsPage } from "./api";
import type { InboxViewItem, RecipeConversationOption } from "./types";

export function recipeConversationOptions(threads: InboxThread[]): RecipeConversationOption[] {
  return threads.map((thread) => ({
    id: thread.id,
    label: threadTitle(thread),
    source: thread.source || thread.channel,
    ...(thread.channel_label?.trim() ? { channel_label: thread.channel_label.trim() } : {}),
    can_send: thread.can_send,
    record_class: thread.record_class,
    thread_facet: thread.thread_facet,
    unit_kind: thread.unit_kind ?? undefined,
    has_work: Boolean(thread.work),
    work_status: thread.work?.status,
    ...sweepAudience(thread),
    body_text: thread.messages[thread.messages.length - 1]?.body_text,
    conversation_name: conversationMatchName(thread),
  }));
}

function sweepAudience(thread: InboxThread): Pick<
  RecipeConversationOption,
  "sweep_active_recipe_ids"
> {
  const head = thread.messages[thread.messages.length - 1];
  if (!head?.sweep_active_recipe_ids) {
    return {};
  }
  return { sweep_active_recipe_ids: head.sweep_active_recipe_ids };
}

/** The name a recipe filter sees. Display fallbacks, such as a message excerpt, are not names. */
function conversationMatchName(thread: InboxThread): string | undefined {
  const custom = thread.title?.replace(/\s+/g, " ").trim();
  if (custom) {
    return custom;
  }
  const label = thread.conversation_label?.replace(/\s+/g, " ").trim();
  if (!label || label === thread.label) {
    return undefined;
  }
  return label;
}

/** A directory row that only has an id must not erase a name the inbox already has. */
export function mergeRecipeConversationOptions(
  current: readonly RecipeConversationOption[],
  next: readonly RecipeConversationOption[],
): RecipeConversationOption[] {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of next) {
    const previous = byId.get(item.id);
    const channelLabel = item.channel_label?.trim() || previous?.channel_label;
    const withChannel = channelLabel ? { ...item, channel_label: channelLabel } : item;
    if (
      previous &&
      opaqueConversationLabel(withChannel.label, withChannel.id) &&
      !opaqueConversationLabel(previous.label, previous.id)
    ) {
      byId.set(withChannel.id, {
        ...withChannel,
        label: previous.label,
        ...(previous.conversation_name
          ? { conversation_name: previous.conversation_name }
          : {}),
      });
      continue;
    }
    byId.set(withChannel.id, withChannel);
  }
  return [...byId.values()];
}

/** Inbox heads are paginated separately for shown and hidden conversations. */
export async function loadRecipeConversations(
  fetchPage: (
    query: { list: "shown" | "hidden"; limit: number; before?: string; before_id?: string },
    init: { signal: AbortSignal },
  ) => Promise<InboxHeadsPage>,
  signal: AbortSignal,
): Promise<RecipeConversationOption[]> {
  const lists = await Promise.all(
    (["shown", "hidden"] as const).map(async (list) => {
      const items: InboxViewItem[] = [];
      let cursor: InboxHeadsPage["next_before"] = null;
      const seen = new Set<string>();
      do {
        signal.throwIfAborted();
        const page = await fetchPage({ list, limit: 200, ...cursor }, { signal });
        signal.throwIfAborted();
        items.push(...page.pinned, ...page.live, ...(page.active_work ?? []));
        if (!page.has_older) break;
        const next = page.next_before;
        if (!next || seen.has(JSON.stringify(next))) {
          throw new Error("Conversation pagination did not advance");
        }
        seen.add(JSON.stringify(next));
        cursor = next;
      } while (cursor);
      return items;
    }),
  );
  signal.throwIfAborted();
  return recipeConversationOptions(groupInboxThreads(lists.flat()));
}
