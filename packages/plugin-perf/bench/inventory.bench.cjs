const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePluginInventory } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.extras, profile === "nightly" ? [8, 32, 128] : [8]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);
const firstParty = integerOption(options, "first-party", 2);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const extras of sizes) {
    points.push(await measurePluginInventory(extras, { samples, warmup, firstParty }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "plugin-inventory",
    workload: { extras: sizes, first_party: firstParty, samples, warmup, profile },
    measurements: {
      points,
      list_p50_growth: Number(
        (last.list.p50_ms / Math.max(first.list.p50_ms, 0.001)).toFixed(3),
      ),
      listed: last.listed,
      control_listed: last.control_listed,
    },
    limitations: [
      "Scans package.json extras and prepends first-party stubs, sorted first_party then id.",
      "Does not import apps/api listPluginInventory or activate drivers.",
      "Control is an empty directory with no first-party stubs.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
