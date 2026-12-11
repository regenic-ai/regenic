import type { BenchEnvironment } from "@regenic/bench-kit";
import { latencyRatio } from "@regenic/bench-kit";
import type { RankedScopeMeasurement } from "./measure";

export interface RankedScopeReport {
  schema_version: "1.0";
  benchmark: "ranked-scope";
  environment: BenchEnvironment;
  workload: {
    events: number;
    thread_events: number;
    dimensions: number;
    warmup: number;
    samples: number;
    limit: number;
  };
  measurements: RankedScopeMeasurement & {
    lexical_scoped_to_unscoped: number;
    vector_scoped_to_unscoped: number;
    switched_lexical_to_thread: number;
    switched_vector_to_thread: number;
  };
  limitations: string[];
}

export function rankedScopeReport(input: {
  environment: BenchEnvironment;
  events: number;
  threadEvents: number;
  dimensions: number;
  measurement: RankedScopeMeasurement;
}): RankedScopeReport {
  const measured = input.measurement;
  return {
    schema_version: "1.0",
    benchmark: "ranked-scope",
    environment: input.environment,
    workload: {
      events: input.events,
      thread_events: input.threadEvents,
      dimensions: input.dimensions,
      warmup: measured.warmup,
      samples: measured.samples,
      limit: measured.limit,
    },
    measurements: {
      ...measured,
      lexical_scoped_to_unscoped: latencyRatio(measured.thread.lexical.latency, measured.unscoped.lexical.latency),
      vector_scoped_to_unscoped: latencyRatio(measured.thread.vector.latency, measured.unscoped.vector.latency),
      switched_lexical_to_thread: latencyRatio(measured.switched_thread.lexical.latency, measured.thread.lexical.latency),
      switched_vector_to_thread: latencyRatio(measured.switched_thread.vector.latency, measured.thread.vector.latency),
    },
    limitations: [
      "Measures ranked lexical and vector queries directly. Embedding inference is not included.",
      "The broad time predicate is recorded and is not a pass/fail budget.",
      "thread-2 holds every event outside the measured thread. Compare thread-1 across corpus sizes.",
      "Synthetic events share one content hash and one chunk. This is not a WildChat quality run.",
      "alpha occurs only on the measured thread. report occurs on every event and has no pass/fail budget.",
      "zzzz_no_match_7f3a is the lexical control query and must return no matches.",
      "Vector width defaults to 64. Pass --dimensions 768 for the production embedding width.",
      "Unscoped vector search stops at 4096 nearest candidates, the sqlite-vec k limit.",
    ],
  };
}
