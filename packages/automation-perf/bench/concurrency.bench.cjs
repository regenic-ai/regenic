const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureConcurrency } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.items, profile === "nightly" ? [64, 256, 1_000] : [64]);
const maxConcurrent = integerOption(options, "max-concurrent", 8);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const items of sizes) {
    points.push(await measureConcurrency(items, { samples, warmup, maxConcurrent }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-concurrency",
    workload: { items: sizes, max_concurrent: maxConcurrent, samples, warmup, profile },
    measurements: {
      points,
      admit_p50_growth: Number((last.admit.p50_ms / Math.max(first.admit.p50_ms, 0.001)).toFixed(3)),
      admitted: last.admitted,
      control_admitted: last.control_admitted,
    },
    limitations: [
      "Measures recipeHasStartCapacity over in-memory work items.",
      "Does not start executors or persist occupancy in a work store.",
      "Control recipes omit max_concurrent and admit every item.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
