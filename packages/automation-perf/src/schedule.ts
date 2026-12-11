import {
  latencyStats,
  measureSamples,
  memoryClock,
  type LatencyStats,
  type SampleOptions,
} from "@regenic/bench-kit";
import {
  PULL_INTERVAL_MS,
  advanceRecipePull,
  initialPullNextRun,
  isPullDue,
  type Recipe,
} from "@regenic/domain";
import { pullRecipe } from "./fixtures";

const START_MS = Date.parse("2026-09-21T00:00:00.000Z");
const INTERVAL_MS = PULL_INTERVAL_MS["15m"];

export interface ScheduleMeasurement {
  recipes: number;
  overdue_ms: number;
  scan: LatencyStats;
  due_before: number;
  due_after: number;
  max_abs_drift_ms: number;
  overdue_lag_p95_ms: number;
  overdue_lag_max_ms: number;
}

export async function measureSchedule(
  recipeCount: number,
  options: SampleOptions & { overdueMs?: number },
): Promise<ScheduleMeasurement> {
  const overdueMs = options.overdueMs ?? 5_000;
  const clock = memoryClock(START_MS);
  const trigger = { kind: "pull" as const, interval_ms: INTERVAL_MS };
  const startIso = clock.nowIso();
  const recipes = Array.from({ length: recipeCount }, (_, index) =>
    pullRecipe(
      `pull-${index}`,
      `bench:thread-${index}`,
      INTERVAL_MS,
      initialPullNextRun(trigger, startIso),
    ),
  );
  const before = countDue(recipes, clock.nowIso());
  clock.advance(INTERVAL_MS + overdueMs);
  const later = clock.nowIso();
  const laterMs = Date.parse(later);
  const scan = await measureSamples(() => countDue(recipes, later), options);
  let maxAbsDrift = 0;
  const lags: number[] = [];
  for (const recipe of recipes) {
    const expected = advanceRecipePull(trigger, recipe.next_run_at ?? startIso, later);
    const actual = advanceRecipePull(recipe.trigger, recipe.next_run_at ?? startIso, later);
    maxAbsDrift = Math.max(maxAbsDrift, Math.abs(Date.parse(actual) - Date.parse(expected)));
    if (isPullDue(recipe, later)) {
      lags.push(Math.max(0, laterMs - Date.parse(recipe.next_run_at ?? startIso)));
    }
  }
  const lag = lags.length > 0 ? latencyStats(lags) : latencyStats([0]);
  return {
    recipes: recipeCount,
    overdue_ms: overdueMs,
    scan: scan.latency,
    due_before: before,
    due_after: scan.last,
    max_abs_drift_ms: maxAbsDrift,
    overdue_lag_p95_ms: lag.p95_ms,
    overdue_lag_max_ms: lag.max_ms,
  };
}

function countDue(recipes: readonly Recipe[], now: string): number {
  let due = 0;
  for (const recipe of recipes) {
    if (isPullDue(recipe, now)) due += 1;
  }
  return due;
}
