const { mkdir } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { benchEnvironment, measureRankedScope, openSearchCorpus, rankedScopeReport } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const defaultSizes = profile === "nightly" ? [2_048, 8_192, 32_768] : [2_048];
const sizes = integerList(options.events, defaultSizes, 2);
const threadEvents = integerOption(options, "thread-events", 200);
const dimensions = integerOption(options, "dimensions", 64);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);
const limit = integerOption(options, "limit", 10);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const directory = options.directory
    ? resolve(options.directory)
    : await mkdirTemporary();
  const reports = [];
  for (const events of sizes) {
    const corpusDirectory = join(directory, `events-${events}`);
    await mkdir(corpusDirectory, { recursive: true });
    const corpus = await openSearchCorpus({
      directory: corpusDirectory,
      events,
      dimensions,
      threadEvents,
    });
    try {
      const measurement = await measureRankedScope(corpus, {
        samples,
        warmup,
        limit,
        broadTime: true,
        commonTerm: true,
      });
      reports.push(rankedScopeReport({
        environment: benchEnvironment(),
        events,
        threadEvents,
        dimensions,
        measurement,
      }));
    } finally {
      await corpus.close();
    }
  }
  const points = reports.map((report) => ({
    events: report.workload.events,
    lexical_p50_ms: report.measurements.thread.lexical.latency.p50_ms,
    vector_p50_ms: report.measurements.thread.vector.latency.p50_ms,
  }));
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "ranked-scope",
    environment: benchEnvironment(),
    workload: {
      events: sizes,
      thread_events: threadEvents,
      dimensions,
      warmup,
      samples,
      limit,
      ...(profile ? { profile } : {}),
    },
    measurements: {
      points,
      lexical_p50_growth: Number((last.lexical_p50_ms / Math.max(first.lexical_p50_ms, 0.001)).toFixed(3)),
      vector_p50_growth: Number((last.vector_p50_ms / Math.max(first.vector_p50_ms, 0.001)).toFixed(3)),
      lexical_scoped_to_unscoped: reports[0].measurements.lexical_scoped_to_unscoped,
      vector_scoped_to_unscoped: reports[0].measurements.vector_scoped_to_unscoped,
    },
    limitations: reports[0].limitations,
  }), options.output ? resolve(options.output) : undefined);
}

async function mkdirTemporary() {
  const { mkdtemp } = require("node:fs/promises");
  return mkdtemp(join(tmpdir(), "regenic-search-perf-bench-"));
}
