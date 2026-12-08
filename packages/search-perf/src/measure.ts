import Database from "better-sqlite3";
import type { SearchCorpus } from "./corpus";
import { queryVector } from "./corpus";
import { peakRss } from "./environment";
import { latencyStats, type LatencyStats } from "./statistics";

export interface MeasureOptions {
  samples: number;
  warmup: number;
  limit: number;
  /** Record a predicate that matches the whole corpus. No budget is applied here. */
  broadTime?: boolean;
  /** Time the term present on every event. No budget is applied here. */
  commonTerm?: boolean;
}

export interface TimedRankedQuery {
  latency: LatencyStats;
  authorized_count: number;
  matched: string[];
}

export interface RankedScopeIdentity {
  lexical_filter_key: string;
  vector_filter_key: string;
  native_chunk_count: number;
}

export interface RankedScopeMeasurement {
  warmup: number;
  samples: number;
  limit: number;
  observed_process_peak_rss_bytes: number;
  scope_before: RankedScopeIdentity;
  scope_after: RankedScopeIdentity;
  unscoped: { lexical: TimedRankedQuery; vector: TimedRankedQuery };
  thread: { thread_id: string; lexical: TimedRankedQuery; vector: TimedRankedQuery };
  switched_thread: { thread_id: string; lexical: TimedRankedQuery; vector: TimedRankedQuery };
  broad_time?: { lexical: TimedRankedQuery; vector: TimedRankedQuery };
  common_term?: { unscoped: TimedRankedQuery; thread: TimedRankedQuery };
}

export async function measureRankedScope(
  corpus: SearchCorpus,
  options: MeasureOptions,
): Promise<RankedScopeMeasurement> {
  if (!Number.isSafeInteger(options.warmup) || options.warmup < 1
    || !Number.isSafeInteger(options.samples) || options.samples < 1) {
    throw new Error("Ranked scope measurement needs warmup and sample counts");
  }
  let rss = process.memoryUsage().rss;
  const unscoped = { lexical: await timeLexical(corpus, options, undefined), vector: await timeVector(corpus, options, undefined) };
  rss = peakRss(rss);
  const scopeBefore = readScope(corpus);
  const thread = {
    thread_id: "thread-1",
    lexical: await timeLexical(corpus, options, { thread_ids: ["thread-1"] }),
    vector: await timeVector(corpus, options, { thread_ids: ["thread-1"] }),
  };
  const switched = {
    thread_id: "thread-2",
    lexical: await timeLexical(corpus, options, { thread_ids: ["thread-2"] }),
    vector: await timeVector(corpus, options, { thread_ids: ["thread-2"] }),
  };
  const common = options.commonTerm
    ? {
      unscoped: await timeLexical(corpus, options, undefined, "report"),
      thread: await timeLexical(corpus, options, { thread_ids: ["thread-1"] }, "report"),
    }
    : undefined;
  const broad = options.broadTime
    ? {
      lexical: await timeLexical(corpus, options, { occurred_after: "2020-01-01T00:00:00.000Z" }),
      vector: await timeVector(corpus, options, { occurred_after: "2020-01-01T00:00:00.000Z" }),
    }
    : undefined;
  rss = peakRss(rss);
  return {
    warmup: options.warmup,
    samples: options.samples,
    limit: options.limit,
    observed_process_peak_rss_bytes: rss,
    scope_before: scopeBefore,
    scope_after: readScope(corpus),
    unscoped,
    thread,
    switched_thread: switched,
    ...(broad ? { broad_time: broad } : {}),
    ...(common ? { common_term: common } : {}),
  };
}

async function timeLexical(
  corpus: SearchCorpus,
  options: MeasureOptions,
  filters: { thread_ids?: string[]; occurred_after?: string } | undefined,
  query = "alpha",
): Promise<TimedRankedQuery> {
  const matchRanked = corpus.lexical.matchRanked;
  if (!matchRanked) throw new Error("Lexical index has no ranked search");
  const run = () => matchRanked.call(corpus.lexical, {
    org_id: corpus.orgId,
    authority_path: corpus.authorityPath,
    stamp: "search-perf:1",
    query,
    limit: options.limit,
    ...(filters ? { filters } : {}),
  });
  let last = await run();
  for (let index = 1; index < options.warmup; index += 1) last = await run();
  const samples: number[] = [];
  for (let index = 0; index < options.samples; index += 1) {
    const started = performance.now();
    last = await run();
    samples.push(performance.now() - started);
  }
  return {
    latency: latencyStats(samples),
    authorized_count: last.authorized_count,
    matched: last.matched.map((key) => key.event_id),
  };
}

async function timeVector(
  corpus: SearchCorpus,
  options: MeasureOptions,
  filters: { thread_ids?: string[]; occurred_after?: string } | undefined,
): Promise<TimedRankedQuery> {
  const matchRanked = corpus.vector.matchRanked;
  if (!matchRanked) throw new Error("Vector index has no ranked search");
  const run = () => matchRanked.call(corpus.vector, {
    org_id: corpus.orgId,
    generation: corpus.generation.id,
    authority_path: corpus.authorityPath,
    stamp: "search-perf:1",
    query_vector: queryVector(corpus.generation.model.dimensions),
    limit: options.limit,
    ...(filters ? { filters } : {}),
  });
  let last = await run();
  for (let index = 1; index < options.warmup; index += 1) last = await run();
  const samples: number[] = [];
  for (let index = 0; index < options.samples; index += 1) {
    const started = performance.now();
    last = await run();
    samples.push(performance.now() - started);
  }
  return {
    latency: latencyStats(samples),
    authorized_count: last.authorized_count,
    matched: last.matched.map((hit) => hit.event_id),
  };
}

function readScope(corpus: SearchCorpus): RankedScopeIdentity {
  const lexical = new Database(corpus.lexicalPath, { readonly: true });
  const vector = new Database(corpus.vectorPath, { readonly: true });
  try {
    const lexicalKey = lexical.prepare(
      "SELECT filter_key FROM context_lexical_ranked_scope WHERE singleton = 1",
    ).pluck().get();
    const vectorScope = vector.prepare(
      "SELECT filter_key, native_chunk_count FROM vector_ranked_scope WHERE singleton = 1",
    ).get() as { filter_key: string; native_chunk_count: number } | undefined;
    if (typeof lexicalKey !== "string" || !vectorScope) {
      throw new Error("Ranked scope was not built");
    }
    return {
      lexical_filter_key: lexicalKey,
      vector_filter_key: vectorScope.filter_key,
      native_chunk_count: vectorScope.native_chunk_count,
    };
  } finally {
    lexical.close();
    vector.close();
  }
}
