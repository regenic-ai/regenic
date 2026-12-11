const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureAdmissionWait } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.items, profile === "nightly" ? [8, 32, 64] : [8]);
const maxConcurrent = integerOption(options, "max-concurrent", 2);
const runMs = integerOption(options, "run-ms", 1, 0);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const items of sizes) {
    points.push(await measureAdmissionWait(items, { samples, warmup, maxConcurrent, runMs }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-wait",
    workload: {
      items: sizes,
      max_concurrent: maxConcurrent,
      run_ms: runMs,
      samples,
      warmup,
      profile,
    },
    measurements: {
      points,
      wait_p50_growth: Number((last.wait.p50_ms / Math.max(first.wait.p50_ms, 0.001)).toFixed(3)),
      started: last.started,
      control_started: last.control_started,
      queue_p50_ms: last.queue_p50_ms,
      control_queue_p50_ms: last.control_queue_p50_ms,
    },
    limitations: [
      "Queues delayed fake executor starts behind max_concurrent slots.",
      "Delay is setTimeout, not model time or an HTTP child.",
      "Control admits every item at once (slots = items).",
      "wait is the repeated wall time of the whole queue. queue_p50_ms is the last run's per-item slot delay, so the queue-position staircase is not scored as sample noise.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
