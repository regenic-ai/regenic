const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureConnectionWait } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.records, profile === "nightly" ? [4, 16, 64] : [4]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const records of sizes) {
    points.push(await measureConnectionWait(records, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-connection-wait",
    workload: { records: sizes, samples, warmup, profile },
    measurements: {
      points,
      api_p50_growth: Number(
        (last.api.p50_ms / Math.max(first.api.p50_ms, 0.001)).toFixed(3),
      ),
      accepted: last.accepted,
      control_rows: last.control_rows,
      connection_wait_ms: Math.max(...points.map((point) => point.connection_wait_ms)),
      writer_wait_ms: Math.max(...points.map((point) => point.writer_wait_ms)),
      exec_ms: last.exec_ms,
    },
    limitations: [
      "SqliteSplitAuthorityStore listInbox on a readonly connection while stallWriter holds the writer.",
      "connection_wait_ms and writer_wait_ms are the max across sizes and must stay at or under 5 ms while stallWriter holds the writer for 20 ms.",
      "exec_ms comes from processSyncMetrics on the split RPC and is recorded only.",
      "Does not start Nest or record HTTP from the compiled API.",
      "Control is listInbox after seed, before the writer stall.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
