import { isLocalOutboundId } from "./message-contract";
import {
  isPullIntervalMs,
  nextClockAtOrAfter,
  readPullClock,
} from "./pull-clock";
import { recordClassFromType } from "./record-class";
import type { Specification } from "./specification";
import {
  PULL_INTERVAL_MS,
  type Recipe,
  type RecipeMatch,
  type RecipeTrigger,
  type RecipeTriggerKind,
  type WorkItem,
  type WorkItemStatus,
} from "./work";

export {
  isPullIntervalMs,
  nextClockAtOrAfter,
  pullScheduleColumns,
  pullScheduleFromColumns,
} from "./pull-clock";

/**
 * Match must name a subject the form can show: one chat, one app,
 * a task type, or all tasks. Facet-only and utterance-only matches are not On=.
 */
export class RecipeMatchSpec implements Specification<RecipeMatch> {
  isSatisfiedBy(match: RecipeMatch): boolean {
    if (match.thread_id?.trim()) {
      return true;
    }
    if (match.source?.trim()) {
      return true;
    }
    if (match.unit_kind?.trim()) {
      return true;
    }
    if (match.record_class === "task") {
      return true;
    }
    return false;
  }
}

export const recipeMatchSpec = new RecipeMatchSpec();

export function recipeMatchIsSpecific(match: RecipeMatch): boolean {
  return recipeMatchSpec.isSatisfiedBy(match);
}

/** @deprecated Use recipeMatchIsSpecific. Kept for older AutoStart call sites. */
export function recipeAllowsAutoStart(match: RecipeMatch): boolean {
  return recipeMatchIsSpecific(match);
}

export function isRecipeTriggerKind(value: unknown): value is RecipeTriggerKind {
  return value === "push" || value === "pull" || value === "manual";
}

export function inferLegacyRecipeTrigger(match: RecipeMatch): RecipeTrigger {
  return recipeMatchIsSpecific(match)
    ? { kind: "push", coalesce: true }
    : { kind: "manual" };
}

export function recipeTriggerOf(
  recipe: Pick<Recipe, "match"> & { trigger?: RecipeTrigger },
): RecipeTrigger {
  return recipe.trigger ?? inferLegacyRecipeTrigger(recipe.match);
}

export function normalizeRecipeTrigger(
  input: RecipeTrigger | undefined,
  match: RecipeMatch,
): RecipeTrigger {
  const kind = isRecipeTriggerKind(input?.kind)
    ? input.kind
    : inferLegacyRecipeTrigger(match).kind;
  if (kind === "pull") {
    const interval_ms = isPullIntervalMs(input?.interval_ms)
      ? input.interval_ms
      : PULL_INTERVAL_MS["1h"];
    const clock = readPullClock(input ?? {});
    return clock ? { kind: "pull", interval_ms, ...clock } : { kind: "pull", interval_ms };
  }
  if (kind === "manual") {
    return { kind: "manual" };
  }
  return {
    kind: "push",
    coalesce: input?.coalesce !== false,
  };
}

export function recipeAllowsPushDispatch(recipe: Recipe): boolean {
  return (
    recipe.enabled &&
    recipeTriggerOf(recipe).kind === "push" &&
    recipeMatchIsSpecific(recipe.match)
  );
}

export function recipeAllowsBind(recipe: Recipe): boolean {
  const kind = recipeTriggerOf(recipe).kind;
  return (
    recipe.enabled &&
    recipeMatchIsSpecific(recipe.match) &&
    (kind === "push" || kind === "manual")
  );
}

export function recipeWantsCoalesce(recipe?: Recipe | null): boolean {
  if (!recipe) {
    return true;
  }
  const trigger = recipeTriggerOf(recipe);
  return trigger.kind !== "push" || trigger.coalesce !== false;
}

export function recipeAllowsPullDispatch(recipe: Recipe): boolean {
  const trigger = recipeTriggerOf(recipe);
  return (
    recipe.enabled &&
    trigger.kind === "pull" &&
    recipeMatchIsSpecific(recipe.match) &&
    isPullIntervalMs(trigger.interval_ms)
  );
}

export function recipeWantsWriteBack(recipe: {
  can_write_back?: boolean;
  trigger?: RecipeTrigger;
}): boolean {
  if (recipe.trigger?.kind === "pull") {
    return recipe.can_write_back !== false;
  }
  return Boolean(recipe.can_write_back);
}

