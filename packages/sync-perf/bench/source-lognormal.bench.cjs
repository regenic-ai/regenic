const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureSourcePoll } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [2, 8, 16] : [2]);
const recordsPerPage = integerOption(options, "records-per-page", 1);
const pagesPerStream = integerOption(options, "pages-per-stream", 2);
const pageLatencyMs = integerOption(options, "page-latency-ms", 2, 0);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureSourcePoll(streams, {
      samples,
      warmup,
      recordsPerPage,
      pagesPerStream,
      pageLatencyMs,
      latencyShape: "lognormal",
      latencySigma: 0.5,
    }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-source-lognormal",
    workload: {
      streams: sizes,
      records_per_page: recordsPerPage,
      pages_per_stream: pagesPerStream,
      page_latency_ms: pageLatencyMs,
      latency_shape: "lognormal",
      latency_sigma: 0.5,
      samples,
      warmup,
      profile,
    },
    measurements: {
      points,
      poll_p50_growth: Number((last.poll.p50_ms / Math.max(first.poll.p50_ms, 0.001)).toFixed(3)),
      accepted: last.accepted,
      control_accepted: last.control_accepted,
    },
    limitations: [
      "Injects a seeded log-normal delay around page_latency_ms on the in-process fake poller.",
      "Does not model a remote 429 or a live connector poller.",
      "Control is the same poll with page_latency_ms at zero.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
