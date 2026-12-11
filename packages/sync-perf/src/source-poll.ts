import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { InProcessConnectorInvoker, validateIngestBatch, type PollResult } from "@regenic/domain";
import { BenchmarkPollError, BenchmarkThrottleError, pollCursor, pollingConnector } from "./source";

export interface SourcePollMeasurement {
  streams: number;
  page_latency_ms: number;
  latency_shape: "fixed" | "lognormal";
  poll: LatencyStats;
  accepted: number;
  errors: number;
  throttled: number;
  control_poll: LatencyStats;
  control_accepted: number;
  control_errors: number;
}

export async function measureSourcePoll(
  streams: number,
  options: SampleOptions & {
    recordsPerPage: number;
    pagesPerStream: number;
    pageLatencyMs?: number;
    latencyShape?: "fixed" | "lognormal";
    latencySigma?: number;
    errorEvery?: number;
    throttleEvery?: number;
  },
): Promise<SourcePollMeasurement> {
  const pageLatencyMs = options.pageLatencyMs ?? 0;
  const latencyShape = options.latencyShape ?? "fixed";
  const poll = await measureSamples(
    () => pullAll(streams, { ...options, pageLatencyMs, latencyShape }),
    options,
  );
  const control = await measureSamples(
    () => pullAll(streams, {
      ...options,
      pageLatencyMs: 0,
      errorEvery: 0,
      throttleEvery: 0,
      latencyShape: "fixed",
    }),
    options,
  );
  return {
    streams,
    page_latency_ms: pageLatencyMs,
    latency_shape: latencyShape,
    poll: poll.latency,
    accepted: poll.last.accepted,
    errors: poll.last.errors,
    throttled: poll.last.throttled,
    control_poll: control.latency,
    control_accepted: control.last.accepted,
    control_errors: control.last.errors,
  };
}

async function pullAll(
  streams: number,
  options: {
    recordsPerPage: number;
    pagesPerStream: number;
    pageLatencyMs?: number;
    latencyShape?: "fixed" | "lognormal";
    latencySigma?: number;
    errorEvery?: number;
    throttleEvery?: number;
  },
): Promise<{ accepted: number; errors: number; throttled: number }> {
  const invoker = new InProcessConnectorInvoker(pollingConnector({
    recordsPerPage: options.recordsPerPage,
    pagesPerStream: options.pagesPerStream,
    pageLatencyMs: options.pageLatencyMs,
    latencyShape: options.latencyShape,
    latencySigma: options.latencySigma,
    errorEvery: options.errorEvery,
    throttleEvery: options.throttleEvery,
  }));
  let accepted = 0;
  let errors = 0;
  let throttled = 0;
  for (let index = 0; index < streams; index += 1) {
    const stream = `C${index}`;
    for (let page = 0; page < options.pagesPerStream; page += 1) {
      let result: PollResult;
      try {
        result = await invoker.poll(pollCursor(stream, page));
      } catch (error) {
        if (error instanceof BenchmarkPollError) {
          errors += 1;
          continue;
        }
        if (error instanceof BenchmarkThrottleError) {
          throttled += 1;
          continue;
        }
        throw error;
      }
      const checked = validateIngestBatch(result.batch);
      if (!checked.success) continue;
      accepted += result.batch.records.length;
    }
  }
  return { accepted, errors, throttled };
}
