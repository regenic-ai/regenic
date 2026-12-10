import { recipeCoversConversation } from "../../../../../packages/domain/src/recipe-audience.ts";
import type {
  RecipeConversationOption,
  RecipeMatch,
  RecipeView,
  RecordClass,
  ThreadFacet,
} from "./types";

/** Keep weights aligned with @regenic/domain recipe-match. */
const WEIGHTS = {
  thread_id: 16,
  unit_kind: 8,
  source: 4,
  record_class: 2,
  thread_facet: 1,
  conversation_name: 1,
  conversation_attributes: 1,
} as const;

export function visibleScopeMatch(match: RecipeMatch): RecipeMatch {
  const filters = {
    ...(match.text_contains ? { text_contains: match.text_contains } : {}),
    ...(match.text_excludes ? { text_excludes: match.text_excludes } : {}),
    ...(match.attribute_filter ? { attribute_filter: match.attribute_filter } : {}),
  };
  if (match.thread_id?.trim()) return { thread_id: match.thread_id.trim(), ...filters };
  if (match.source?.trim()) {
    return {
      source: match.source.trim(),
      ...(match.unit_kind?.trim() ? { unit_kind: match.unit_kind.trim() } : {}),
      ...filters,
      ...(match.title_contains ? { title_contains: match.title_contains } : {}),
      ...(match.title_excludes ? { title_excludes: match.title_excludes } : {}),
    };
  }
  return {
    ...(match.record_class === "task" ? { record_class: "task" as const } : {}),
    ...(match.unit_kind?.trim() ? { unit_kind: match.unit_kind.trim() } : {}),
    ...filters,
  };
}

export interface RecipePreviewSubject {
  record_class: RecordClass;
  thread_facet: ThreadFacet;
  source: string;
  thread_id: string;
  unit_kind?: string;
  body_text?: string;
  title?: string;
}

export interface RecipeMatchPreview {
  ready: boolean;
  count: number;
  samples: string[];
  sample_ids: string[];
  /** Pull only: still running this period, so the next open waits. */
  busy?: number;
  /** Pull only: this rule was told to stop following them. */
  stopped?: number;
  preempted_by?: string;
}

export function recipeSpecificity(match: RecipeMatch): number {
  const visible = visibleScopeMatch(match);
  let score = 0;
  if (visible.thread_id) score += WEIGHTS.thread_id;
  if (visible.unit_kind) score += WEIGHTS.unit_kind;
  if (visible.source) score += WEIGHTS.source;
  if (visible.record_class) score += WEIGHTS.record_class;
  if (visible.thread_facet) score += WEIGHTS.thread_facet;
  if (visible.title_contains || visible.title_excludes) score += WEIGHTS.conversation_name;
  if (visible.attribute_filter) score += WEIGHTS.conversation_attributes;
  return score;
}

export function recipeMatches(
  match: RecipeMatch,
  subject: RecipePreviewSubject,
  triggerKind: TriggerKind = "push",
): boolean {
  match = visibleScopeMatch(match);
  if (recipeSpecificity(match) === 0) {
    return false;
  }
  if (match.thread_id && match.thread_id !== subject.thread_id) {
    return false;
  }
  if (match.unit_kind && match.unit_kind !== subject.unit_kind) {
    return false;
  }
  if (match.source && match.source !== subject.source) {
    return false;
  }
  if (match.record_class && match.record_class !== subject.record_class) {
    return false;
  }
  if (match.thread_facet && match.thread_facet !== subject.thread_facet) {
    return false;
  }
  if (triggerKind === "push" && !recipeTextMatches(match, subject.body_text)) {
    return false;
  }
  return recipeTitleMatches(match, subject.title);
}

function literalSubstringMatches(
  contains: string | undefined,
  excludes: string | undefined,
  text: string | undefined,
): boolean {
  if (!contains && !excludes) {
    return true;
  }
  if (text === undefined) {
    return false;
  }
  const folded = text.toLowerCase();
  return (
    (!contains || folded.includes(contains.toLowerCase())) &&
    (!excludes || !folded.includes(excludes.toLowerCase()))
  );
}

