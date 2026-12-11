const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureSlotWait } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [4, 8, 16] : [4]);
const slots = integerOption(options, "slots", 1);
const pageLatencyMs = integerOption(options, "page-latency-ms", 2, 0);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureSlotWait(streams, { samples, warmup, slots, pageLatencyMs }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-slot-wait",
    workload: { streams: sizes, slots, page_latency_ms: pageLatencyMs, samples, warmup, profile },
    measurements: {
      points,
      wait_p50_growth: Number((last.wait.p50_ms / Math.max(first.wait.p50_ms, 0.001)).toFixed(3)),
      wait_ms: last.wait_ms,
      accepted: last.accepted,
      control_accepted: last.control_accepted,
    },
    limitations: [
      "In-process slot limiter records connector_slot_wait_ms while polls share N slots.",
      "Does not use the Feishu CLI slot snapshot or a remote connector.",
      "Control gives every stream its own slot.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
