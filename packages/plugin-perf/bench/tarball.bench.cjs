const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePluginTarball } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.plugins, profile === "nightly" ? [8, 32, 128] : [8]);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const plugins of sizes) {
    points.push(await measurePluginTarball(plugins, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "plugin-tarball",
    workload: { plugins: sizes, samples, warmup, profile },
    measurements: {
      points,
      unpack_p50_growth: Number(
        (last.unpack.p50_ms / Math.max(first.unpack.p50_ms, 0.001)).toFixed(3),
      ),
      loaded: last.loaded,
      control_loaded: last.control_loaded,
    },
    limitations: [
      "Measures tar -xzf of a gzip archive of package.json manifests, then reads them.",
      "Does not start the API, createHost, or register drivers.",
      "Control is an empty archive with no plugin directories.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
