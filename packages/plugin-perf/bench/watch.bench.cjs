const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { WATCH_DEBOUNCE_MS, measurePluginWatch } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.files, profile === "nightly" ? [16, 64, 256] : [16]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const files of sizes) {
    points.push(await measurePluginWatch(files, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "plugin-watch",
    workload: { files: sizes, samples, warmup, debounce_ms: WATCH_DEBOUNCE_MS, profile },
    measurements: {
      points,
      detect_p50_growth: Number(
        (last.detect.p50_ms / Math.max(first.detect.p50_ms, 0.001)).toFixed(3),
      ),
      debounce_ms: last.debounce_ms,
      detect_plus_debounce_p50_ms: last.detect_plus_debounce_p50_ms,
      control_p50_ms: last.control.p50_ms,
    },
    limitations: [
      "Measures fs.watch detect latency for a new file in a temporary plugin directory.",
      "WATCH_DEBOUNCE_MS (400) is listed separately and is not slept in this measurement.",
      "The watcher is given 50 ms to attach before the write; that wait is not in detect p50.",
      "Does not import the API, reload driver registries, or unpack a market tarball.",
      "Control writes the same file in an unwatched sibling directory.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
