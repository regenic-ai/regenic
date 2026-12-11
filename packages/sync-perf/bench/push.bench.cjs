const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePushIngest } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.batches, profile === "nightly" ? [16, 64, 256] : [8]);
const events = integerOption(options, "events", 2);
const lagMs = integerOption(options, "lag-ms", 15_000);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const batches of sizes) {
    points.push(await measurePushIngest(batches, { samples, warmup, events, lagMs }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-push",
    workload: { batches: sizes, events, lag_ms: lagMs, samples, warmup, profile },
    measurements: {
      points,
      ack_p50_growth: Number((last.ack.p50_ms / Math.max(first.ack.p50_ms, 0.001)).toFixed(3)),
      accepted: last.accepted,
      replay_duplicates: last.replay_duplicates,
      backpressure: last.backpressure,
      ack_latency_ms: last.ack_latency_ms,
      push_lag_ms: last.push_lag_ms,
      control_accepted: last.control_accepted,
    },
    limitations: [
      "PushIngestGate over MemoryAuthorityStore and MemoryBlobStore; not Nest HTTP.",
      "Replay of the last batch is the control and must be all duplicates.",
      "backpressure is one overflow submit against max_pending=1.",
      "push_lag_ms is injected-clock age since last ack, not a live poller SLO.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
