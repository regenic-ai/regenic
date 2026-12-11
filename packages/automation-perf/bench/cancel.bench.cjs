const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureCancel } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.items, profile === "nightly" ? [32, 128, 512] : [32]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const items of sizes) {
    points.push(await measureCancel(items, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-cancel",
    workload: { items: sizes, samples, warmup, profile },
    measurements: {
      points,
      cancel_p50_growth: Number((last.cancel.p50_ms / Math.max(first.cancel.p50_ms, 0.001)).toFixed(3)),
      notified: last.notified,
      control_notified: last.control_notified,
    },
    limitations: [
      "Measures cancelWorkRun plus TaskExecutor.cancel on an in-process fake that is already running.",
      "Does not abort a child process or wait on a host executor.",
      "Control updates run status without calling executor.cancel.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
