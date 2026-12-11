import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  openOrUpdateWorkItem,
  recipeHasStartCapacity,
  type Recipe,
  type WorkItem,
} from "@regenic/domain";
import { executorRecipe, subject } from "./fixtures";

const NOW = "2026-09-21T00:00:00.000Z";

export interface ConcurrencyMeasurement {
  items: number;
  max_concurrent: number;
  admit: LatencyStats;
  admitted: number;
  rejected: number;
  control_admitted: number;
}

export async function measureConcurrency(
  itemCount: number,
  options: SampleOptions & { maxConcurrent: number },
): Promise<ConcurrencyMeasurement> {
  const limited = executorRecipe("recipe-limited", "bench:thread-0", {
    max_concurrent: options.maxConcurrent,
  });
  const unlimited = executorRecipe("recipe-unlimited", "bench:thread-0");
  const admit = await measureSamples(
    () => admitAll(itemCount, limited),
    options,
  );
  const control = await measureSamples(
    () => admitAll(itemCount, unlimited),
    options,
  );
  return {
    items: itemCount,
    max_concurrent: options.maxConcurrent,
    admit: admit.latency,
    admitted: admit.last.admitted,
    rejected: admit.last.rejected,
    control_admitted: control.last.admitted,
  };
}

function admitAll(
  itemCount: number,
  recipe: Recipe,
): { admitted: number; rejected: number } {
  const occupied: WorkItem[] = [];
  let admitted = 0;
  let rejected = 0;
  for (let index = 0; index < itemCount; index += 1) {
    const item = openItem(recipe, index);
    if (!recipeHasStartCapacity({ recipe, items: occupied, exceptItemId: item.id })) {
      rejected += 1;
      continue;
    }
    occupied.push({ ...item, status: "running" });
    admitted += 1;
  }
  return { admitted, rejected };
}

function openItem(recipe: Recipe, index: number): WorkItem {
  const item = openOrUpdateWorkItem({
    org_id: recipe.org_id,
    subject: subject(`bench:thread-${index}`),
    recipe,
    head_event_id: `event-${index}`,
    now: NOW,
  });
  if (!item) {
    throw new Error("Expected a work item for the bench recipe");
  }
  return item;
}
