import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  MemoryExecutorRegistry,
  cancelWorkRun,
  openOrUpdateWorkItem,
  type Recipe,
  type WorkItem,
  type WorkRun,
} from "@regenic/domain";
import { executorRecipe, subject } from "./fixtures";
import { runningExecutor, stubExecutorContext } from "./fake-executor";

const NOW = "2026-09-21T00:00:00.000Z";
const CANCELLED_AT = "2026-09-21T00:00:01.000Z";

export interface CancelMeasurement {
  items: number;
  cancel: LatencyStats;
  cancelled: number;
  notified: number;
  control_cancelled: number;
  control_notified: number;
}

export async function measureCancel(
  itemCount: number,
  options: SampleOptions,
): Promise<CancelMeasurement> {
  const cancel = await measureSamples(() => cancelAll(itemCount, true), options);
  const control = await measureSamples(() => cancelAll(itemCount, false), options);
  return {
    items: itemCount,
    cancel: cancel.latency,
    cancelled: cancel.last.cancelled,
    notified: cancel.last.notified,
    control_cancelled: control.last.cancelled,
    control_notified: control.last.notified,
  };
}

async function cancelAll(
  itemCount: number,
  notifyExecutor: boolean,
): Promise<{ cancelled: number; notified: number }> {
  const registry = new MemoryExecutorRegistry();
  const executor = runningExecutor();
  registry.register(executor);
  const ctx = stubExecutorContext();
  const recipe = executorRecipe("recipe-cancel", "bench:thread-0");
  const runs: WorkRun[] = [];
  for (let index = 0; index < itemCount; index += 1) {
    const item = openItem(recipe, index);
    const handle = await executor.start(
      {
        mode: "unattended",
        work_item: item,
        recipe: { id: recipe.id, executor_config: recipe.executor_config },
        evidence_text: "alpha report",
      },
      ctx,
    );
    runs.push({
      id: `run-${index}`,
      org_id: item.org_id,
      work_item_id: item.id,
      recipe_id: recipe.id,
      executor_type: recipe.executor_type,
      external_run_id: handle.external_run_id,
      status: handle.status,
      created_at: NOW,
      updated_at: NOW,
    });
  }
  let cancelled = 0;
  for (const run of runs) {
    const next = cancelWorkRun(run, CANCELLED_AT);
    if (notifyExecutor) {
      await executor.cancel?.(next, ctx);
    }
    if (next.status === "cancelled") cancelled += 1;
  }
  return { cancelled, notified: notifyExecutor ? executor.cancelled : 0 };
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