export function recipeWantsContext(recipe: {
  include_context?: boolean;
  trigger?: RecipeTrigger;
}): boolean {
  return recipe.trigger?.kind === "pull" || Boolean(recipe.include_context);
}

const RECIPE_MAX_CONCURRENT_CAP = 1_000;

export function normalizeRecipeMaxConcurrent(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 1) {
    return undefined;
  }
  return Math.min(Math.floor(n), RECIPE_MAX_CONCURRENT_CAP);
}

/** Statuses that already use a recipe concurrency slot. */
export const OCCUPIED_RECIPE_STATUSES = ["running", "waiting_human"] as const satisfies readonly WorkItemStatus[];

export function isOccupiedRecipeSlot(status: WorkItemStatus): boolean {
  return (OCCUPIED_RECIPE_STATUSES as readonly WorkItemStatus[]).includes(status);
}

export function occupiedRecipeSlots(
  items: readonly Pick<WorkItem, "id" | "recipe_id" | "status">[],
  recipeId: string,
  exceptItemId?: string,
): number {
  return items.filter(
    (item) =>
      item.recipe_id === recipeId &&
      item.id !== exceptItemId &&
      isOccupiedRecipeSlot(item.status),
  ).length;
}

/**
 * Local reservations that are not already counted as occupied rows.
 * A start that has been written as running occupies one slot, not two.
 */
export function recipeStartInflight(input: {
  recipeId: string;
  starting: readonly { item_id: string; recipe_id: string }[];
  occupiedItemIds: readonly string[];
  exceptItemId?: string;
}): number {
  const occupied = new Set(input.occupiedItemIds);
  let count = 0;
  for (const slot of input.starting) {
    if (slot.recipe_id !== input.recipeId || slot.item_id === input.exceptItemId) {
      continue;
    }
    if (occupied.has(slot.item_id)) {
      continue;
    }
    count += 1;
  }
  return count;
}

export function recipeHasStartCapacity(input: {
  recipe: Pick<Recipe, "id" | "max_concurrent">;
  items: readonly Pick<WorkItem, "id" | "recipe_id" | "status">[];
  exceptItemId?: string;
  inflight?: number;
}): boolean {
  const max = input.recipe.max_concurrent;
  if (max === undefined) {
    return true;
  }
  return (
    occupiedRecipeSlots(input.items, input.recipe.id, input.exceptItemId) +
      (input.inflight ?? 0) <
    max
  );
}

export function shouldAcceptPushRecord(input: {
  kind?: string;
  direction?: string;
  external_id?: string;
  type?: string;
}): boolean {
  if (input.direction === "outbound") {
    return false;
  }
  if (input.external_id && isLocalOutboundId(input.external_id)) {
    return false;
  }
  // Speakers only exist on utterances. A ticket's kind=system is not a chat echo.
  if (recordClassFromType(input.type) === "task") {
    return true;
  }
  if (input.kind === "assistant" || input.kind === "system") {
    return false;
  }
  return true;
}

export function pushUnitKey(eventId: string): string {
  return eventId;
}

export function pullPeriodKey(nowMs: number, intervalMs: number): string {
  const start = Math.floor(nowMs / intervalMs) * intervalMs;
  return new Date(start).toISOString();
}

export function pullUnitKey(recipeId: string, periodKey: string): string {
  return `pull:${recipeId}:${periodKey}`;
}

export function isPullDue(recipe: Recipe, now: string): boolean {
  if (!recipeAllowsPullDispatch(recipe)) {
    return false;
  }
  if (!recipe.next_run_at) {
    return true;
  }
  return Date.parse(now) >= Date.parse(recipe.next_run_at);
}

export function shouldKeepPullSchedule(
  existing: Pick<Recipe, "match" | "trigger"> | undefined,
  next: Pick<Recipe, "match" | "trigger">,
): boolean {
  if (!existing || existing.trigger.kind !== "pull" || next.trigger.kind !== "pull") {
    return false;
  }
  return (
    existing.trigger.interval_ms === next.trigger.interval_ms &&
    (existing.match.thread_id ?? "") === (next.match.thread_id ?? "") &&
    (existing.trigger.at_minute ?? null) === (next.trigger.at_minute ?? null) &&
    (existing.trigger.timezone ?? "") === (next.trigger.timezone ?? "") &&
    dayListKey(existing.trigger.weekdays) === dayListKey(next.trigger.weekdays) &&
    dayListKey(existing.trigger.monthdays) === dayListKey(next.trigger.monthdays)
  );
}

