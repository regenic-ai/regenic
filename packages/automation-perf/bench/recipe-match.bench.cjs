const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureRecipeMatch } = require("../dist");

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
    points.push(await measureRecipeMatch(recipes, subjects, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "recipe-match",
    workload: { recipes: sizes, subjects, samples, warmup, profile },
    measurements: {
      points,
      match_p50_growth: Number((last.match.p50_ms / Math.max(first.match.p50_ms, 0.001)).toFixed(3)),
      recipes_scanned_per_second: last.recipes_scanned_per_second,
      control_hits: last.control_hits,
    },
    limitations: [
      "Measures matchRecipe over in-memory recipes and subjects.",
      "Does not enqueue work items, start executors, or write back.",
      "Control recipes target a thread no subject uses.",
      "recipes_scanned_per_second counts recipe-subject pairs over the mean match time. The lane gates the p50 curve.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
