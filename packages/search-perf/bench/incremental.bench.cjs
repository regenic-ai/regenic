const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureIncrementalIndex } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.documents, profile === "nightly" ? [32, 128, 512] : [32]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const documents of sizes) {
    points.push(await measureIncrementalIndex(documents, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "search-incremental-index",
    workload: { documents: sizes, samples, warmup, profile },
    measurements: {
      points,
      upsert_p50_growth: Number(
        (last.upsert.p50_ms / Math.max(first.upsert.p50_ms, 0.001)).toFixed(3),
      ),
      records_per_second: last.records_per_second,
      matched: last.matched,
      control_matched: last.control_matched,
    },
    limitations: [
      "Measures SqliteContextLexicalIndex.upsertDocuments then matchAuthorized on the last batch.",
      "Does not run concurrent queries during a writer, ranked scope, embeddings, or the API.",
      "zzzz_no_match_7f3a after an empty upsert is the control and must return no matches.",
      "lexical-index-incremental-baseline.json is a quality bar, not this latency baseline.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
