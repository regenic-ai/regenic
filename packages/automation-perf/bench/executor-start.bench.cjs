const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureExecutorStart } = require("../dist");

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
    points.push(await measureExecutorStart(items, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-executor-start",
    workload: { items: sizes, samples, warmup, profile },
    measurements: {
      points,
      start_p50_growth: Number((last.start.p50_ms / Math.max(first.start.p50_ms, 0.001)).toFixed(3)),
      control_started: last.control_started,
      control_missing: last.control_missing,
    },
    limitations: [
      "Measures MemoryExecutorRegistry lookup and an in-process fake TaskExecutor.start.",
      "Does not spawn a JSON-RPC child, talk to the API, or include model time.",
      "Control uses an unregistered executor_type and records failedWorkStart.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
