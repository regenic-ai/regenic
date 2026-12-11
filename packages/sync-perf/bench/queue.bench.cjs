const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureQueue } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [1_000, 10_000, 100_000] : [256]);
const claimLimit = integerOption(options, "claim-limit", 32);
const overdueMs = integerOption(options, "overdue-ms", 5_000);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureQueue(streams, { samples, warmup, claimLimit, overdueMs }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-queue",
    workload: { streams: sizes, claim_limit: claimLimit, overdue_ms: overdueMs, samples, warmup, profile },
    measurements: {
      points,
      claim_p50_growth: Number((last.claim.p50_ms / Math.max(first.claim.p50_ms, 0.001)).toFixed(3)),
      lag_ms: last.lag_ms,
      lease_wait_ms: last.lease_wait_ms,
      lease_conflicts: last.lease_conflicts,
      control_lag_ms: last.control_lag_ms,
      control_conflicts: last.control_conflicts,
    },
    limitations: [
      "Enqueues in-memory live work due at T0, claims after overdue_ms, and records work_queue_lag_ms.",
      "lease_conflicts is one dual acquireLease on a held stream; control skips that pair.",
      "Does not open SQLite or kill a worker process.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
