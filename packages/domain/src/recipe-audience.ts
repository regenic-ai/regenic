/**
 * Whether a conversation stays in a rule's audience after its subject matches.
 * A scheduled sweep keeps a task that is still in scope. Finishing a run,
 * setting the card aside, or cancelling a run does not close it. Hiding it,
 * the source removing it, or stopping follow on this rule does.
 * A saved thread is not decided here.
 *
 * This file has no imports so the desktop renderer can load it directly.
 */
export function recipeCoversConversation(input: {
  trigger: "push" | "pull" | "manual" | "attribute_change";
  /** Result of the kernel match for this conversation. False when there is no subject. */
  matched: boolean;
  /** This rule was told to stop following the conversation. */
  dismissed?: boolean;
  /** User hid the conversation, or the source removed it. */
  closed?: boolean;
}): boolean {
  if (!input.matched) {
    return false;
  }
  if (input.trigger !== "pull") {
    return true;
  }
  if (input.closed || input.dismissed) {
    return false;
  }
  return true;
}

/**
 * Which rules still have an open run on this conversation.
 * Putting a card aside, or cancelling a run, does not close the audience.
 * An intake card with no rule does not count as this rule running.
 */
export function recipeSweepPolicy(
  jobs: readonly { status?: string; recipe_id?: string }[],
): { active_recipe_ids: string[] } {
  const active = new Set<string>();
  for (const job of jobs) {
    const recipeId = job.recipe_id?.trim();
    if (recipeId && recipeSweepWaits(job.status)) {
      active.add(recipeId);
    }
  }
  return { active_recipe_ids: [...active] };
}

/** This period should not open a second run. The task stays in the audience. */
export function recipeSweepWaits(workStatus?: string): boolean {
  return (
    workStatus === "open" ||
    workStatus === "running" ||
    workStatus === "waiting_human"
  );
}

export interface TaskStampSource {
  direction?: string;
  type?: string;
  unit_kind?: string;
  conversation_label?: string;
  occurred_at?: string;
}

/** Task type and name remembered from inbound mail. A later outbound does not wipe them. */
export function rememberedTaskStamp(rows: readonly TaskStampSource[]): {
  unit_kind?: string;
  type?: string;
  conversation_label?: string;
} {
  const ordered = [...rows].sort((left, right) => {
    const leftAt = left.occurred_at ?? "";
    const rightAt = right.occurred_at ?? "";
    if (leftAt === rightAt) {
      return 0;
    }
    return leftAt < rightAt ? -1 : 1;
  });
  const inbound = ordered.filter((row) => row.direction === "inbound");
  const unit_kind = latestStamp(inbound, "unit_kind") ?? latestStamp(ordered, "unit_kind");
  const type =
    latestStamp(inbound.filter((row) => row.type === "task"), "type") ??
    latestStamp(ordered.filter((row) => row.type === "task"), "type") ??
    latestStamp(inbound, "type") ??
    latestStamp(ordered, "type");
  const conversation_label =
    latestStamp(inbound, "conversation_label") ?? latestStamp(ordered, "conversation_label");
  return {
    ...(unit_kind ? { unit_kind } : {}),
    ...(type ? { type } : {}),
    ...(conversation_label ? { conversation_label } : {}),
  };
}

function latestStamp(
  rows: readonly TaskStampSource[],
  key: "unit_kind" | "type" | "conversation_label",
): string | undefined {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const value = rows[index]?.[key]?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}
