import { measureSamples, throughputPerSecond, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { matchRecipe } from "@regenic/domain";
import { recipeCorpus } from "./fixtures";

export interface RecipeMatchMeasurement {
  recipes: number;
  subjects: number;
  match: LatencyStats;
  hits: number;
  control_hits: number;
  recipes_scanned_per_second: number;
}

export async function measureRecipeMatch(
  recipeCount: number,
  subjectCount: number,
  options: SampleOptions,
): Promise<RecipeMatchMeasurement> {
  const corpus = recipeCorpus(recipeCount, subjectCount);
  const match = await measureSamples(
    () => countHits(corpus.recipes, corpus.subjects),
    options,
  );
  const control = await measureSamples(
    () => countHits(corpus.control, corpus.subjects),
    options,
  );
  return {
    recipes: recipeCount,
    subjects: subjectCount,
    match: match.latency,
    hits: match.last,
    control_hits: control.last,
    recipes_scanned_per_second: throughputPerSecond(
      recipeCount * subjectCount,
      match.latency.mean_ms,
    ),
  };
}

function countHits(
  recipes: Parameters<typeof matchRecipe>[0],
  subjects: Parameters<typeof matchRecipe>[1][],
): number {
  let hits = 0;
  for (const item of subjects) {
    if (matchRecipe(recipes, item)) hits += 1;
  }
  return hits;
}
