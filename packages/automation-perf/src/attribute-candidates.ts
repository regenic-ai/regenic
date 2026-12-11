import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  SyncMetricsRegistry,
  recipeAllowsAttributeChangeDispatch,
  recipeMatches,
  recipeSpecificity,
  type Recipe,
  type RecipeSubject,
} from "@regenic/domain";
import { recipe } from "./fixtures";

const CHANGES = 16;

export interface AttributeCandidateMeasurement {
  recipes: number;
  changes: number;
  scan: LatencyStats;
  candidates: number;
  matches: number;
  attribute_automation_candidates: number;
  control_candidates: number;
}

export async function measureAttributeCandidates(
  recipeCount: number,
  options: SampleOptions & { changes?: number },
): Promise<AttributeCandidateMeasurement> {
  if (!Number.isSafeInteger(recipeCount) || recipeCount < 2) {
    throw new Error("Attribute candidate measurement needs at least two recipes");
  }
  const changes = options.changes ?? CHANGES;
  const scan = await measureSamples(
    () => scanCandidates(attributeRecipes(recipeCount), changes),
    options,
  );
  const control = scanCandidates(pushRecipes(recipeCount), changes);
  return {
    recipes: recipeCount,
    changes,
    scan: scan.latency,
    candidates: scan.last.candidates,
    matches: scan.last.matches,
    attribute_automation_candidates: scan.last.recorded,
    control_candidates: control.candidates,
  };
}

function scanCandidates(
  recipes: Recipe[],
  changes: number,
): { candidates: number; matches: number; recorded: number } {
  const candidates = recipes
    .filter(recipeAllowsAttributeChangeDispatch)
    .sort((left, right) =>
      recipeSpecificity(right.match) - recipeSpecificity(left.match)
      || left.id.localeCompare(right.id));
  const metrics = new SyncMetricsRegistry();
  metrics.record({
    name: "attribute_automation_candidates",
    value: changes,
    labels: { operation: "attribute_change" },
  });
  let matches = 0;
  for (const subject of attributeChanges(changes, Math.max(1, candidates.length))) {
    for (const item of candidates) {
      if (recipeMatches(item.match, subject, "attribute_change")) matches += 1;
    }
  }
  const recorded = metrics.snapshot().find((row) => row.name === "attribute_automation_candidates");
  return { candidates: candidates.length, matches, recorded: recorded?.last ?? 0 };
}

function attributeRecipes(count: number): Recipe[] {
  return Array.from({ length: count }, (_, index) => {
    if (index === count - 1) return recipe(`push-${index}`, `bench:thread-${index}`);
    return {
      ...recipe(`attribute-${index}`, `bench:thread-${index}`),
      trigger: { kind: "attribute_change" },
      match: {
        thread_id: `bench:thread-${index}`,
        attribute_filter: {
          version: 1,
          root: {
            kind: "predicate",
            key: "status",
            field_type: "text",
            operator: "eq",
            value: "open",
          },
        },
      },
    };
  });
}

function pushRecipes(count: number): Recipe[] {
  return Array.from({ length: count }, (_, index) => recipe(`push-${index}`, `bench:thread-${index}`));
}

function attributeChanges(count: number, recipes: number): RecipeSubject[] {
  return Array.from({ length: count }, (_, index) => ({
    record_class: "utterance",
    thread_facet: "chat",
    source: "bench",
    thread_id: `bench:thread-${index % recipes}`,
    attributes: { status: "open" },
  }));
}
