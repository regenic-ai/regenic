const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePushReconcile } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.watermarks, profile === "nightly" ? [64, 256, 1_024] : [32]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const watermarks of sizes) {
    points.push(await measurePushReconcile(watermarks, { samples, warmup }));
  }
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-push-reconcile",
    workload: { watermarks: sizes, samples, warmup, profile },
    measurements: {
      points,
      unpushed: last.unpushed,
      gaps_left: last.gaps_left,
      control_repushed: last.control_repushed,
      push_reconcile_ms: last.push_reconcile_ms,
    },
    limitations: [
      "Pages in-memory watermarks and re-pushes gaps through PushIngestGate.",
      "Does not call the API reconcilePush wrapper or a channel driver.",
      "push_reconcile_ms is recorded on a local SyncMetricsRegistry with the API labels.",
      "A caught-up install is the control and must re-push nothing.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
