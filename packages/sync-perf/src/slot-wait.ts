import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  InProcessConnectorInvoker,
  SyncMetricsRegistry,
  validateIngestBatch,
} from "@regenic/domain";
import { pollCursor, pollingConnector } from "./source";

export interface SlotWaitMeasurement {
  streams: number;
  slots: number;
  wait: LatencyStats;
  wait_ms: number;
  accepted: number;
  control_wait: LatencyStats;
  control_accepted: number;
}

export async function measureSlotWait(
  streams: number,
  options: SampleOptions & {
    slots: number;
    recordsPerPage?: number;
    pagesPerStream?: number;
    pageLatencyMs?: number;
  },
): Promise<SlotWaitMeasurement> {
  const recordsPerPage = options.recordsPerPage ?? 1;
  const pagesPerStream = options.pagesPerStream ?? 1;
  const pageLatencyMs = options.pageLatencyMs ?? 2;
  const wait = await measureSamples(
    () => pollWithSlots(streams, options.slots, recordsPerPage, pagesPerStream, pageLatencyMs),
    options,
  );
  const control = await measureSamples(
    () => pollWithSlots(streams, streams, recordsPerPage, pagesPerStream, pageLatencyMs),
    options,
  );
  return {
    streams,
    slots: options.slots,
    wait: wait.latency,
    wait_ms: wait.last.wait_ms,
    accepted: wait.last.accepted,
    control_wait: control.latency,
    control_accepted: control.last.accepted,
  };
}

async function pollWithSlots(
  streams: number,
  slots: number,
  recordsPerPage: number,
  pagesPerStream: number,
  pageLatencyMs: number,
): Promise<{ accepted: number; wait_ms: number }> {
  const limiter = new SlotLimiter(Math.max(1, slots));
  const metrics = new SyncMetricsRegistry();
  const invoker = new InProcessConnectorInvoker(pollingConnector({
    recordsPerPage,
    pagesPerStream,
    pageLatencyMs,
  }));
  const jobs = Array.from({ length: streams }, (_, index) =>
    pollStream(invoker, limiter, metrics, `C${index}`, pagesPerStream),
  );
  const accepted = (await Promise.all(jobs)).reduce((sum, count) => sum + count, 0);
  const series = metrics.snapshot().find((row) => row.name === "connector_slot_wait_ms");
  return { accepted, wait_ms: series?.max ?? 0 };
}

async function pollStream(
  invoker: InProcessConnectorInvoker,
  limiter: SlotLimiter,
  metrics: SyncMetricsRegistry,
  stream: string,
  pages: number,
): Promise<number> {
  let accepted = 0;
  for (let page = 0; page < pages; page += 1) {
    const waited = await limiter.acquire();
    metrics.record({
      name: "connector_slot_wait_ms",
      value: waited,
      labels: { source: "bench", lane: "live" },
    });
    try {
      const result = await invoker.poll(pollCursor(stream, page));
      const checked = validateIngestBatch(result.batch);
      if (checked.success) accepted += result.batch.records.length;
    } finally {
      limiter.release();
    }
  }
  return accepted;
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
