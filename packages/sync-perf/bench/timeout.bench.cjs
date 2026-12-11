const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePollTimeout } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.pages, profile === "nightly" ? [2, 4, 8] : [2]);
const timeoutMs = integerOption(options, "timeout-ms", 15);
const pageLatencyMs = integerOption(options, "page-latency-ms", 40);
const controlTimeoutMs = integerOption(options, "control-timeout-ms", 200);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const pages of sizes) {
    points.push(await measurePollTimeout(pages, {
      samples,
      warmup,
      timeoutMs,
      pageLatencyMs,
      controlTimeoutMs,
    }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-timeout",
    workload: {
      pages: sizes,
      timeout_ms: timeoutMs,
      page_latency_ms: pageLatencyMs,
      control_timeout_ms: controlTimeoutMs,
      samples,
      warmup,
      profile,
    },
    measurements: {
      points,
      timeout_p50_growth: Number(
        (last.timeout.p50_ms / Math.max(first.timeout.p50_ms, 0.001)).toFixed(3),
      ),
      timed_out: last.timed_out,
      completed: last.completed,
      source_poll_ms: last.source_poll_ms,
      control_timed_out: last.control_timed_out,
      control_completed: last.control_completed,
    },
    limitations: [
      "ConnectorRunner poll with timeout_ms shorter than injected page_latency_ms.",
      "Control is the same poll with no injected delay and a larger timeout_ms.",
      "Does not start Nest, a connector-host child, or a protocol-mismatch path.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
