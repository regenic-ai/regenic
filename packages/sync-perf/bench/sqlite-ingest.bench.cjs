const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureSqliteIngest } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.records, profile === "nightly" ? [16, 64, 256] : [8]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const records of sizes) {
    points.push(await measureSqliteIngest(records, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-sqlite-ingest",
    workload: { records: sizes, samples, warmup, profile },
    measurements: {
      points,
      ingest_p50_growth: Number(
        (last.ingest.p50_ms / Math.max(first.ingest.p50_ms, 0.001)).toFixed(3),
      ),
      accepted: last.accepted,
      replay_duplicates: last.replay_duplicates,
      replay_accepted: last.replay_accepted,
      replay_shortfall: last.replay_shortfall,
      invalid: last.invalid,
      wal_bytes: last.wal_bytes,
      rss_bytes: last.rss_bytes,
      heap_bytes: last.heap_bytes,
      database_transaction_ms: last.database_transaction_ms,
    },
    limitations: [
      "Measures IngestionService.ingest into SqliteAuthorityStore and FsBlobStore.",
      "Does not run the API, a freshness SLO, or a subprocess connector.",
      "Each sample uses a unique stream so the path is create, not replay.",
      "Replaying the last batch must duplicate every record and accept none. replay_shortfall is records minus replay_duplicates.",
      "wal_bytes, RSS, heap, and database_transaction_ms are recorded after the last sample and are not gated.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
