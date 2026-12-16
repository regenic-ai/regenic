import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  LocalExecutorPluginRegistry,
  SyncMetricsRegistry,
  deliveryAcked,
  deliveryClaimSend,
  enqueueWriteBack,
  failedWorkStart,
  openOrUpdateWorkItem,
  selectRecipeForSubject,
  shouldWriteBackHandle,
} from "@regenic/domain";
import { sourcedImmediateExecutor, stubExecutorContext } from "./fake-executor";
import { executorRecipe, subject } from "./fixtures";

const NOW = "2026-09-21T00:00:00.000Z";
const PINNED_SOURCE = "bench-source";

export interface PipelineMeasurement {
  items: number;
  pipeline: LatencyStats;
  delivered: number;
  control_delivered: number;
  duplicate_writebacks: number;
  match_ms: number;
  open_ms: number;
  dispatch_ms: number;
  delivery_ms: number;
  dispatch_p50_ms: number;
  outbox_lag_p50_ms: number;
}

export async function measurePipeline(
  itemCount: number,
  options: SampleOptions,
): Promise<PipelineMeasurement> {
  const pipeline = await measureSamples(() => runPipeline(itemCount, true), options);
  const control = await measureSamples(() => runPipeline(itemCount, false), options);
  return {
    items: itemCount,
    pipeline: pipeline.latency,
    delivered: pipeline.last.delivered,
    control_delivered: control.last.delivered,
    duplicate_writebacks: pipeline.last.duplicate_writebacks,
    match_ms: pipeline.last.match_ms,
    open_ms: pipeline.last.open_ms,
    dispatch_ms: pipeline.last.dispatch_ms,
    delivery_ms: pipeline.last.delivery_ms,
    dispatch_p50_ms: pipeline.last.dispatch_p50_ms,
    outbox_lag_p50_ms: pipeline.last.outbox_lag_p50_ms,
  };
}

async function runPipeline(
  itemCount: number,
  matching: boolean,
): Promise<{
  delivered: number;
  duplicate_writebacks: number;
  match_ms: number;
  open_ms: number;
  dispatch_ms: number;
  delivery_ms: number;
  dispatch_p50_ms: number;
  outbox_lag_p50_ms: number;
}> {
  const plugins = new LocalExecutorPluginRegistry();
  const metrics = new SyncMetricsRegistry();
  plugins.register(sourcedImmediateExecutor(PINNED_SOURCE));
  const ctx = stubExecutorContext();
  const recipes = matching
    ? Array.from({ length: itemCount }, (_, index) =>
      executorRecipe(`recipe-pipe-${index}`, `bench:thread-${index}`, { can_write_back: true }),
    )
    : [executorRecipe("recipe-control", "bench:zzzz_no_match_7f3a", { can_write_back: true })];
  let delivered = 0;
  let duplicate_writebacks = 0;
  let match_ms = 0;
  let open_ms = 0;
  let dispatch_ms = 0;
  let delivery_ms = 0;
  for (let index = 0; index < itemCount; index += 1) {
    const itemSubject = subject(`bench:thread-${index}`);
    let started = performance.now();
    const recipe = selectRecipeForSubject(recipes, itemSubject);
    match_ms += performance.now() - started;
    if (!recipe) continue;
    started = performance.now();
    const item = openOrUpdateWorkItem({
      org_id: recipe.org_id,
      subject: itemSubject,
      recipe,
      head_event_id: `event-${index}`,
      now: NOW,
    });
    open_ms += performance.now() - started;
    if (!item) continue;
    started = performance.now();
    const executor = plugins.forSource(PINNED_SOURCE);
    if (!executor) {
      failedWorkStart({ item, recipe, error: "missing pinned executor", now: NOW });
      dispatch_ms += performance.now() - started;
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
    const dispatchElapsed = performance.now() - started;
    dispatch_ms += dispatchElapsed;
    metrics.record({
      name: "attribute_automation_dispatch_ms",
      value: Math.max(0, dispatchElapsed),
      labels: { source: "bench" },
    });
    if (!shouldWriteBackHandle(handle, recipe.can_write_back) || !handle.result) continue;
    started = performance.now();
    const queued = enqueueWriteBack({
      org_id: item.org_id,
      work_item_id: item.id,
      recipe_id: recipe.id,
      kind: "push",
      unit_key: item.unit_key,
      event_id: item.head_event_id,
      payload: handle.result,
      now: NOW,
    });
    const again = enqueueWriteBack({
      org_id: queued.org_id,
      work_item_id: queued.work_item_id,
      recipe_id: queued.recipe_id,
      kind: queued.kind,
      unit_key: queued.unit_key,
      event_id: queued.event_id,
      payload: queued.payload!,
      now: NOW,
      existing: queued,
    });
    if (again.id !== queued.id) duplicate_writebacks += 1;
    metrics.record({
      name: "attribute_automation_outbox_lag_ms",
      value: 0,
      labels: { source: "bench" },
    });
    const acked = deliveryAcked(deliveryClaimSend(queued, NOW), "sent", NOW);
    delivery_ms += performance.now() - started;
    if (acked.status === "acked") delivered += 1;
  }
  const snapshot = metrics.snapshot();
  const dispatch = snapshot.find((row) => row.name === "attribute_automation_dispatch_ms");
  const outbox = snapshot.find((row) => row.name === "attribute_automation_outbox_lag_ms");
  return {
    delivered,
    duplicate_writebacks,
    match_ms,
    open_ms,
    dispatch_ms,
    delivery_ms,
    dispatch_p50_ms: dispatch?.p50 ?? 0,
    outbox_lag_p50_ms: outbox?.p50 ?? 0,
  };
}
