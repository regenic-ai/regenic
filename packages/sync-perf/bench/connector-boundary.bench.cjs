const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureConnectorBoundary } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [4, 8, 16] : [2]);
const recordsPerPage = integerOption(options, "records-per-page", 2);
const pagesPerStream = integerOption(options, "pages-per-stream", 1);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureConnectorBoundary(streams, {
      samples,
      warmup,
      recordsPerPage,
      pagesPerStream,
    }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-connector-boundary",
    workload: {
      streams: sizes,
      records_per_page: recordsPerPage,
      pages_per_stream: pagesPerStream,
      samples,
      warmup,
      profile,
    },
    measurements: {
      points,
      subprocess_p50_growth: Number(
        (last.subprocess.p50_ms / Math.max(first.subprocess.p50_ms, 0.001)).toFixed(3),
      ),
      overhead_p50_ms: last.overhead_p50_ms,
    },
    limitations: [
      "Compares InProcessConnectorInvoker.poll with a stdio JSON-RPC child of the same fake poller.",
      "The child is not a market connector or the production connector-host adapter.",
      "Overhead is subprocess p50 minus embedded p50 for the same page count.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
