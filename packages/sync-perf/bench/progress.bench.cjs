const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureSyncProgress } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [32, 128, 512] : [32]);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureSyncProgress(streams, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-progress",
    workload: { streams: sizes, samples, warmup, profile },
    measurements: {
      points,
      scan_p50_growth: Number(
        (last.scan.p50_ms / Math.max(first.scan.p50_ms, 0.001)).toFixed(3),
      ),
      remaining_streams: last.remaining_streams,
      eta_low_ms: last.eta_low_ms,
      eta_high_ms: last.eta_high_ms,
      control_remaining: last.control_remaining,
      control_eta: last.control_eta,
    },
    limitations: [
      "summarizeSyncProgress plus estimateSyncReadiness on an in-memory catalog.",
      "ETA is a low/high millisecond range from remaining streams; never a percentage of records.",
      "Empty catalog is the control and must have remaining 0 and eta null.",
      "Does not run a live poller, Nest, or the 10,000-stream soak.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
