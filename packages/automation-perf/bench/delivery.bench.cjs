const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureDelivery } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.items, profile === "nightly" ? [256, 1_000, 4_000] : [256]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const items of sizes) {
    points.push(await measureDelivery(items, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-delivery",
    workload: { items: sizes, samples, warmup, profile },
    measurements: {
      points,
      delivery_p50_growth: Number(
        (last.delivery.p50_ms / Math.max(first.delivery.p50_ms, 0.001)).toFixed(3),
      ),
      duplicates: last.duplicates,
      failed: last.failed,
      timed_out: last.timed_out,
      dead: last.dead,
    },
    limitations: [
      "Measures enqueueWriteBack, claim, ack, injected write-back failure, send timeout, and three-fail dead letters.",
      "Does not send on a channel driver or persist the outbox in SQLite.",
      "Duplicate count is a second enqueue with existing; it must stay zero.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
