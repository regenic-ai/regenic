const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureFreshness } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [64, 256, 1_000] : [64]);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureFreshness(streams, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-freshness",
    workload: { streams: sizes, samples, warmup, profile },
    measurements: {
      points,
      scan_p50_growth: Number((last.scan.p50_ms / Math.max(first.scan.p50_ms, 0.001)).toFixed(3)),
      freshness_ms: last.freshness_ms,
      control_freshness_ms: last.control_freshness_ms,
    },
    limitations: [
      "Measures SyncMetricsRegistry.record of freshness_ms and estimateSyncReadiness.",
      "Age is a fixed 60s synthetic delta, not a live poll-to-now SLO.",
      "Does not serve API traffic while recording.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