function dayListKey(days: readonly number[] | undefined): string {
  return [...(days ?? [])].sort((left, right) => left - right).join(",");
}

/**
 * Next occurrence strictly after `now`.
 * An interval waits one full period. A clock uses the following wall time,
 * including when `now` lands on that minute.
 */
export function initialPullNextRun(trigger: RecipeTrigger, now: string): string {
  const parsed = Date.parse(now);
  const instant = Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
  if (trigger.kind !== "pull") {
    return instant;
  }
  return advanceRecipePull(trigger, instant, instant);
}

/**
 * Cursor to store when a pull is saved.
 * A schedule change, a new rule, or a rule that was off with a due cursor
 * lands on the next future occurrence. An already-enabled rule keeps a due
 * cursor so a rename does not skip the run the ticker is about to take.
 * A future cursor is kept while the rule stays off.
 */
export function scheduledPullNextRun(
  existing: Pick<Recipe, "match" | "trigger" | "enabled" | "next_run_at"> | undefined,
  next: Pick<Recipe, "match" | "trigger" | "enabled">,
  now: string,
): string {
  const fresh = initialPullNextRun(next.trigger, now);
  if (!existing || !shouldKeepPullSchedule(existing, next)) {
    return fresh;
  }
  const cursor = existing.next_run_at;
  if (existing.enabled && next.enabled) {
    return cursor ?? fresh;
  }
  if (cursor && Date.parse(cursor) > Date.parse(now)) {
    return cursor;
  }
  return fresh;
}

/** Next fire after `from`, strictly later than both `from` and `now`. */
export function advanceRecipePull(
  trigger: RecipeTrigger,
  from: string,
  now: string,
): string {
  const clock = trigger.kind === "pull" ? readPullClock(trigger) : undefined;
  if (!clock) {
    return advancePullNextRun(
      from,
      trigger.interval_ms ?? PULL_INTERVAL_MS["1h"],
      now,
    );
  }
  try {
    const fromMs = Date.parse(from);
    const nowMs = Date.parse(now);
    const earliest =
      Math.max(
        Number.isFinite(fromMs) ? fromMs : 0,
        Number.isFinite(nowMs) ? nowMs : 0,
      ) + 1;
    return new Date(nextClockAtOrAfter(clock, earliest)).toISOString();
  } catch {
    return advancePullNextRun(
      from,
      trigger.interval_ms ?? PULL_INTERVAL_MS["1h"],
      now,
    );
  }
}

export function advancePullNextRun(
  from: string,
  intervalMs: number,
  now: string,
): string {
  const nowMs = Date.parse(now);
  let next = Date.parse(from);
  if (!Number.isFinite(next)) {
    next = nowMs;
  }
  next += intervalMs;
  while (Number.isFinite(nowMs) && next <= nowMs) {
    next += intervalMs;
  }
  return new Date(next).toISOString();
}

export function findWorkItemByUnitKey(
  items: readonly WorkItem[],
  threadId: string,
  unitKey: string,
): WorkItem | undefined {
  return items.find(
    (item) => item.thread_id === threadId && item.unit_key === unitKey,
  );
}

const PUSH_RETRY_DELAYS_MS = [30_000, 120_000, 480_000] as const;
const PUSH_RETRY_MAX_ATTEMPTS = 3;

/** A failed start still has automatic retries left. The next scheduled beat waits. */
export function failedStartRetriesRemain(attempts: number): boolean {
  return attempts < PUSH_RETRY_MAX_ATTEMPTS;
}

export function shouldRetryFailedPush(input: {
  status: WorkItemStatus;
  updated_at: string;
  attempts: number;
  now: string;
}): boolean {
  if (input.status !== "failed") {
    return false;
  }
  if (input.attempts >= PUSH_RETRY_MAX_ATTEMPTS) {
    return false;
  }
  const elapsed = Date.parse(input.now) - Date.parse(input.updated_at);
  if (!Number.isFinite(elapsed) || elapsed < 0) {
    return false;
  }
  const wait =
    PUSH_RETRY_DELAYS_MS[
      Math.min(input.attempts, PUSH_RETRY_DELAYS_MS.length - 1)
    ] ?? PUSH_RETRY_DELAYS_MS[0];
  return elapsed >= wait;
}
