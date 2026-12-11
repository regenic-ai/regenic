const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureRecovery } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [1_000, 4_000, 16_000] : [256]);
const claimLimit = integerOption(options, "claim-limit", 32);
const samples = integerOption(options, "samples", 3);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureRecovery(streams, { samples, warmup, claimLimit }));
  }
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-recovery",
    workload: { streams: sizes, claim_limit: claimLimit, samples, warmup, profile },
    measurements: {
      points,
      blocked: last.blocked,
      replayed: last.replayed,
      attempts: last.attempts,
      cursor_advances_without_settle: last.cursor_advances_without_settle,
      cursor_advances_after_settle: last.cursor_advances_after_settle,
    },
    limitations: [
      "Measures in-memory claim, held-lease rejection, reclaim after expiry, and cursor settle.",
      "cursor_advances_without_settle must stay zero: beginAttempt without settleAttempt must not bump cursor_version.",
      "Does not kill a process or open SQLite.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
