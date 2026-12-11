const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePlanner } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [1_000, 10_000, 100_000] : [1_000]);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);
const claimLimit = integerOption(options, "claim-limit", 32);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measurePlanner(streams, { samples, warmup, claimLimit }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-planner",
    workload: { streams: sizes, samples, warmup, claim_limit: claimLimit, profile },
    measurements: {
      points,
      plan_p50_growth: Number((last.plan.p50_ms / Math.max(first.plan.p50_ms, 0.001)).toFixed(3)),
      control_streams: first.streams,
    },
    limitations: [
      "Measures planDueSyncWork and an in-memory enqueue-then-claim path.",
      "Does not poll a connector, ingest records, or open SQLite.",
      "Claim samples rebuild the memory store so leases are not reused across samples.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
