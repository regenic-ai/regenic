const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureCatalogRefresh } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [1_000, 10_000, 100_000] : [200]);
const pageSize = integerOption(options, "page-size", 50);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureCatalogRefresh(streams, { samples, warmup, pageSize }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-catalog",
    workload: { streams: sizes, page_size: pageSize, samples, warmup, profile },
    measurements: {
      points,
      refresh_p50_growth: Number((last.refresh.p50_ms / Math.max(first.refresh.p50_ms, 0.001)).toFixed(3)),
      control_discovered: last.control_discovered,
    },
    limitations: [
      "Measures SyncEngine.refreshCatalog against an in-memory paged directory.",
      "Does not call a remote API or write SQLite.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
