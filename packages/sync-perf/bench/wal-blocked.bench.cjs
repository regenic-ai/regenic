const { resolve } = require("node:path");
const { benchReport, parseFlagArgs, writeBenchReport } = require("@regenic/bench-kit");
const { measureWalBlocked } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const measured = await measureWalBlocked();
  writeBenchReport(benchReport({
    benchmark: "sync-wal-blocked",
    workload: { wal_bytes: measured.wal_bytes },
    measurements: measured,
    limitations: [
      "Grows the WAL past the 32 MiB passive-checkpoint threshold, then holds a second connection's read transaction.",
      "PASSIVE leaves busy at 0 when a reader stops the copy. The store records wal_blocked_by_reader when log > checkpointed.",
      "The following commitSyncPage must record wal_blocked_by_reader. The same commit after the reader closes must not.",
      "Does not start Nest or the split-store writer process.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
