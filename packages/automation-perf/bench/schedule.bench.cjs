const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureSchedule } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.recipes, profile === "nightly" ? [100, 1_000, 10_000] : [128]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const recipes of sizes) {
    points.push(await measureSchedule(recipes, { samples, warmup, overdueMs: 5_000 }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-schedule",
    workload: { recipes: sizes, samples, warmup, overdue_ms: 5_000, profile },
    measurements: {
      points,
      scan_p50_growth: Number((last.scan.p50_ms / Math.max(first.scan.p50_ms, 0.001)).toFixed(3)),
      max_abs_drift_ms: last.max_abs_drift_ms,
      overdue_lag_p95_ms: last.overdue_lag_p95_ms,
      overdue_lag_max_ms: last.overdue_lag_max_ms,
      due_before: last.due_before,
    },
    limitations: [
      "Scans isPullDue on an injected clock. Wall time is not read.",
      "overdue_lag_ms is now minus next_run_at for due recipes; max_abs_drift_ms is next_run identity.",
      "Does not enqueue work items or start executors.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
