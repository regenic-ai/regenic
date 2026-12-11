import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  InProcessConnectorInvoker,
  SyncMetricsRegistry,
  validateIngestBatch,
  type PollResult,
} from "@regenic/domain";
import { pollCursor, pollingConnector } from "./source";
import { startStdioPollClient, type StdioPollClient } from "./stdio-poll";

export interface ConnectorBoundaryMeasurement {
  streams: number;
  records_per_page: number;
  pages_per_stream: number;
  embedded: LatencyStats;
  subprocess: LatencyStats;
  overhead_p50_ms: number;
  embedded_accepted: number;
  subprocess_accepted: number;
  subprocess_ms: number;
}

export async function measureConnectorBoundary(
  streams: number,
  options: SampleOptions & { recordsPerPage: number; pagesPerStream: number },
): Promise<ConnectorBoundaryMeasurement> {
  const embedded = await measureSamples(
    () => pollEmbedded(streams, options),
    options,
  );
  const client = startStdioPollClient(options);
  const metrics = new SyncMetricsRegistry();
  try {
    const subprocess = await measureSamples(
      () => pollSubprocess(client, streams, options, metrics),
      options,
    );
    const series = metrics.snapshot().find((row) => row.name === "connector_subprocess_ms");
    return {
      streams,
      records_per_page: options.recordsPerPage,
      pages_per_stream: options.pagesPerStream,
      embedded: embedded.latency,
      subprocess: subprocess.latency,
      overhead_p50_ms: Number(
        (subprocess.latency.p50_ms - embedded.latency.p50_ms).toFixed(3),
      ),
      embedded_accepted: embedded.last,
      subprocess_accepted: subprocess.last,
      subprocess_ms: series?.last ?? subprocess.latency.p50_ms,
    };
  } finally {
    await client.close();
  }
}

async function pollEmbedded(
  streams: number,
  options: { recordsPerPage: number; pagesPerStream: number },
): Promise<number> {
  const invoker = new InProcessConnectorInvoker(pollingConnector({
    recordsPerPage: options.recordsPerPage,
    pagesPerStream: options.pagesPerStream,
  }));
  return countAccepted(streams, options.pagesPerStream, (cursor) => invoker.poll(cursor));
}

async function pollSubprocess(
  client: StdioPollClient,
  streams: number,
  options: { recordsPerPage: number; pagesPerStream: number },
  metrics: SyncMetricsRegistry,
): Promise<number> {
  return countAccepted(streams, options.pagesPerStream, async (cursor) => {
    const started = performance.now();
    const result = await client.poll(cursor);
    metrics.record({
      name: "connector_subprocess_ms",
      value: performance.now() - started,
      labels: { source: "bench", lane: "live" },
    });
    return result;
  });
}

async function countAccepted(
  streams: number,
  pagesPerStream: number,
  poll: (cursor: ReturnType<typeof pollCursor>) => Promise<PollResult>,
): Promise<number> {
  let accepted = 0;
  for (let index = 0; index < streams; index += 1) {
    const stream = `C${index}`;
    for (let page = 0; page < pagesPerStream; page += 1) {
      const result = await poll(pollCursor(stream, page));
      const checked = validateIngestBatch(result.batch);
      if (!checked.success) {
        throw new Error("Benchmark poll returned an invalid ingest batch");
      }
      accepted += result.batch.records.length;
    }
  }
  return accepted;
}
