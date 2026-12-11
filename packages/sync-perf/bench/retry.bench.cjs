const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureRetryableIngest } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.records, profile === "nightly" ? [8, 32, 128] : [8]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const records of sizes) {
    points.push(await measureRetryableIngest(records, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-retry",
    workload: { records: sizes, samples, warmup, profile },
    measurements: {
      points,
      ingest_p50_growth: Number(
        (last.ingest.p50_ms / Math.max(first.ingest.p50_ms, 0.001)).toFixed(3),
      ),
      retryable: last.retryable,
      retryable_failures: last.retryable_failures,
      control_retryable: last.control_retryable,
      control_accepted: last.control_accepted,
    },
    limitations: [
      "IngestionService marks AuthorityConflictError as retryable_failure on an atomic page commit.",
      "Control is the same batch as create on MemoryAuthorityStore and must be accepted.",
      "Does not run ConnectorRunner, SQLite, or a live poller.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
