const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureRunnerPoll } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.pages, profile === "nightly" ? [2, 8, 16] : [2]);
const recordsPerPage = integerOption(options, "records-per-page", 2);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const pages of sizes) {
    points.push(await measureRunnerPoll(pages, { samples, warmup, recordsPerPage }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-runner",
    workload: { pages: sizes, records_per_page: recordsPerPage, samples, warmup, profile },
    measurements: {
      points,
      poll_p50_growth: Number(
        (last.poll.p50_ms / Math.max(first.poll.p50_ms, 0.001)).toFixed(3),
      ),
      completed: last.completed,
      accepted: last.accepted,
      ingest_ms: last.ingest_ms,
      settle_ms: last.settle_ms,
      source_poll_ms: last.source_poll_ms,
      control_accepted: last.control_accepted,
      control_settle_ms: last.control_settle_ms,
    },
    limitations: [
      "ConnectorRunner poll through IngestionService on SqliteAuthorityStore as the atomic runtime.",
      "ingest_ms is recorded on nonempty pages; settle_ms is recorded on the empty-page control because atomic commit folds settle into ingest.",
      "ingest_ms, settle_ms, and source_poll_ms use performance.now() and keep 0.001 ms.",
      "Does not start Nest, a live poller, or a connector subprocess.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
