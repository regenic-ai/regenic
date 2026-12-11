const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureSyncRunCommands } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.work, profile === "nightly" ? [64, 256, 1024] : [64]);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const work of sizes) {
    points.push(await measureSyncRunCommands(work, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-run",
    workload: { work: sizes, samples, warmup, profile },
    measurements: {
      points,
      command_p50_growth: Number(
        (last.command.p50_ms / Math.max(first.command.p50_ms, 0.001)).toFixed(3),
      ),
      paused: last.paused,
      resumed: last.resumed,
      cancelled: last.cancelled,
      cancelled_work: last.cancelled_work,
      control_cancelled: last.control_cancelled,
      control_cancelled_work: last.control_cancelled_work,
    },
    limitations: [
      "MemoryConnectorRuntimeStore archive run pause then resume then cancel.",
      "Zero attached work is the control; the run still cancels and cancelled_work is 0.",
      "Does not run ConnectorRunner, Nest, or user-facing HTTP.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
