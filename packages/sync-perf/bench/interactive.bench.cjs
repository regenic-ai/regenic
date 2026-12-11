const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureInteractiveRefresh } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [1_000, 10_000, 100_000] : [1_000]);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureInteractiveRefresh(streams, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-interactive",
    workload: { streams: sizes, samples, warmup, preferred_thread_id: "slack:C0", profile },
    measurements: {
      points,
      refresh_p50_growth: Number(
        (last.refresh.p50_ms / Math.max(first.refresh.p50_ms, 0.001)).toFixed(3),
      ),
      interactive: last.interactive,
      live: last.live,
      control_interactive: last.control_interactive,
    },
    limitations: [
      "Measures planDueSyncWork on the steady plane with every stream already live.",
      "Does not open a thread in the API or poll the preferred stream.",
      "Control is the same catalog with preferredThreadId unset (all live, no interactive).",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
