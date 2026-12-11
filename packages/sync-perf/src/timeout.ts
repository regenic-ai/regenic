import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  ConnectorRunner,
  InProcessConnectorInvoker,
  MemoryConnectorRuntimeStore,
  SyncMetricsRegistry,
  isDeadlineExceeded,
  type IngestBatch,
  type IngestSubmissionResult,
} from "@regenic/domain";
import { BENCH_CONNECTOR, BENCH_NOW, BENCH_ORG, pollCursor, pollingConnector } from "./source";

const LEASE_MS = 30_000;

export interface PollTimeoutMeasurement {
  pages: number;
  timeout_ms: number;
  page_latency_ms: number;
  timeout: LatencyStats;
  timed_out: number;
  completed: number;
  source_poll_ms: number;
  control_timed_out: number;
  control_completed: number;
}

export async function measurePollTimeout(
  pages: number,
  options: SampleOptions & {
    timeoutMs: number;
    pageLatencyMs: number;
    controlTimeoutMs: number;
  },
): Promise<PollTimeoutMeasurement> {
  if (!Number.isSafeInteger(pages) || pages < 1) {
    throw new Error("Poll timeout measurement needs at least one page");
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error("Poll timeout measurement needs a positive timeout_ms");
  }
  if (!Number.isFinite(options.pageLatencyMs) || options.pageLatencyMs <= options.timeoutMs) {
    throw new Error("Poll timeout measurement needs page_latency_ms greater than timeout_ms");
  }
  const timeout = await measureSamples(
    () => runTimed(pages, options.timeoutMs, options.pageLatencyMs),
    options,
  );
  const control = await runTimed(pages, options.controlTimeoutMs, 0);
  return {
    pages,
    timeout_ms: options.timeoutMs,
    page_latency_ms: options.pageLatencyMs,
    timeout: timeout.latency,
    timed_out: timeout.last.timed_out,
    completed: timeout.last.completed,
    source_poll_ms: timeout.last.source_poll_ms,
    control_timed_out: control.timed_out,
    control_completed: control.completed,
  };
}

async function runTimed(
  pages: number,
  timeoutMs: number,
  pageLatencyMs: number,
): Promise<{ timed_out: number; completed: number; source_poll_ms: number }> {
  const runtime = new MemoryConnectorRuntimeStore();
  await runtime.createInstallation({
    id: BENCH_CONNECTOR,
    org_id: BENCH_ORG,
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: BENCH_NOW,
  });
  const metrics = new SyncMetricsRegistry();
  const runner = new ConnectorRunner(
    new InProcessConnectorInvoker(pollingConnector({
      recordsPerPage: 1,
      pagesPerStream: 1,
      pageLatencyMs,
    })),
    { ingest: skipPersist },
    runtime,
    () => new Date().toISOString(),
    undefined,
    metrics,
  );
  let timedOut = 0;
  let completed = 0;
  for (let index = 0; index < pages; index += 1) {
    const stream = `T${index}`;
    try {
      const result = await runner.poll({
        installation_id: BENCH_CONNECTOR,
        stream_key: `channel:${stream}`,
        lease_owner: "sync-perf",
        lease_duration_ms: LEASE_MS,
        timeout_ms: timeoutMs,
        cursor: pollCursor(stream, 0).value,
      });
      if (result.status === "completed") {
        completed += 1;
      }
    } catch (error) {
      if (!isDeadlineExceeded(error)) {
        throw error;
      }
      timedOut += 1;
    }
  }
  return {
    timed_out: timedOut,
    completed,
    source_poll_ms: lastMs(metrics),
  };
}

async function skipPersist(input: unknown): Promise<IngestSubmissionResult> {
  const batch = input as IngestBatch;
  return {
    valid: true,
    connector_id: batch.connector_id,
    delivery_id: batch.delivery_id,
    records: [],
  };
}

function lastMs(metrics: SyncMetricsRegistry): number {
  const series = metrics.snapshot().find((row) => row.name === "source_poll_ms");
  return series?.last ?? 0;
}
