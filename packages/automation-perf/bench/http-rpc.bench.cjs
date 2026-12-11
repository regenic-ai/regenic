const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureHttpRpc } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.items, profile === "nightly" ? [8, 16, 32] : [4]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const items of sizes) {
    points.push(await measureHttpRpc(items, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-http-rpc",
    workload: { items: sizes, samples, warmup, profile },
    measurements: {
      points,
      start_p50_growth: Number((last.start.p50_ms / Math.max(first.start.p50_ms, 0.001)).toFixed(3)),
      started: last.started,
    },
    limitations: [
      "Measures createHttpTaskExecutor.start against a local fake HTTP child.",
      "The child returns completed immediately; model time is not included.",
      "Does not run the API host, pin a connector installation, or speak JSON-RPC over stdio.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
