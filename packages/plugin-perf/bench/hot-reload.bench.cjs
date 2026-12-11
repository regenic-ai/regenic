const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePluginHotReload } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.cycles, profile === "nightly" ? [8, 32, 128] : [16]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const cycles of sizes) {
    points.push(await measurePluginHotReload(cycles, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "plugin-hot-reload",
    workload: { cycles: sizes, samples, warmup, profile },
    measurements: {
      points,
      reload_p50_growth: Number(
        (last.reload.p50_ms / Math.max(first.reload.p50_ms, 0.001)).toFixed(3),
      ),
      control_p50_ms: last.control.p50_ms,
    },
    limitations: [
      "Measures PluginHandle.dispose then host.plugin of a replacement in-process plugin.",
      "Does not watch a plugin directory, so WATCH_DEBOUNCE_MS is not included.",
      "Does not load market tarballs or update API driver/executor registries.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
