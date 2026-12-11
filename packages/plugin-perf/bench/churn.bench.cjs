const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePluginChurn } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.cycles, profile === "nightly" ? [50, 200, 800] : [40]);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const cycles of sizes) {
    points.push(await measurePluginChurn(cycles));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "plugin-churn",
    workload: { cycles: sizes, profile },
    measurements: {
      points,
      cycle_p50_growth: Number((last.cycle.p50_ms / Math.max(first.cycle.p50_ms, 0.001)).toFixed(3)),
      second_to_first: last.second_to_first,
      heap_after_bytes: last.heap_after_bytes,
      resources_after: last.resources_after,
      listeners_after: last.listeners_after,
    },
    limitations: [
      "Measures createHost, plugin(), and dispose() in a tight loop.",
      "Does not load market tarballs or watch a plugin directory.",
      "RSS, heap, active resources, and process listeners are recorded but not gated.",
      "cycle_p50_growth and second_to_first are max-gated at 4.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
