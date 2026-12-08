import { nextClockAtOrAfter, readPullClock } from "./pull-clock.ts";
import { PULL_INTERVAL_MS, type Recipe, type RecipeTrigger } from "./work.ts";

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
