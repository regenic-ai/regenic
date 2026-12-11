const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureIngestApiLoad } = require("../dist");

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
    points.push(await measureIngestApiLoad(records, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-api-load",
    workload: { records: sizes, samples, warmup, profile },
    measurements: {
      points,
      api_p50_growth: Number(
        (last.api.p50_ms / Math.max(first.api.p50_ms, 0.001)).toFixed(3),
      ),
      accepted: last.accepted,
      control_rows: last.control_rows,
      api_latency_ms: last.api_latency_ms,
      writer_wait_ms: last.writer_wait_ms,
    },
    limitations: [
      "Measures SqliteAuthorityStore.listInbox while IngestionService writes unique streams.",
      "api_latency_ms is listInbox; writer_wait_ms is ingest commit on the same store, not the split write worker.",
      "Does not start Nest or record HTTP from the compiled API.",
      "Control is listInbox on an empty sibling database.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