/** Mirrors the kernel's literal, case-insensitive body filter for previews and local tests. */
export function recipeTextMatches(match: RecipeMatch, text: string | undefined): boolean {
  return literalSubstringMatches(match.text_contains, match.text_excludes, text);
}

/** Mirrors the kernel's conversation-title filter. */
export function recipeTitleMatches(match: RecipeMatch, title: string | undefined): boolean {
  return literalSubstringMatches(match.title_contains, match.title_excludes, title);
}

function substringFiltersConflict(
  leftContains: string | undefined,
  leftExcludes: string | undefined,
  rightContains: string | undefined,
  rightExcludes: string | undefined,
): boolean {
  return Boolean(
    (leftContains &&
      rightExcludes &&
      leftContains.toLowerCase().includes(rightExcludes.toLowerCase())) ||
      (rightContains &&
        leftExcludes &&
        rightContains.toLowerCase().includes(leftExcludes.toLowerCase())),
  );
}

export function subjectFromConversation(
  conversation: RecipeConversationOption,
): RecipePreviewSubject | null {
  const thread_id = conversation.id.trim();
  const source = (conversation.source ?? "").trim();
  if (!thread_id || !source) {
    return null;
  }
  const record_class =
    conversation.record_class ??
    (conversation.has_work ? "task" : "utterance");
  const thread_facet =
    conversation.thread_facet ??
    (record_class === "task" ? "ticket" : "chat");
  return {
    record_class,
    thread_facet,
    source,
    thread_id,
    body_text: conversation.body_text,
    title: conversation.conversation_name?.replace(/\s+/g, " ").trim() || undefined,
    ...(conversation.unit_kind?.trim()
      ? { unit_kind: conversation.unit_kind.trim() }
      : {}),
  };
}

type TriggerKind = "push" | "pull" | "manual" | "attribute_change";

function triggerKindOf(recipe: { trigger?: { kind?: TriggerKind } | null }): TriggerKind {
  return recipe.trigger?.kind ?? "push";
}

/**
 * Mirrors @regenic/domain recipeAllowsBind: only push/manual rules compete for a
 * chat. Scheduled rules run on their own clock. Column-change rules each run
 * once for the same change and never preempt one another.
 */
export function competesForChat(kind: TriggerKind): boolean {
  return kind === "push" || kind === "manual";
}

/** Same order as selectRecipeForSubject: specificity, then push before manual, then id. */
export function recipeOutranks(
  left: { id: string; match: RecipeMatch; trigger?: { kind?: TriggerKind } | null },
  right: { id: string; match: RecipeMatch; trigger?: { kind?: TriggerKind } | null },
): boolean {
  const bySpec = recipeSpecificity(left.match) - recipeSpecificity(right.match);
  if (bySpec !== 0) {
    return bySpec > 0;
  }
  const leftPush = triggerKindOf(left) === "push" ? 1 : 0;
  const rightPush = triggerKindOf(right) === "push" ? 1 : 0;
  if (leftPush !== rightPush) {
    return leftPush > rightPush;
  }
  return left.id < right.id;
}

export function recipesCanShareSubject(
  left: RecipeMatch,
  right: RecipeMatch,
  leftKind: TriggerKind = "push",
  rightKind: TriggerKind = "push",
): boolean {
  left = visibleScopeMatch(left);
  right = visibleScopeMatch(right);
  if (
    leftKind === "push" &&
    rightKind === "push" &&
    substringFiltersConflict(
      left.text_contains,
      left.text_excludes,
      right.text_contains,
      right.text_excludes,
    )
  ) {
    return false;
  }
  if (
    substringFiltersConflict(
      left.title_contains,
      left.title_excludes,
      right.title_contains,
      right.title_excludes,
    )
  ) {
    return false;
  }
  if (left.thread_id && right.thread_id && left.thread_id !== right.thread_id) {
    return false;
  }
  if (left.unit_kind && right.unit_kind && left.unit_kind !== right.unit_kind) {
    return false;
  }
  if (left.source && right.source && left.source !== right.source) {
    return false;
  }
  if (
    left.record_class &&
    right.record_class &&
    left.record_class !== right.record_class
  ) {
    return false;
  }
  if (
    left.thread_facet &&
    right.thread_facet &&
    left.thread_facet !== right.thread_facet
  ) {
    return false;
  }
  return true;
}

