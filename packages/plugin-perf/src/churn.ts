import { latencyStats, peakRss, type LatencyStats } from "@regenic/bench-kit";
import { createHost } from "@regenic/plugin-host";
import { noopPlugin } from "./plugins";

export interface PluginChurnMeasurement {
  cycles: number;
  cycle: LatencyStats;
  first_half: LatencyStats;
  second_half: LatencyStats;
  second_to_first: number;
  rss_before_bytes: number;
  rss_after_bytes: number;
  heap_before_bytes: number;
  heap_after_bytes: number;
  resources_before: number;
  resources_after: number;
  listeners_before: number;
  listeners_after: number;
}

export async function measurePluginChurn(cycles: number): Promise<PluginChurnMeasurement> {
  if (!Number.isSafeInteger(cycles) || cycles < 4) {
    throw new Error("Plugin churn needs at least four cycles");
  }
  const warmup = await createHost();
  await warmup.dispose();
  const rssBefore = process.memoryUsage().rss;
  const heapBefore = process.memoryUsage().heapUsed;
  const resourcesBefore = activeResourceCount();
  const listenersBefore = processListenerCount();
  let rss = rssBefore;
  let heap = heapBefore;
  const samples: number[] = [];
  for (let index = 0; index < cycles; index += 1) {
    const started = performance.now();
    const host = await createHost();
    try {
      await host.plugin(noopPlugin(`churn-${index}`));
    } finally {
      await host.dispose();
    }
    samples.push(performance.now() - started);
    rss = peakRss(rss);
    heap = Math.max(heap, process.memoryUsage().heapUsed);
  }
  const split = Math.floor(samples.length / 2);
  const first = latencyStats(samples.slice(0, split));
  const second = latencyStats(samples.slice(split));
  return {
    cycles,
    cycle: latencyStats(samples),
    first_half: first,
    second_half: second,
    second_to_first: Number((second.p50_ms / Math.max(first.p50_ms, 0.001)).toFixed(3)),
    rss_before_bytes: rssBefore,
    rss_after_bytes: rss,
    heap_before_bytes: heapBefore,
    heap_after_bytes: heap,
    resources_before: resourcesBefore,
    resources_after: activeResourceCount(),
    listeners_before: listenersBefore,
    listeners_after: processListenerCount(),
  };
}

function activeResourceCount(): number {
  const listed = process.getActiveResourcesInfo?.();
  return listed?.length ?? 0;
}

function processListenerCount(): number {
  return process.eventNames().reduce((sum, name) => sum + process.listenerCount(name), 0);
}
