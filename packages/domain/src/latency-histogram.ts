/**
 * Fixed-bucket histogram for production latency series.
 * Offline sample arrays and exact percentiles live in `@regenic/bench-kit`.
 */
export const LATENCY_BUCKET_MS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500,
  1_000, 2_000, 5_000, 10_000, 20_000, 60_000, 120_000, 300_000,
] as const;

export type LatencyHistogram = number[];

export function createLatencyHistogram(): LatencyHistogram {
  return Array.from({ length: LATENCY_BUCKET_MS.length + 1 }, () => 0);
}

export function observeLatency(histogram: LatencyHistogram, valueMs: number): void {
  if (!Number.isFinite(valueMs) || valueMs < 0) {
    return;
  }
  for (let index = 0; index < LATENCY_BUCKET_MS.length; index += 1) {
    if (valueMs <= LATENCY_BUCKET_MS[index]!) {
      histogram[index] += 1;
      return;
    }
  }
  histogram[histogram.length - 1] += 1;
}

export function histogramPercentile(
  histogram: LatencyHistogram,
  fraction: number,
  maxValue: number,
): number {
  const total = histogram.reduce((sum, count) => sum + count, 0);
  if (total === 0) {
    return 0;
  }
  const rank = Math.min(total, Math.max(1, Math.ceil(total * fraction)));
  let seen = 0;
  for (let index = 0; index < histogram.length; index += 1) {
    seen += histogram[index] ?? 0;
    if (seen >= rank) {
      if (index >= LATENCY_BUCKET_MS.length) {
        return maxValue;
      }
      return LATENCY_BUCKET_MS[index]!;
    }
  }
  return maxValue;
}

export function isDurationMetricName(name: string): boolean {
  return name.endsWith("_ms");
}
