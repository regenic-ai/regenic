import { measureSamples, throughputPerSecond, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  InProcessConnectorInvoker,
  MemorySyncStore,
  SyncEngine,
  validateIngestBatch,
  type PollResult,
} from "@regenic/domain";
import {
  BENCH_NOW,
  BenchmarkThrottleError,
  pollCursor,
  pollingConnector,
} from "./source";

export interface IngestMeasurement {
  streams: number;
  records_per_page: number;
  pages_per_stream: number;
  ingest: LatencyStats;
  accepted: number;
  throttled: number;
  invalid: number;
  records_per_second: number;
  control_accepted: number;
}

export async function measureIngest(
  streams: number,
  options: SampleOptions & {
    recordsPerPage: number;
    pagesPerStream: number;
    throttleEvery?: number;
  },
): Promise<IngestMeasurement> {
  const ingest = await measureSamples(
    () => pullAll(streams, options),
    options,
  );
  const control = await pullAll(streams, { ...options, recordsPerPage: 0, throttleEvery: 0 });
  const expected = streams * options.pagesPerStream * options.recordsPerPage;
  return {
    streams,
    records_per_page: options.recordsPerPage,
    pages_per_stream: options.pagesPerStream,
    ingest: ingest.latency,
    accepted: ingest.last.accepted,
    throttled: ingest.last.throttled,
    invalid: ingest.last.invalid,
    records_per_second: throughputPerSecond(expected, ingest.latency.mean_ms),
    control_accepted: control.accepted,
  };
}

async function pullAll(
  streams: number,
  options: {
    recordsPerPage: number;
    pagesPerStream: number;
    throttleEvery?: number;
  },
): Promise<{ accepted: number; throttled: number; invalid: number }> {
  const store = new MemorySyncStore();
  const engine = new SyncEngine(store, { now: () => BENCH_NOW });
  const invoker = new InProcessConnectorInvoker(pollingConnector({
    recordsPerPage: options.recordsPerPage,
    pagesPerStream: options.pagesPerStream,
    throttleEvery: options.throttleEvery,
  }));
  let accepted = 0;
  let throttled = 0;
  let invalid = 0;
  for (let index = 0; index < streams; index += 1) {
    const stream = `C${index}`;
    for (let page = 0; page < options.pagesPerStream; page += 1) {
      let result: PollResult;
      try {
        result = await invoker.poll(pollCursor(stream, page));
      } catch (error) {
        if (error instanceof BenchmarkThrottleError) {
          throttled += 1;
          continue;
        }
        throw error;
      }
      const checked = validateIngestBatch(result.batch);
      if (!checked.success) {
        invalid += 1;
        continue;
      }
      accepted += result.batch.records.length;
      await engine.rememberResult({
        installation_id: "install-1",
        stream_key: `channel:${stream}`,
        thread_id: `slack:${stream}`,
        older: page > 0,
        media: false,
        accepted_count: result.batch.records.length,
        quarantined_count: 0,
        has_more: result.has_more === true,
        next_live_cursor: result.next_cursor,
        poll_hint: result.poll_hint,
        cursor_kind: page > 0 ? "history" : "live",
        now: BENCH_NOW,
      });
    }
  }
  return { accepted, throttled, invalid };
}
