const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureHostBoundary } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.checks, profile === "nightly" ? [64, 256, 1_024] : [32]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const checks of sizes) {
    points.push(await measureHostBoundary(checks, { samples, warmup }));
  }
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-host-boundary",
    workload: { checks: sizes, samples, warmup, profile },
    measurements: {
      points,
      protocol_rejected: last.protocol_rejected,
      protocol_missed: last.protocol_missed,
      timeouts: last.timeouts,
      tail_errors: last.tail_errors,
      control_tail_errors: last.control_tail_errors,
    },
    limitations: [
      "The child calls assertConnectorRequestEnvelope. It is not the DSH connector-host bridge.",
      "The hang deadline is the bench client. ConnectorRunner timeout_ms stays on bench:timeout.",
      "push_tail_errors comes from asConnectorHost live push when a poll ignores the caller until the tail aborts it.",
      "An immediate empty poll is the control and must record no tail error.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
