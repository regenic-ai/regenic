const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measurePipeline } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.items, profile === "nightly" ? [32, 128, 512] : [32]);
const samples = integerOption(options, "samples", 5);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const items of sizes) {
    points.push(await measurePipeline(items, { samples, warmup }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "automation-pipeline",
    workload: { items: sizes, samples, warmup, profile },
    measurements: {
      points,
      pipeline_p50_growth: Number(
        (last.pipeline.p50_ms / Math.max(first.pipeline.p50_ms, 0.001)).toFixed(3),
      ),
      delivered: last.delivered,
      control_delivered: last.control_delivered,
      duplicate_writebacks: last.duplicate_writebacks,
      match_ms: last.match_ms,
      open_ms: last.open_ms,
      dispatch_ms: last.dispatch_ms,
      delivery_ms: last.delivery_ms,
      dispatch_p50_ms: last.dispatch_p50_ms,
      outbox_lag_p50_ms: last.outbox_lag_p50_ms,
    },
    limitations: [
      "Runs selectRecipeForSubject, openOrUpdateWorkItem, forSource start, and enqueueWriteBack/ack in one loop.",
      "Does not boot Nest, spawn an HTTP executor, or pin a connector installation.",
      "Control recipes match nothing; duplicate_writebacks must stay zero.",
      "Records attribute_automation_dispatch_ms and attribute_automation_outbox_lag_ms; outbox lag is same-clock enqueue so 0.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
