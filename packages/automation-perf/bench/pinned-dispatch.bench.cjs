const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePinnedDispatch } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.items, profile === "nightly" ? [64, 256, 1024] : [64]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const items of sizes) {
    points.push(await measurePinnedDispatch(items, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-pinned-dispatch",
    workload: { items: sizes, samples, warmup, profile },
    measurements: {
      points,
      dispatch_p50_growth: Number(
        (last.dispatch.p50_ms / Math.max(first.dispatch.p50_ms, 0.001)).toFixed(3),
      ),
      dispatched: last.dispatched,
      control_dispatched: last.control_dispatched,
      duplicate_writebacks: last.duplicate_writebacks,
    },
    limitations: [
      "Looks up LocalExecutorPluginRegistry.forSource then starts an in-process fake executor.",
      "Does not pin a connector installation in the API or spawn a local agent.",
      "Control is the same dispatch with no plugin registered.",
      "duplicate_writebacks must stay zero.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
