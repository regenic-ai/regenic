const { resolve } = require("node:path");
const {
  benchProfile,
  benchReport,
  integerList,
  integerOption,
  parseFlagArgs,
  writeBenchReport,
} = require("@regenic/bench-kit");
const { measureSteady } = require("../dist");

const options = parseFlagArgs(process.argv.slice(2));
const profile = benchProfile(options);
const sizes = integerList(options.streams, profile === "nightly" ? [8, 32, 128] : [8]);
const ticks = integerOption(options, "ticks", 2);
const liveRate = integerOption(options, "live-rate", 1);
const recordsPerTick = integerOption(options, "records-per-tick", 1);
const samples = integerOption(options, "samples", 2);
const warmup = integerOption(options, "warmup", 1);

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const points = [];
  for (const streams of sizes) {
    points.push(await measureSteady(streams, {
      samples,
      warmup,
      ticks,
      liveRate,
      recordsPerTick,
    }));
  }
  const first = points[0];
  const last = points[points.length - 1];
  writeBenchReport(benchReport({
    benchmark: "sync-steady",
    workload: {
      streams: sizes,
      ticks,
      live_rate: liveRate,
      records_per_tick: recordsPerTick,
      samples,
      warmup,
      profile,
    },
    measurements: {
      points,
      tick_p50_growth: Number((last.tick.p50_ms / Math.max(first.tick.p50_ms, 0.001)).toFixed(3)),
      accepted: last.accepted,
      freshness_ms: last.freshness_ms,
      control_accepted: last.control_accepted,
    },
    limitations: [
      "Ingests live_rate records per stream per tick on memoryClock; tick latency is wall time.",
      "Does not run a live connector poller or the 60s production freshness SLO.",
      "Control is zero streams on the same tick count.",
    ],
  }), options.output ? resolve(options.output) : undefined);
}
