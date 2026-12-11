const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureAttributeCandidates } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.recipes, profile === "nightly" ? [64, 256, 1_024] : [64]);
const changes = integerOption(options, "changes", 16);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const recipes of sizes) {
    points.push(await measureAttributeCandidates(recipes, { samples, warmup, changes }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-attribute-candidates",
    workload: { recipes: sizes, changes, samples, warmup, profile },
    measurements: {
      points,
      scan_p50_growth: Number(
        (last.scan.p50_ms / Math.max(first.scan.p50_ms, 0.001)).toFixed(3),
      ),
      candidates: last.candidates,
      attribute_automation_candidates: last.attribute_automation_candidates,
      control_candidates: last.control_candidates,
      max_cv: last.scan.cv,
      max_mad_ms: last.scan.mad_ms,
    },
    limitations: [
      "Filters and matches in-memory attribute_change recipes. Does not read Authority or boot Nest.",
      "One push recipe is the control and must produce zero candidates.",
      "attribute_automation_candidates records the pending change count on a local SyncMetricsRegistry, matching the API counter.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
