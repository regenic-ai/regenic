import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  MemoryExecutorRegistry,
  failedWorkStart,
  openOrUpdateWorkItem,
  type Recipe,
  type WorkItem,
} from "@regenic/domain";
import { executorRecipe, subject } from "./fixtures";
import { immediateExecutor, stubExecutorContext } from "./fake-executor";

const NOW = "2026-09-21T00:00:00.000Z";

export interface ExecutorStartMeasurement {
  items: number;
  start: LatencyStats;
  started: number;
  missing: number;
  control_started: number;
  control_missing: number;
}

export async function measureExecutorStart(
  itemCount: number,
  options: SampleOptions,
): Promise<ExecutorStartMeasurement> {
  const start = await measureSamples(() => startAll(itemCount, true), options);
  const control = await measureSamples(() => startAll(itemCount, false), options);
  return {
    items: itemCount,
    start: start.latency,
    started: start.last.started,
    missing: start.last.missing,
    control_started: control.last.started,
    control_missing: control.last.missing,
  };
}

async function startAll(
  itemCount: number,
  registered: boolean,
): Promise<{ started: number; missing: number }> {
  const registry = new MemoryExecutorRegistry();
  if (registered) {
    registry.register(immediateExecutor());
  }
  const ctx = stubExecutorContext();
  const recipe = executorRecipe("recipe-start", "bench:thread-0");
  let started = 0;
  let missing = 0;
  for (let index = 0; index < itemCount; index += 1) {
    const item = openItem(recipe, index);
    const executor = registry.get(recipe.executor_type);
    if (!executor) {
      failedWorkStart({ item, recipe, error: "missing executor", now: NOW });
      missing += 1;
      continue;
    }
    const handle = await executor.start(
      {
        mode: "unattended",
        work_item: item,
        recipe: { id: recipe.id, executor_config: recipe.executor_config },
        evidence_text: "alpha report",
      },
      ctx,
    );
    if (handle.status === "completed") started += 1;
  }
  return { started, missing };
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
