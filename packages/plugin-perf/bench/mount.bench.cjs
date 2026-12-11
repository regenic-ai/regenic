const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePluginMount } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.plugins, profile === "nightly" ? [1, 10, 50] : [8]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const plugins of sizes) {
    points.push(await measurePluginMount(plugins, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "plugin-mount",
    workload: { plugins: sizes, samples, warmup, profile },
    measurements: {
      points,
      independent_p50_growth: Number(
        (last.independent.p50_ms / Math.max(first.independent.p50_ms, 0.001)).toFixed(3),
      ),
      chain_p50_growth: Number(
        (last.chain.p50_ms / Math.max(first.chain.p50_ms, 0.001)).toFixed(3),
      ),
      chain_to_independent: last.chain_to_independent,
      last_ready_ms: last.last_ready_ms,
      control_p50_ms: last.control.p50_ms,
    },
    limitations: [
      "Measures createHost, plugin(), and dispose() with in-process noop plugins.",
      "Does not load market tarballs, watch a plugin directory, or start connector subprocesses.",
      "Inject chains are mounted source-first so apply() runs during plugin(); last_ready_ms is the last link.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
