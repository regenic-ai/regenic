const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureLiveFreshness } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [8, 32, 128] : [8]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);
const records = integerOption(options, "records", 4);
const ageMs = integerOption(options, "age-ms", 15_000);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureLiveFreshness(streams, { samples, warmup, records, ageMs }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-live-freshness",
    workload: { streams: sizes, samples, warmup, records, age_ms: ageMs, profile },
    measurements: {
      points,
      scan_p50_growth: Number(
        (last.scan.p50_ms / Math.max(first.scan.p50_ms, 0.001)).toFixed(3),
      ),
      freshness_ms: last.freshness_ms,
      control_freshness_ms: last.control_freshness_ms,
      accepted: last.accepted,
    },
    limitations: [
      "Ingests SQLite pages, advances memoryClock, then records freshness_ms as now minus ingest time.",
      "Does not run a live connector poller or the 60s production SLO on wall-clock time.",
      "Control is estimateSyncReadiness with no series.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
