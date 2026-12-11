const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureSearchE2e } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.events, profile === "nightly" ? [256, 1024, 4096] : [256]);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);
const dimensions = integerOption(options, "dimensions", 64);
const limit = integerOption(options, "limit", 10);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const events of sizes) {
    points.push(await measureSearchE2e(events, { samples, warmup, dimensions, limit }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "search-e2e",
    workload: { events: sizes, samples, warmup, dimensions, limit, profile },
    measurements: {
      points,
      request_p50_growth: Number(
        (last.request.p50_ms / Math.max(first.request.p50_ms, 0.001)).toFixed(3),
      ),
      matched: last.matched,
      control_matched: last.control_matched,
      stages: last.stages,
    },
    limitations: [
      "HTTP fixture over the search-perf corpus: lexical + vector + RRF + JSON, not Nest.",
      "Does not run authorization middleware, embeddings, or the compiled API process.",
      "Empty q is the control and must return no matches.",
      "Stage elapsed_ms keeps 0.001 ms. Sync latency histograms still bucket on whole milliseconds.",
      "Vector still ranks nearest neighbors for a lexical miss; hybrid control is the empty query.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
