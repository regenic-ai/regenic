const { mkdir, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { benchEnvironment, measureRankedScope, openSearchCorpus, rankedScopeReport } = require("../dist");

const options = argumentsFor(process.argv.slice(2));
const sizes = numberList(options.events, [100_000]);
const threadEvents = numberOption(options, "thread-events", 200);
const dimensions = numberOption(options, "dimensions", 64);
const samples = numberOption(options, "samples", 5);
const warmup = numberOption(options, "warmup", 1);
const limit = numberOption(options, "limit", 10);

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
  const fixedThread = reports.map((report) => ({
    events: report.workload.events,
    lexical_p50_ms: report.measurements.thread.lexical.latency.p50_ms,
    vector_p50_ms: report.measurements.thread.vector.latency.p50_ms,
  }));
  const first = fixedThread[0];
  const last = fixedThread[fixedThread.length - 1];
  const output = `${JSON.stringify({
    schema_version: "1.0",
    benchmark: "ranked-scope-scale",
    fixed_thread_scale: {
      thread_events: threadEvents,
      points: fixedThread,
      lexical_p50_growth: Number((last.lexical_p50_ms / Math.max(first.lexical_p50_ms, 0.001)).toFixed(3)),
      vector_p50_growth: Number((last.vector_p50_ms / Math.max(first.vector_p50_ms, 0.001)).toFixed(3)),
    },
    reports,
  }, null, 2)}\n`;
  if (options.output) await writeFile(resolve(options.output), output);
  process.stdout.write(output);
}

async function mkdirTemporary() {
  const { mkdtemp } = require("node:fs/promises");
  return mkdtemp(join(tmpdir(), "regenic-search-perf-bench-"));
}

function argumentsFor(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    values[key] = value;
    index += 1;
  }
  return values;
}

function numberOption(options, name, fallback) {
  if (options[name] === undefined) return fallback;
  const value = Number(options[name]);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid --${name}`);
  return value;
}

function numberList(value, fallback) {
  if (value === undefined) return fallback;
  const numbers = value.split(",").map((item) => Number(item));
  if (numbers.some((item) => !Number.isSafeInteger(item) || item < 2 || item > 1_000_000)) {
    throw new Error("Invalid --events");
  }
  return numbers;
}
