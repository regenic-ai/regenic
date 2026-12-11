const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureRenew } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [64, 256, 1024] : [64]);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureRenew(streams, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-renew",
    workload: { streams: sizes, samples, warmup, profile },
    measurements: {
      points,
      renew_p50_growth: Number(
        (last.renew.p50_ms / Math.max(first.renew.p50_ms, 0.001)).toFixed(3),
      ),
      renewed: last.renewed,
      renewal_errors: last.renewal_errors,
      control_renewed: last.control_renewed,
      control_errors: last.control_errors,
    },
    limitations: [
      "MemoryConnectorRuntimeStore acquireLease then renew ok / wrong owner / expired.",
      "Zero streams is the control and must renew nothing.",
      "Does not run ConnectorRunner, SQLite, or a live poller.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
