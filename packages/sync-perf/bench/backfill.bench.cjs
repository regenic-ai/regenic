const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureBackfill } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.records, profile === "nightly" ? [16, 64, 256] : [16]);
const recordsPerPage = integerOption(options, "records-per-page", 8);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const records of sizes) {
    points.push(await measureBackfill(records, { samples, warmup, recordsPerPage }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-backfill",
    workload: { records: sizes, records_per_page: recordsPerPage, samples, warmup, profile },
    measurements: {
      points,
      backfill_p50_growth: Number(
        (last.backfill.p50_ms / Math.max(first.backfill.p50_ms, 0.001)).toFixed(3),
      ),
      accepted: last.accepted,
      pages: last.pages,
      records_per_second: last.records_per_second,
      control_accepted: last.control_accepted,
      control_pages: last.control_pages,
    },
    limitations: [
      "Ingests unique pages into SqliteAuthorityStore until a record cap.",
      "Target 0 is the control and must accept nothing.",
      "Does not run inbox reads, Nest, or a live poller. Inbox contention is bench:api-load.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
