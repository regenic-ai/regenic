const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureDurableRecovery } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [64, 256, 1_024] : [32]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureDurableRecovery(streams, { samples, warmup }));
  }
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-durable-recovery",
    workload: { streams: sizes, samples, warmup, profile },
    measurements: {
      points,
      cursors_lost: last.cursors_lost,
      held_lease_stolen: last.held_lease_stolen,
      control_present: last.control_present,
    },
    limitations: [
      "Closes SqliteAuthorityStore and opens a new one on the same file. Does not kill an OS process.",
      "Settled cursors must keep their values and versions. One unsettled lease must reject a second owner.",
      "A stream that was never written must stay absent.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
