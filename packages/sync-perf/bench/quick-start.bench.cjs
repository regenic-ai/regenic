const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureQuickStart } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [64, 256, 512] : [64]);
const pageSize = integerOption(options, "page-size", 32);
const recordsPerPage = integerOption(options, "records-per-page", 1);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureQuickStart(streams, { samples, warmup, pageSize, recordsPerPage }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-quick-start",
    workload: {
      streams: sizes,
      page_size: pageSize,
      records_per_page: recordsPerPage,
      samples,
      warmup,
      profile,
    },
    measurements: {
      points,
      start_p50_growth: Number((last.start.p50_ms / Math.max(first.start.p50_ms, 0.001)).toFixed(3)),
      discovered: last.discovered,
      accepted: last.accepted,
      control_discovered: last.control_discovered,
    },
    limitations: [
      "Measures SyncEngine.refreshCatalog then the first in-process live poll per stream.",
      "Starts from an empty MemorySyncStore; does not persist SQLite or call a remote API.",
      "Control is a one-stream catalog plus first page.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
