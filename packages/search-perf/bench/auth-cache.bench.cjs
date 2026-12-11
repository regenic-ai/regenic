const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureAuthorizationCache } = require("../dist");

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
    points.push(await measureAuthorizationCache(documents, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "search-authorization-cache",
    workload: { documents: sizes, samples, warmup, profile },
    measurements: {
      points,
      query_p50_growth: Number(
        (last.warm.p50_ms / Math.max(first.warm.p50_ms, 0.001)).toFixed(3),
      ),
      matched: last.matched,
      control_matched: last.control_matched,
      cold_p50_ms: last.cold.p50_ms,
      warm_p50_ms: last.warm.p50_ms,
    },
    limitations: [
      "Warm matchAuthorized reuses authorization_hash coverage; cold rebuilds the authorized set.",
      "Empty authorized set plus zzzz_no_match_7f3a are the control and must return no matches.",
      "Does not run vector authorization, embeddings, Nest, or HTTP.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
