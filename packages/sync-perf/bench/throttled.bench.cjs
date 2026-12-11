const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureThrottled } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [8, 32, 128] : [8]);
const recordsPerPage = integerOption(options, "records-per-page", 5);
const pagesPerStream = integerOption(options, "pages-per-stream", 2);
const throttleEvery = integerOption(options, "throttle-every", 4);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureThrottled(streams, {
      samples,
      warmup,
      recordsPerPage,
      pagesPerStream,
      throttleEvery,
    }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-throttled",
    workload: {
      streams: sizes,
      records_per_page: recordsPerPage,
      pages_per_stream: pagesPerStream,
      throttle_every: throttleEvery,
      samples,
      warmup,
      profile,
    },
    measurements: {
      points,
      ingest_p50_growth: Number((last.ingest.p50_ms / Math.max(first.ingest.p50_ms, 0.001)).toFixed(3)),
      throttled: last.throttled,
      accepted: last.accepted,
      invalid: last.invalid,
    },
    limitations: [
      "Same ingest path as bench:ingest with a deterministic every-Nth throttle.",
      "Does not model a remote 429, backoff, or live_rate ticks.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
