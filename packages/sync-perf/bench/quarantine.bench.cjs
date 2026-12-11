const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureQuarantine } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.records, profile === "nightly" ? [16, 64, 256] : [8]);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const records of sizes) {
    points.push(await measureQuarantine(records, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-quarantine",
    workload: { records: sizes, samples, warmup, profile },
    measurements: {
      points,
      ingest_p50_growth: Number(
        (last.ingest.p50_ms / Math.max(first.ingest.p50_ms, 0.001)).toFixed(3),
      ),
      quarantined: last.quarantined,
      accepted: last.accepted,
      control_quarantined: last.control_quarantined,
      control_accepted: last.control_accepted,
    },
    limitations: [
      "Revises records that have no current identity so IngestionService quarantines them.",
      "Control is the same batch as create and must be accepted.",
      "Does not run the API or a connector page commit.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
