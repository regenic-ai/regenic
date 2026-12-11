import { latencyStats, type LatencyStats } from "./statistics";

export interface SampleOptions {
  warmup: number;
  samples: number;
}

export interface SampleMeasurement<T> {
  latency: LatencyStats;
  last: T;
}

export async function measureSamples<T>(
  run: () => T | Promise<T>,
  options: SampleOptions,
): Promise<SampleMeasurement<T>> {
  if (!Number.isSafeInteger(options.warmup) || options.warmup < 1
    || !Number.isSafeInteger(options.samples) || options.samples < 1) {
    throw new Error("Measurement needs warmup and sample counts of at least 1");
  }
  let last = await run();
  for (let index = 1; index < options.warmup; index += 1) {
    last = await run();
  }
  const samples: number[] = [];
  for (let index = 0; index < options.samples; index += 1) {
    const started = performance.now();
    last = await run();
    samples.push(performance.now() - started);
  }
  return { latency: latencyStats(samples), last };
}
