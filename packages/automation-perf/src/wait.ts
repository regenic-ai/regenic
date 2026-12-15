import { latencyStats, measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { openOrUpdateWorkItem, type Recipe, type WorkItem } from "@regenic/domain";
import { delayedExecutor, stubExecutorContext } from "./fake-executor";
import { executorRecipe, subject } from "./fixtures";

const NOW = "2026-09-21T00:00:00.000Z";

export interface AdmissionWaitMeasurement {
  items: number;
  max_concurrent: number;
  run_ms: number;
  wait: LatencyStats;
  started: number;
  control_wait: LatencyStats;
  control_started: number;
  /** Per-item slot delay from the last limited run. Not a repeated-sample series. */
  queue_p50_ms: number;
  control_queue_p50_ms: number;
}

export async function measureAdmissionWait(
  itemCount: number,
  options: SampleOptions & { maxConcurrent: number; runMs?: number },
): Promise<AdmissionWaitMeasurement> {
  const runMs = options.runMs ?? 1;
  const limited = await measureSamples(
    () => runQueue(itemCount, options.maxConcurrent, runMs),
    options,
  );
  const control = await measureSamples(
    () => runQueue(itemCount, itemCount, runMs),
    options,
  );
  return {
    items: itemCount,
    max_concurrent: options.maxConcurrent,
    run_ms: runMs,
    wait: limited.latency,
    started: limited.last.started,
    control_wait: control.latency,
    control_started: control.last.started,
    queue_p50_ms: limited.last.wait.p50_ms,
    control_queue_p50_ms: control.last.wait.p50_ms,
  };
}

async function runQueue(
  itemCount: number,
  maxConcurrent: number,
  runMs: number,
): Promise<{ started: number; wait: LatencyStats }> {
  const executor = delayedExecutor(runMs);
  const ctx = stubExecutorContext();
  const recipe = executorRecipe("recipe-wait", "bench:thread-0");
  const limiter = new SlotLimiter(Math.max(1, maxConcurrent));
  const waitMs: number[] = [];
  const jobs = Array.from({ length: itemCount }, (_, index) =>
    (async () => {
      const waited = await limiter.acquire();
      waitMs.push(waited);
      try {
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
        return handle.status === "completed" ? 1 : 0;
      } finally {
        limiter.release();
      }
    })(),
  );
  let started = 0;
  for (const count of await Promise.all(jobs)) started += count;
  return { started, wait: latencyStats(waitMs) };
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
    throw new Error("Expected a work item for the wait recipe");
  }
  return item;
}

class SlotLimiter {
  private inUse = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly slots: number) {}

  async acquire(): Promise<number> {
    const started = performance.now();
    if (this.inUse >= this.slots) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.inUse += 1;
    return performance.now() - started;
  }

  release(): void {
    this.inUse -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
}