export function previewRecipeMatch(input: {
  match: RecipeMatch;
  draftId?: string;
  triggerKind?: TriggerKind;
  conversations: RecipeConversationOption[];
  recipes: RecipeView[];
  sampleLimit?: number;
}): RecipeMatchPreview {
  // Attribute values remain server-side; the API preview replaces this local
  // fallback once a typed column condition is present.
  if (input.match.attribute_filter) {
    return { ready: false, count: 0, samples: [], sample_ids: [] };
  }
  const sampleLimit = input.sampleLimit ?? 3;
  const triggerKind = input.triggerKind ?? "push";
  const hits = matchingConversations(
    input.match,
    input.conversations,
    triggerKind,
  );
  if (!hits) {
    return { ready: false, count: 0, samples: [], sample_ids: [] };
  }
  const waits = (item: RecipeConversationOption) =>
    triggerKind === "pull" && sweepWaitsForRecipe(item, input.draftId);
  const busy = hits.filter(waits).length;
  const readyHits = triggerKind === "pull" ? hits.filter((item) => !waits(item)) : hits;
  const stopped = triggerKind === "pull"
    ? input.conversations.filter((conversation) => {
        if (conversation.sweep_stopped !== true) {
          return false;
        }
        const subject = subjectFromConversation(conversation);
        return subject !== null && recipeMatches(input.match, subject, triggerKind);
      }).length
    : 0;

  const draftFace = {
    id: input.draftId ?? "~draft",
    match: input.match,
    trigger: { kind: triggerKind },
  };
  const preempted = competesForChat(triggerKind)
    ? input.recipes.find(
        (other) =>
          other.id !== input.draftId &&
          other.enabled &&
          competesForChat(triggerKindOf(other)) &&
          recipesCanShareSubject(input.match, other.match, triggerKind, triggerKindOf(other)) &&
          recipeOutranks(other, draftFace),
      )
    : undefined;

  const limited = readyHits.slice(0, sampleLimit);
  return {
    ready: true,
    count: readyHits.length,
    samples: limited.map((item) => item.label),
    sample_ids: limited.map((item) => item.id),
    ...(busy > 0 ? { busy } : {}),
    ...(stopped > 0 ? { stopped } : {}),
    ...(preempted ? { preempted_by: preempted.name } : {}),
  };
}

/** This rule was told to stop following the conversation. Setting a card aside does not. */
function conversationDismissed(conversation: RecipeConversationOption): boolean {
  return conversation.sweep_stopped === true;
}

/** This rule's own open run. An intake card with no rule does not wait. */
function sweepWaitsForRecipe(
  conversation: RecipeConversationOption,
  recipeId?: string,
): boolean {
  const id = recipeId?.trim();
  if (!id) {
    return false;
  }
  return (conversation.sweep_active_recipe_ids ?? []).includes(id);
}

/**
 * Chats the try control may offer.
 * A column condition is decided by the kernel preview. Until that answer
 * arrives, the control stays empty so a chat the columns reject is not offered.
 * An incomplete id list falls back to the structural matches; the trial still
 * checks the columns.
 */
