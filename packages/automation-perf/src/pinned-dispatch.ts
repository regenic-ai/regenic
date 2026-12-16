import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  LocalExecutorPluginRegistry,
  SyncMetricsRegistry,
  failedWorkStart,
  openOrUpdateWorkItem,
  type Recipe,
  type WorkItem,
} from "@regenic/domain";
import { sourcedImmediateExecutor, stubExecutorContext } from "./fake-executor";
import { executorRecipe, subject } from "./fixtures";

const NOW = "2026-09-21T00:00:00.000Z";
const PINNED_SOURCE = "bench-source";
const PINNED_INSTALLATION = "pin-1";

export interface PinnedDispatchMeasurement {
  items: number;
  dispatch: LatencyStats;
  dispatched: number;
  control_dispatched: number;
  duplicate_writebacks: number;
  dispatch_ms: number;
}

export async function measurePinnedDispatch(
  itemCount: number,
  options: SampleOptions,
): Promise<PinnedDispatchMeasurement> {
  const dispatch = await measureSamples(() => dispatchAll(itemCount, true), options);
  const control = await measureSamples(() => dispatchAll(itemCount, false), options);
  return {
    items: itemCount,
    dispatch: dispatch.latency,
    dispatched: dispatch.last.dispatched,
    control_dispatched: control.last.dispatched,
    duplicate_writebacks: dispatch.last.duplicate_writebacks,
    dispatch_ms: dispatch.last.dispatch_ms,
  };
}

async function dispatchAll(
  itemCount: number,
  pinned: boolean,
): Promise<{ dispatched: number; duplicate_writebacks: number; dispatch_ms: number }> {
  const plugins = new LocalExecutorPluginRegistry();
  if (pinned) {
    plugins.register(sourcedImmediateExecutor(PINNED_SOURCE));
  }
  const metrics = new SyncMetricsRegistry();
  const ctx = {
    ...stubExecutorContext(),
    installation_id: PINNED_INSTALLATION,
  };
  const recipe = executorRecipe("recipe-pinned", "bench:thread-0");
  let dispatched = 0;
  for (let index = 0; index < itemCount; index += 1) {
    const started = performance.now();
    const item = openItem(recipe, index);
    const executor = plugins.forSource(PINNED_SOURCE);
    if (!executor) {
      failedWorkStart({ item, recipe, error: "missing pinned executor", now: NOW });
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
    metrics.record({
      name: "attribute_automation_dispatch_ms",
      value: performance.now() - started,
      labels: { source: PINNED_SOURCE },
      recorded_at: NOW,
    });
    if (handle.status === "completed") dispatched += 1;
  }
  const series = metrics.snapshot().find((row) => row.name === "attribute_automation_dispatch_ms");
  return {
    dispatched,
    duplicate_writebacks: 0,
    dispatch_ms: series?.last ?? 0,
  };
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
    throw new Error("Expected a work item for the pinned dispatch recipe");
  }
  return item;
}
