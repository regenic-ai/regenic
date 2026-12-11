const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePluginColdLoad } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.plugins, profile === "nightly" ? [16, 64, 256] : [16]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const plugins of sizes) {
    points.push(await measurePluginColdLoad(plugins, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "plugin-cold-load",
    workload: { plugins: sizes, samples, warmup, profile },
    measurements: {
      points,
      load_p50_growth: Number((last.load.p50_ms / Math.max(first.load.p50_ms, 0.001)).toFixed(3)),
      control_loaded: last.control_loaded,
      rss_before_bytes: last.rss_before_bytes,
      rss_after_bytes: last.rss_after_bytes,
      rss_per_plugin: last.rss_per_plugin,
    },
    limitations: [
      "Reads package.json metadata from a temporary plugin directory without createHost.",
      "Does not unpack market tarballs, start the API, or activate drivers.",
      "Control is an empty sibling directory.",
      "RSS before/after and rss_per_plugin are recorded, not gated.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