export function trySampleConversations(input: {
  match: RecipeMatch;
  conversations: RecipeConversationOption[];
  triggerKind?: TriggerKind;
  boundLabel?: string;
  /** `null` while the kernel has not answered. `"open"` when the id list is incomplete. */
  columnMatch?: null | "open" | { ids: readonly string[] };
}): RecipeConversationOption[] {
  const bound = input.match.thread_id?.trim();
  if (bound) {
    const known = input.conversations.find((item) => item.id === bound);
    if (known) {
      return [{ ...known, label: input.boundLabel?.trim() || known.label }];
    }
    return [{ id: bound, label: input.boundLabel?.trim() || bound }];
  }
  const local = matchingConversations(
    input.match,
    input.conversations,
    input.triggerKind,
  ) ?? [];
  if (!input.match.attribute_filter) {
    return local;
  }
  if (input.columnMatch === "open") {
    return local;
  }
  if (!input.columnMatch) {
    return [];
  }
  const ids = new Set(input.columnMatch.ids);
  return local.filter((item) => ids.has(item.id));
}

/** Every known chat the match covers; null when the match is not usable yet. */
export function matchingConversations(
  match: RecipeMatch,
  conversations: RecipeConversationOption[],
  triggerKind: TriggerKind = "push",
): RecipeConversationOption[] | null {
  if (recipeSpecificity(match) === 0) {
    return null;
  }
  if (match.thread_id !== undefined && !match.thread_id.trim()) {
    return null;
  }
  if (match.source !== undefined && !match.source.trim()) {
    return null;
  }
  return conversations.filter((conversation) => {
    const subject = subjectFromConversation(conversation);
    return recipeCoversConversation({
      trigger: triggerKind,
      dismissed: conversationDismissed(conversation),
      matched: subject !== null && recipeMatches(match, subject, triggerKind),
    });
  });
}

/** Broad or high-blast saves should confirm with the match preview first. */
export function shouldConfirmRecipeSave(input: {
  isNew: boolean;
  triggerKind: TriggerKind;
  scope: "tasks" | "source" | "thread";
  canWriteBack: boolean;
  preview: RecipeMatchPreview;
}): boolean {
  if (input.triggerKind === "manual") {
    return false;
  }
  if (input.scope === "tasks") {
    return true;
  }
  if (input.preview.ready && input.preview.count >= 3) {
    return true;
  }
  if (
    input.isNew &&
    input.canWriteBack &&
    input.scope === "source" &&
    (input.triggerKind === "push" || input.triggerKind === "pull")
  ) {
    return true;
  }
  return false;
}

export interface RecipePriorityRow {
  id: string;
  name: string;
  specificity: number;
  rank: number;
  enabled: boolean;
  is_self: boolean;
}

type PriorityMember = Pick<RecipeView, "id" | "name" | "match" | "enabled"> & {
  trigger?: { kind?: TriggerKind } | null;
};

/**
 * Overlapping rules that compete for the same chat, ordered so rank 1 wins.
 * Empty when alone, and for scheduled rules (they never compete).
 */
export function overlappingPriorityGroup(
  focus: PriorityMember,
  recipes: readonly RecipeView[],
): RecipePriorityRow[] {
  if (!competesForChat(triggerKindOf(focus))) {
    return [];
  }
  const members = new Map<string, PriorityMember>();
  members.set(focus.id, focus);
  for (const recipe of recipes) {
    if (recipe.id === focus.id) {
      continue;
    }
    if (
      competesForChat(triggerKindOf(recipe)) &&
      recipesCanShareSubject(focus.match, recipe.match, triggerKindOf(focus), triggerKindOf(recipe))
    ) {
      members.set(recipe.id, recipe);
    }
  }
  if (members.size <= 1) {
    return [];
  }
  const sorted = [...members.values()].sort((left, right) => {
    const bySpec =
      recipeSpecificity(right.match) - recipeSpecificity(left.match);
    if (bySpec !== 0) {
      return bySpec;
    }
    if (left.enabled !== right.enabled) {
      return left.enabled ? -1 : 1;
    }
    return recipeOutranks(left, right) ? -1 : 1;
  });
  let rank = 0;
  return sorted.map((recipe) => {
    if (recipe.enabled) {
      rank += 1;
    }
    return {
      id: recipe.id,
      name: recipe.name,
      specificity: recipeSpecificity(recipe.match),
      rank: recipe.enabled ? rank : 0,
      enabled: recipe.enabled,
      is_self: recipe.id === focus.id,
    };
  });
}
