import type { RecipeTriggerKind, RecipeView } from "./types";

/**
 * View over an automation list the page already loaded.
 * It narrows that list in place and does not rank matches or call the context engine.
 */
export interface RecipeListQuery {
  text: string;
  enabled: "all" | "on" | "off";
  trigger: "all" | RecipeTriggerKind;
  source: string;
  executor: string;
}

export const EMPTY_RECIPE_LIST_QUERY: RecipeListQuery = {
  text: "",
  enabled: "all",
  trigger: "all",
  source: "",
  executor: "",
};

export interface RecipeListFacet {
  id: string;
  count: number;
}

export interface RecipeListFacets {
  on: number;
  off: number;
  triggers: RecipeListFacet[];
  sources: RecipeListFacet[];
  executors: RecipeListFacet[];
}

const TRIGGER_ORDER: readonly RecipeTriggerKind[] = ["push", "pull", "manual"];

export function recipeListQueryActive(query: RecipeListQuery): boolean {
  return Boolean(
    query.text.trim() ||
      query.enabled !== "all" ||
      query.trigger !== "all" ||
      query.source ||
      query.executor,
  );
}

export function recipeSourceKey(
  recipe: RecipeView,
  conversations: readonly { id: string; source?: string | null }[],
): string {
  const direct = recipe.match?.source?.trim() ?? "";
  if (direct) return direct;
  const thread = recipe.match?.thread_id?.trim() ?? "";
  if (!thread) return "";
  const known = conversations.find((item) => item.id === thread)?.source?.trim();
  if (known) return known;
  // A thread id is source:target, including when that conversation is not in the loaded inbox.
  const colon = thread.indexOf(":");
  if (colon <= 0 || colon === thread.length - 1) return "";
  return thread.slice(0, colon);
}

export function recipeListFacets(
  recipes: readonly RecipeView[],
  sourceKey: (recipe: RecipeView) => string,
): RecipeListFacets {
  let on = 0;
  let off = 0;
  const triggers = new Map<string, number>();
  const sources = new Map<string, number>();
  const executors = new Map<string, number>();
  for (const recipe of recipes) {
    if (recipe.enabled) on += 1;
    else off += 1;
    const kind = recipe.trigger?.kind ?? "push";
    triggers.set(kind, (triggers.get(kind) ?? 0) + 1);
    const source = sourceKey(recipe);
    if (source) sources.set(source, (sources.get(source) ?? 0) + 1);
    if (recipe.executor_type) {
      executors.set(recipe.executor_type, (executors.get(recipe.executor_type) ?? 0) + 1);
    }
  }
  const known = TRIGGER_ORDER.filter((kind) => triggers.has(kind));
  const extra = [...triggers.keys()]
    .filter((kind) => !TRIGGER_ORDER.includes(kind as RecipeTriggerKind))
    .sort((a, b) => a.localeCompare(b));
  return {
    on,
    off,
    triggers: [...known, ...extra].map((id) => ({ id, count: triggers.get(id) ?? 0 })),
    sources: ranked(sources),
    executors: ranked(executors),
  };
}

export function pruneRecipeListQuery(
  query: RecipeListQuery,
  facets: RecipeListFacets,
): RecipeListQuery {
  const trigger =
    query.trigger !== "all" && !facets.triggers.some((item) => item.id === query.trigger)
      ? "all"
      : query.trigger;
  const source =
    query.source && !facets.sources.some((item) => item.id === query.source) ? "" : query.source;
  const executor =
    query.executor && !facets.executors.some((item) => item.id === query.executor)
      ? ""
      : query.executor;
  let enabled = query.enabled;
  if (enabled === "on" && facets.on === 0) enabled = "all";
  if (enabled === "off" && facets.off === 0) enabled = "all";
  if (
    trigger === query.trigger &&
    source === query.source &&
    executor === query.executor &&
    enabled === query.enabled
  ) {
    return query;
  }
  return { ...query, trigger, source, executor, enabled };
}

export const RECIPE_LIST_PAGE_SIZE = 20;

/** Same order as the recipe list query: newest `updated_at`, then `id`. */
export function compareRecipeRecency(
  a: { id: string; updated_at?: string },
  b: { id: string; updated_at?: string },
): number {
  const byTime = (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
  if (byTime !== 0) return byTime;
  return a.id.localeCompare(b.id);
}

export function sortRecipesByRecency<T extends { id: string; updated_at?: string }>(
  recipes: readonly T[],
): T[] {
  return [...recipes].sort(compareRecipeRecency);
}

export interface RecipeListPage<T> {
  page: number;
  pages: number;
  start: number;
  end: number;
  items: T[];
}

/** Slice a filtered automation list. `start` and `end` are 1-based; both are 0 when empty. */
export function paginateRecipes<T>(
  items: readonly T[],
  page: number,
  pageSize = RECIPE_LIST_PAGE_SIZE,
): RecipeListPage<T> {
  const size = Math.max(1, Math.trunc(pageSize) || RECIPE_LIST_PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(pages, Math.max(1, Math.trunc(page) || 1));
  const startIndex = (current - 1) * size;
  const slice = items.slice(startIndex, startIndex + size);
  return {
    page: current,
    pages,
    start: slice.length === 0 ? 0 : startIndex + 1,
    end: startIndex + slice.length,
    items: slice,
  };
}

/**
 * Keep `current` order for rows that still exist, refresh them from `incoming`,
 * drop rows that disappeared, and put brand-new rows at the front in incoming order.
 */
export function mergeRecipeOrder<T extends { id: string }>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  const incomingById = new Map(incoming.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const item of current) {
    const next = incomingById.get(item.id);
    if (!next || seen.has(item.id)) continue;
    seen.add(item.id);
    kept.push(next);
  }
  const added: T[] = [];
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    added.push(item);
  }
  return [...added, ...kept];
}

export function filterRecipes(
  recipes: readonly RecipeView[],
  query: RecipeListQuery,
  input: {
    haystack: (recipe: RecipeView) => string;
    sourceKey: (recipe: RecipeView) => string;
  },
): RecipeView[] {
  const tokens = query.text
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return recipes.filter((recipe) => {
    if (query.enabled === "on" && !recipe.enabled) return false;
    if (query.enabled === "off" && recipe.enabled) return false;
    if (query.trigger !== "all" && (recipe.trigger?.kind ?? "push") !== query.trigger) return false;
    if (query.source && input.sourceKey(recipe) !== query.source) return false;
    if (query.executor && recipe.executor_type !== query.executor) return false;
    if (tokens.length === 0) return true;
    const hay = input.haystack(recipe).toLocaleLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
}

function ranked(counts: Map<string, number>): RecipeListFacet[] {
  return [...counts.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}
