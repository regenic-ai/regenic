import { PULL_INTERVAL_MS, type Recipe, type RecipeSubject } from "@regenic/domain";

const NOW = "2026-09-21T00:00:00.000Z";
const CONTROL_THREAD = "bench:zzzz_no_match_7f3a";

export function recipe(id: string, threadId: string, enabled = true): Recipe {
  return {
    id,
    org_id: "automation-perf",
    name: id,
    match: { thread_id: threadId },
    trigger: { kind: "push" },
    executor_type: "none",
    executor_config: {},
    can_write_back: false,
    hide_on_success: false,
    include_context: false,
    unattended: true,
    enabled,
    created_at: NOW,
    updated_at: NOW,
  };
}

export function executorRecipe(
  id: string,
  threadId: string,
  extras: Partial<Recipe> = {},
): Recipe {
  return {
    ...recipe(id, threadId),
    executor_type: "bench",
    ...extras,
  };
}

export function pullRecipe(
  id: string,
  threadId: string,
  intervalMs = PULL_INTERVAL_MS["15m"],
  nextRunAt?: string,
): Recipe {
  return {
    ...recipe(id, threadId),
    trigger: { kind: "pull", interval_ms: intervalMs },
    ...(nextRunAt ? { next_run_at: nextRunAt } : {}),
  };
}

export function subject(threadId: string): RecipeSubject {
  return {
    record_class: "utterance",
    thread_facet: "chat",
    source: "bench",
    thread_id: threadId,
    body_text: "alpha report",
  };
}

/** Matching recipes target distinct threads. Control recipes never match. */
export function recipeCorpus(recipeCount: number, subjectCount: number): {
  recipes: Recipe[];
  subjects: RecipeSubject[];
  control: Recipe[];
} {
  const matching = Math.max(1, recipeCount - 1);
  const recipes = Array.from({ length: matching }, (_, index) =>
    recipe(`recipe-${index}`, `bench:thread-${index}`),
  );
  recipes.push(recipe("recipe-control", CONTROL_THREAD));
  const subjects = Array.from({ length: subjectCount }, (_, index) =>
    subject(`bench:thread-${index % matching}`),
  );
  return {
    recipes,
    subjects,
    control: [recipe("control-only", CONTROL_THREAD)],
  };
}
