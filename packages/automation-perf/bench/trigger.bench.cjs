const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureTrigger } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.recipes, profile === "nightly" ? [10, 100, 1_000] : [64]);
const subjects = integerOption(options, "subjects", 64);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const recipes of sizes) {
    points.push(await measureTrigger(recipes, subjects, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-trigger",
    workload: { recipes: sizes, subjects, samples, warmup, profile },
    measurements: {
      points,
      trigger_p50_growth: Number((last.trigger.p50_ms / Math.max(first.trigger.p50_ms, 0.001)).toFixed(3)),
      match_ms: last.match_ms,
      open_ms: last.open_ms,
      control_opened: last.control_opened,
    },
    limitations: [
      "Measures selectRecipeForSubject and openOrUpdateWorkItem in memory.",
      "match_ms is recipe select; open_ms is work-item open. Does not start an executor or write back.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
